'use strict';
/* Car checkup UI. Talks only to the local server.py API; no external requests.
   Nothing here is specific to one car: those facts come from cars/<name>/car.json through applyCar(). */

// ---------------------------------------------------------------- helpers
const $ = (sel, root = document) => root.querySelector(sel);

/** Build DOM safely: every string ends up as a text node, never parsed as HTML. */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
/** Like replaceChildren, but skips null and false the way h() does; the native call prints them as text. */
const fill = (el, ...kids) => el.replaceChildren(...h('div', null, kids).childNodes);
const SVGNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid != null) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: fine */ } },
};
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

async function getJSON(path) {
  const r = await fetch(path, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${path} answered HTTP ${r.status}`);
  return r.json();
}
async function postJSON(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${path} answered HTTP ${r.status}`);
  return j;
}

const fmtDate = (v) => {
  const d = new Date(v);
  return isNaN(d) ? String(v ?? 'unknown') : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const fmtNum = (v, d) => v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
/** ATRV replies look like "12.2V"; live replies may carry echo or prompt characters. */
const parseVolt = (v) => { if (typeof v === 'number') return v; const m = /(\d+(?:\.\d+)?)\s*V/i.exec(String(v ?? '')); return m ? +m[1] : null; };

// ---------------------------------------------------------------- state
const S = { info: null, modules: [], dtc: null, pids: {}, resolutions: [], errors: [] };
const isLive = () => S.info?.mode === 'live';
const pidRow = (ecu, pid) => (S.pids[ecu] || []).find((r) => r.pid === pid);
const pidVal = (ecu, pid) => pidRow(ecu, pid)?.value;

// ---------------------------------------------------------------- domain knowledge
/** Display ranges. A value outside min..max is flagged as implausible (likely a decoder issue). */
const GAUGE = {
  '0C': { min: 0, max: 8000, d: 0, step: 1000, scale: 1000 },
  '0D': { min: 0, max: 200, d: 0, step: 40 },
  '04': { min: 0, max: 100, d: 0 }, '05': { min: -40, max: 130, d: 0 }, '0B': { min: 0, max: 300, d: 0 },
  '0F': { min: -40, max: 80, d: 0 }, '10': { min: 0, max: 655, d: 1 }, '23': { min: 0, max: 200000, d: 0 },
  '2F': { min: 0, max: 100, d: 0 }, '33': { min: 50, max: 110, d: 0 }, '42': { min: 8, max: 16, d: 2 },
  '46': { min: -40, max: 60, d: 0 }, '59': { min: 0, max: 200000, d: 0 }, '5C': { min: -40, max: 150, d: 0 },
  '5E': { min: 0, max: 100, d: 1 }, '66': { min: 0, max: 250, d: 1 }, '78': { min: -40, max: 900, d: 0 },
  '7A': { min: -5, max: 50, d: 2 },
};
const gaugeFor = (pid, unit) => GAUGE[pid] || (unit === '%' ? { min: 0, max: 100, d: 0 } : null);

/** Readings worth charting first, in this order, when the car has them. car.json "live" overrides it per computer. */
const LIVE_DEFAULT = ['0C', '0D', '05', '5C', '04', '0B', '10', '11', '06', '07', '78', '7A', '5E', '42', '2F'];
const ECU_NAME = {}; // reply address -> name, filled by applyCar()

/** ISO 14229 DTC status byte, in plain English. */
const STATUS_BITS = [
  [0x01, 'Failing now', 'warn', 'The self-test is failing at this moment.', 'happening right now. Real'],
  [0x02, 'Failed this drive', 'warn', 'Failed at least once during the current ignition cycle.', 'happened earlier this key cycle. Real'],
  [0x04, 'Pending', 'warn', 'Failed recently but not yet often enough to be confirmed.', 'seen once, waiting for a second look. Watch'],
  [0x08, 'Confirmed', 'fault', 'Failed enough times to be stored as a fault.', 'the car is sure. Real'],
  [0x10, 'Not tested since clear', '', 'The test has not finished since codes were last cleared.', 'the self-test simply has not run yet. Not a fault'],
  [0x20, 'Failed since clear', 'warn', 'Failed at some point since codes were last cleared. Could be history.', 'failed at some point since the last clear. It may or may not be failing now'],
  [0x40, 'Not tested yet this drive', '', 'The self-test has not run this ignition cycle. Not a fault.', "a checklist item the car hasn't got to yet. Not a fault"],
  [0x80, 'Warning lamp', 'fault', 'The module asked for a dashboard warning lamp.', 'the module wants a dash light on. Real'],
];
/** SAE J2012 failure-type byte (the part after the dash). */
const FTB = {
  '00': 'No sub-type', '01': 'General electrical failure', '02': 'General signal failure', '11': 'Short to ground',
  '12': 'Short to battery', '13': 'Open circuit', '14': 'Short to ground or open', '16': 'Voltage below threshold',
  '17': 'Voltage above threshold', '18': 'Current below threshold', '19': 'Current above threshold', '1C': 'Voltage out of range',
  '23': 'Signal stuck low', '24': 'Signal stuck high', '27': 'Signal changing too fast', '28': 'Signal bias out of range',
  '29': 'Signal invalid', '2F': 'Signal erratic', '35': 'Signal high time too long', '41': 'Checksum failure',
  '42': 'Memory failure', '49': 'Internal electronic failure', '4B': 'Over temperature', '53': 'Deactivated',
  '54': 'Missing calibration', '55': 'Not configured', '56': 'Invalid configuration', '61': 'Signal calculation failure',
  '62': 'Signal compare failure', '64': 'Signal plausibility failure', '65': 'Too few signal transitions',
  '66': 'Too many signal transitions', '67': 'Signal incorrect after event', '68': 'Event information', '71': 'Actuator stuck',
  '72': 'Actuator stuck open', '73': 'Actuator stuck closed', '85': 'Signal above allowed range', '87': 'Missing message',
  '88': 'Bus off', '94': 'Unexpected operation', '96': 'Component internal failure',
};
/** Only SAE-standardised codes; everything else is manufacturer-specific and is labelled as such. */
const GENERIC = {
  U0001: 'High-speed CAN bus', U0073: 'Control module communication bus off', U0100: 'Lost communication with engine module', U0101: 'Lost communication with transmission module',
  U0114: 'Lost communication with 4WD clutch module', U0121: 'Lost communication with ABS module', U0140: 'Lost communication with body control module',
  U0127: 'Lost communication with tyre pressure module', U0155: 'Lost communication with instrument cluster',
  U0164: 'Lost communication with climate control module', U0401: 'Invalid data from engine module',
  U0415: 'Invalid data from ABS module', U0420: 'Invalid data from power steering module',
  P0010: 'Intake camshaft position actuator circuit, bank 1', P0011: 'Intake camshaft timing over-advanced, bank 1', P0016: 'Crankshaft and camshaft out of step, bank 1',
  P0030: 'Oxygen sensor heater circuit, bank 1 sensor 1', P0087: 'Fuel rail pressure too low', P0088: 'Fuel rail pressure too high',
  P0100: 'Mass air flow sensor circuit', P0101: 'Mass air flow sensor range or performance', P0102: 'Mass air flow sensor signal low', P0103: 'Mass air flow sensor signal high',
  P0106: 'Manifold pressure sensor range or performance', P0107: 'Manifold pressure sensor signal low', P0108: 'Manifold pressure sensor signal high',
  P0112: 'Intake air temperature sensor signal low', P0113: 'Intake air temperature sensor signal high', P0117: 'Coolant temperature sensor signal low', P0118: 'Coolant temperature sensor signal high',
  P0121: 'Throttle position sensor range or performance', P0122: 'Throttle position sensor signal low', P0123: 'Throttle position sensor signal high',
  P0125: 'Coolant not warm enough for fuel control', P0128: 'Coolant stays below thermostat temperature',
  P0130: 'Oxygen sensor circuit, bank 1 sensor 1', P0131: 'Oxygen sensor signal low, bank 1 sensor 1', P0132: 'Oxygen sensor signal high, bank 1 sensor 1', P0133: 'Oxygen sensor slow, bank 1 sensor 1',
  P0135: 'Oxygen sensor heater, bank 1 sensor 1', P0137: 'Oxygen sensor signal low, bank 1 sensor 2', P0138: 'Oxygen sensor signal high, bank 1 sensor 2', P0141: 'Oxygen sensor heater, bank 1 sensor 2',
  P0171: 'Fuel mixture too lean, bank 1', P0172: 'Fuel mixture too rich, bank 1', P0174: 'Fuel mixture too lean, bank 2', P0175: 'Fuel mixture too rich, bank 2',
  P0201: 'Injector circuit, cylinder 1', P0202: 'Injector circuit, cylinder 2', P0203: 'Injector circuit, cylinder 3', P0204: 'Injector circuit, cylinder 4',
  P0234: 'Turbo boost too high', P0299: 'Turbo boost too low',
  P0300: 'Random or multiple cylinder misfire', P0301: 'Misfire, cylinder 1', P0302: 'Misfire, cylinder 2', P0303: 'Misfire, cylinder 3', P0304: 'Misfire, cylinder 4', P0305: 'Misfire, cylinder 5', P0306: 'Misfire, cylinder 6',
  P0325: 'Knock sensor circuit, bank 1', P0335: 'Crankshaft position sensor circuit', P0340: 'Camshaft position sensor circuit, bank 1',
  P0401: 'EGR flow too low', P0402: 'EGR flow too high', P0420: 'Catalytic converter efficiency below threshold, bank 1', P0430: 'Catalytic converter efficiency below threshold, bank 2',
  P0440: 'Evaporative emission system', P0441: 'Evaporative system purge flow', P0442: 'Evaporative system small leak', P0446: 'Evaporative system vent control circuit', P0455: 'Evaporative system large leak', P0456: 'Evaporative system very small leak',
  P0500: 'Vehicle speed sensor', P0505: 'Idle air control system', P0506: 'Idle speed lower than expected', P0507: 'Idle speed higher than expected',
  P0562: 'System voltage low', P0563: 'System voltage high', P0601: 'Engine computer memory checksum', P0606: 'Engine computer processor',
  P0616: 'Starter relay circuit low', P0700: 'Transmission control system: read the transmission codes too', P0715: 'Transmission input speed sensor circuit', P0720: 'Transmission output speed sensor circuit',
  P0730: 'Incorrect gear ratio', P0741: 'Torque converter clutch stuck off', P2002: 'Particulate filter efficiency below threshold, bank 1', P2463: 'Particulate filter soot build-up',
};
/** SAE J2012 ranges: P0, P2, P34-P39 and B0/C0/U0 are generic; the rest are defined by the manufacturer. */
const meaning = (code) => GENERIC[code.slice(0, 5)] || (/^(P[02]|P3[4-9]|[BCU]0)/.test(code) ? 'Generic code; description not bundled' : 'Set by the car maker: check workshop data for this make');

// ---------------------------------------------------------------- explain simply (ELI5)
/* Wording follows .claude/agents/mechanic.md so the UI and the mechanic agree. */
const ELI = { on: store.get('checkup.eli5', true), seen: new Set() };
const PLAIN = {
  PCM: "the engine's computer",
  TCM: 'the gearbox computer',
  DPF: 'the soot filter in the exhaust',
  DTC: 'a fault code: a sticky note the car leaves itself',
  'Not tested yet this drive': "a checklist item the car hasn't got to yet. Not a fault",
  'Readiness monitors': "the car's own self-tests",
  Immobiliser: "the bouncer checking the key's ID",
  EGT: 'how hot the exhaust is',
  'Rail pressure': 'how hard fuel is being squeezed into the engine',
  Module: "one of the car's small computers",
  OBD: "the car's standard plug-in check, mostly about emissions",
  UDS: "the deeper workshop check that most modules answer",
  'Check-engine lamp': 'the orange engine light on the dash',
  JOBD: 'the Japanese version of the standard diagnostic plug language',
  VIN: "this car's unique ID, also called the chassis number",
  Calibration: 'the version of the software in that computer',
  Clear: 'wiping the sticky notes; the car writes them again if the problem is still there',
  'Self-tests reset': 'the car forgets it finished its emissions self-tests and reruns them over the next drives',
  'Module memory': 'the list of sticky notes one computer keeps. Clearing one module leaves the others alone',
};
/** One-line translation, only the first time a term shows up in the current view. */
function gloss(term, cls = '') {
  if (ELI.seen.has(term) || !PLAIN[term]) return null;
  ELI.seen.add(term);
  return h('p', { class: `eli ${cls}` }, h('b', { text: term }), ` = ${PLAIN[term]}.`);
}
const eli = (text, tag = 'p') => h(tag, { class: 'eli', text });

/** "What's normal" per PID, true for most cars. car.json "normal" overrides a line where this car differs. */
const NORMAL_DEFAULT = {
  '0C': 'Engine speed. 0 means the engine is off; a warm engine usually idles at 600 to 900 rpm.',
  '0D': 'Road speed as the car measures it.',
  '04': 'How hard the engine is working, from 0 to 100 %.',
  '05': 'Normal running 85-95 °C. Lower just means it has not warmed up yet.',
  '5C': 'Similar to coolant, a little higher after a hard run.',
  '0B': 'About 100 kPa with the engine off. Lower at idle in a petrol engine; higher when a turbo is pushing.',
  '0F': 'Temperature of the air going into the engine.',
  '10': 'How much air the engine is breathing in.',
  '11': 'Low at idle in a petrol engine. A diesel may rest almost fully open, which is normal.',
  '23': 'How hard fuel is squeezed into the engine. Much higher while the engine is working.',
  '59': 'How hard fuel is squeezed into the engine, measured from zero.',
  '2F': 'How full the tank is.',
  '42': 'About 12-12.6 V with the engine off. 13.5-14.8 V with it running means it is charging.',
  '46': 'Reads high right after parking: that is under-bonnet heat, not a broken sensor.',
  '33': 'Air pressure outside. About 100 kPa near sea level.',
  '5E': 'How much fuel the engine is using right now.',
  '06': 'Small fuel correction, changing all the time. Within about 10 % either way is normal.',
  '07': 'Learned fuel correction. Steadily past about 10 % either way means the mixture is off.',
  '08': 'Small fuel correction for the second bank of cylinders. Within about 10 % either way is normal.',
  '09': 'Learned fuel correction for the second bank. Steadily past about 10 % means the mixture is off.',
  '78': 'How hot the exhaust is. Near air temperature when cold, several hundred °C under load.',
  '7A': 'Soot filter (DPF) pressure. Near 0 kPa at idle when clean; rising over weeks means soot is building. The car cleans it on a 15-20 min drive at speed.',
  '31': 'Kilometres driven since someone last cleared the codes.',
  '30': 'Times the engine has fully warmed up since codes were cleared.',
  '1F': 'Seconds since the engine started. 0 means it is not running.',
};
// Facts about the loaded car, filled by applyCar(). CODE_HELP is listed most urgent first; faults follow that order.
let CODE_HELP = {}, SYMPTOMS = [], SERVICE = [], NORMAL = NORMAL_DEFAULT, LIVE_SET = {}, WS = { pick: {}, field: {} };
/** Standard work for any car, with no intervals on purpose: the owner's handbook has the right ones. */
const SERVICE_DEFAULT = [
  { id: 'recall', on: true, text: 'Check for open recalls by VIN or chassis number.' },
  { id: 'oil', on: true, text: 'Engine oil and filter. Note the old oil level and condition.' },
  { id: 'inspect', on: true, text: 'Inspect brakes, tyres, steering, suspension, drive belt and hoses.' },
  { id: 'brakefluid', on: true, text: 'Brake fluid: test, and replace if there is no record of it.' },
  { id: 'battery', on: true, text: 'Battery test under load.' },
  { id: 'coolant', on: false, text: 'Engine coolant: check level and condition, and whether a change is due.' },
  { id: 'air', on: false, text: 'Engine air filter and cabin (pollen) filter.' },
  { id: 'gearbox', on: false, text: 'Gearbox fluid: condition, and whether a change is advised.' },
  { id: 'tyres', on: false, text: 'Rotate tyres and check wheel alignment.' },
];
const ecus = () => S.info?.ecus || [];
const engine = () => ecus()[0]?.rx; // the server lists the engine first
const isEmissions = (req) => ecus().some((e) => e.req === req);
const moduleJob = (req) => S.modules.find((m) => m.req === req)?.job || null;
/** Browser storage key for this car, so two cars never share notes or ticks. */
const carKey = (k) => `checkup.${S.info?.car || 'none'}.${k}`;
const codeHelpFor = (code) => CODE_HELP[code] || CODE_HELP[code.slice(0, 5)];
/** Fault type after the dash; plain emissions codes such as P0420 have none. */
const faultType = (code) => { const t = code.split('-')[1]; return t ? FTB[t] || `Type ${t}` : ''; };

function applyCar(info) {
  const first = S.info?.car !== info.car;
  S.info = info;
  const g = info.guide;
  CODE_HELP = g.codes || {}; SYMPTOMS = g.symptoms || []; SERVICE = g.service || SERVICE_DEFAULT; LIVE_SET = g.live || {};
  NORMAL = { ...NORMAL_DEFAULT, ...g.normal };
  Object.assign(GAUGE['0C'], g.rpm);
  for (const [place, spots] of Object.entries(g.locations || {})) {
    if (LOC_NAME[place] && Array.isArray(spots) && spots.length && spots.every((s) => s?.length === 3 && s.every(Number.isFinite))) LOC[place] = spots;
  }
  for (const e of info.ecus) ECU_NAME[e.rx] = e.name;
  document.querySelector('.rail-car').textContent = info.vehicle.nickname || info.vehicle.model || info.car;
  document.querySelector('.rail-sub').textContent = info.vehicle.engine || '';
  if (!first) return;
  WS = store.get(carKey('workshop'), WS);
  L.ecu = store.get(carKey('ecu'), null);
  if (!ECU_NAME[L.ecu]) L.ecu = engine();
  ASK.history = sess.get(carKey('ask'), []);
}

const urgency = (e) => { const i = Object.values(CODE_HELP).indexOf(codeHelpFor(e.code)); return i < 0 ? 99 : i; };
/** Names of anything whose codes could not be read. Never show "all clear" while this is not empty. */
const unread = () => Object.entries(S.dtc?.unread || {}).map(([id, why]) => ({ id, why, name: ECU_NAME[id] || shortName(moduleName(id)) }));

function classify(e) {
  if (e.code === 'P0000-00' && !e.status) return 'empty'; // trailing padding record from the 19 02 reply
  if (e.confirmed || e.warning_lamp) return 'fault';
  if (e.pending || e.test_failed || (e.status & 0x22)) return 'warn';
  return 'quiet';
}

/** Codes for one module: UDS list keyed by request ID, OBD lists keyed by response ID. */
function codesFor(m) {
  const out = { fault: 0, warn: 0, quiet: 0, empty: 0, entries: [], obd: S.dtc?.obd?.[m.rx] || null, read: false };
  const u = S.dtc?.uds?.[m.req];
  if (Array.isArray(u)) {
    out.read = true;
    for (const e of u) { const c = classify(e); out[c]++; if (c !== 'empty') out.entries.push({ ...e, cls: c }); }
  }
  if (out.obd) {
    out.read ||= !!out.obd['03'];
    // Many cars only have these. Show each as an entry, unless the module's own list already reports it.
    const add = (code, status) => {
      if (out.entries.some((e) => e.code.slice(0, 5) === code && e.cls !== 'quiet')) return;
      const e = { code, status, confirmed: status === 8, pending: status === 4, obd: true };
      e.cls = classify(e); out[e.cls]++; out.entries.push(e);
    };
    for (const c of [...(out.obd['03'] || []), ...(out.obd['0A'] || [])]) add(c, 8);
    for (const c of out.obd['07'] || []) add(c, 4);
  }
  const order = { fault: 0, warn: 1, quiet: 2 };
  out.entries.sort((a, b) => order[a.cls] - order[b.cls]);
  return out;
}

/** OBD PID 01: MIL, DTC count and readiness monitors (diesel layout when byte B bit 3 is set). */
function decodeMonitors(raw) {
  if (typeof raw !== 'string') return null;
  const b = raw.trim().split(/\s+/).map((x) => parseInt(x, 16));
  if (b.length < 4 || b.some(Number.isNaN)) return null;
  const [A, B, C, D] = b;
  const diesel = !!(B & 8);
  const list = [];
  [['Misfire', 0], ['Fuel system', 1], ['Components', 2]].forEach(([name, i]) => {
    if (B & (1 << i)) list.push({ name, done: !(B & (1 << (i + 4))) });
  });
  const names = diesel
    ? { 0: 'NMHC catalyst', 1: 'NOx / SCR', 3: 'Boost pressure', 5: 'Exhaust gas sensor', 6: 'Particulate filter', 7: 'EGR / VVT' }
    : { 0: 'Catalyst', 1: 'Heated catalyst', 2: 'Evaporative system', 3: 'Secondary air', 4: 'Particulate filter', 5: 'Oxygen sensor', 6: 'Oxygen sensor heater', 7: 'EGR / VVT' };
  for (const [i, name] of Object.entries(names)) if (C & (1 << i)) list.push({ name, done: !(D & (1 << i)) });
  return { mil: !!(A & 0x80), count: A & 0x7f, diesel, list };
}

function obdTotals() {
  const t = { stored: 0, pending: 0, permanent: 0 };
  for (const e of Object.values(S.dtc?.obd || {})) {
    t.stored += e['03']?.length || 0; t.pending += e['07']?.length || 0; t.permanent += e['0A']?.length || 0;
  }
  return t;
}

// ---------------------------------------------------------------- loading
async function loadAll() {
  // Several Refresh buttons can exist (header, More view); each keeps its own idle label.
  const label = (text, busy) => document.querySelectorAll('[data-refresh]').forEach((b) => {
    const slot = b.querySelector('span') || b;
    b.dataset.idle ||= slot.textContent;
    slot.textContent = busy ? text : b.dataset.idle;
    b.disabled = busy;
  });
  label('Refreshing', true);
  // Fast requests first, drawn as they land; the full code read (slow in live mode) goes last.
  S.errors = [];
  const keep = async (path, use) => {
    try { use(await getJSON(path)); } catch (e) { S.errors.push(e.message); }
    renderBar(); renderBanner(); route(false);
  };
  await keep('/api/info', applyCar); // first: everything else depends on which car this is
  await Promise.all([keep('/api/modules', (v) => { S.modules = v; }), keep('/api/resolutions', (v) => { S.resolutions = v; }),
    ...ecus().map((e) => keep(`/api/pids?ecu=${e.rx}`, (v) => { S.pids[e.rx] = v; }))]);
  label('Reading codes', true);
  S.loadedAt = new Date();
  await keep('/api/dtc', (v) => { S.dtc = v; });
  label('', false);
}

function renderBanner() {
  const b = $('#banner');
  if (!S.errors.length) { b.hidden = true; return; }
  b.hidden = false;
  b.replaceChildren(
    h('div', null, h('strong', { text: 'Some data could not be loaded. ' }),
      h('span', { text: `${S.errors.join('; ')}. Check that server.py is running, then retry.` })),
    h('button', { type: 'button', class: 'btn', onclick: loadAll, text: 'Retry' }));
}

const MODE_TEXT = {
  live: ['Connected', 'to the car'], demo: ['Demo', 'replay with simulated engine motion'],
  replay: ['Replay', 'of a saved capture'], error: ['Offline', 'backend not reachable'],
};
const shortName = (name) => String(name || '').split(/[:(]/)[0].trim();
const dataTime = () => (isLive() ? `Read ${S.loadedAt?.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) || 'just now'}` : `Captured ${fmtDate(S.info?.captured)}`);

/** Every confirmed fault: UDS entries a module is sure about, plus stored or permanent emissions codes. */
function faultCount() {
  if (!S.dtc) return null;
  return S.modules.reduce((n, m) => n + codesFor(m).fault, 0);
}

function renderBar() {
  const mode = S.info?.mode || 'error';
  $('#mode-badge').dataset.mode = mode;
  const [word, rest] = MODE_TEXT[mode] || MODE_TEXT.error;
  $('#mode-text').replaceChildren(h('b', { text: word }), h('span', { text: ` ${rest}` }));
  const v = parseVolt(S.info?.voltage);
  $('#bar-volt').replaceChildren(...(v == null ? [] : [h('b', { text: `${fmtNum(v, 1)} V` }), ' battery']));
  $('#bar-time').textContent = S.info ? dataTime() : '';
  const a = S.info?.adapter;
  document.querySelectorAll('[data-adapter]').forEach((el) => { el.textContent = a?.name ? `${a.name} over Bluetooth LE` : 'Unknown'; });
  const n = faultCount();
  document.querySelectorAll('[data-fault-count]').forEach((el) => {
    el.hidden = !n;
    el.textContent = String(n || '');
    el.setAttribute('aria-label', `${n} confirmed`);
  });
}

// ---------------------------------------------------------------- router
const VIEWS = { overview: renderOverview, live: renderLive, modules: renderModules, codes: renderCodes, fix: renderFix, workshop: renderWorkshop, console: renderConsole, settings: renderSettings, more: renderMore };
const TITLES = { overview: 'Health', live: 'Live data', modules: 'Modules', codes: 'Faults', fix: 'Fix a fault', workshop: 'Workshop list', console: 'Console', settings: 'Car settings', more: 'More' };
/** Which nav item lights up: the desktop rail has Console and Settings; on the phone they live under More. */
const RAIL_FOR = { fix: 'codes', more: null };
const TAB_FOR = { fix: 'codes', workshop: 'more', console: 'more', settings: 'more' };
let current = null;

function route(userNav = true) {
  const [raw, arg, arg2] = location.hash.slice(1).split('/').map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  const name = VIEWS[raw] ? raw : 'overview';
  if (current === 'live' && name !== 'live') liveStop();
  if (current === 'modules' && name !== 'modules') viewer?.stop();
  current = name;
  for (const key of Object.keys(VIEWS)) $(`#view-${key}`).hidden = key !== name;
  const mark = (sel, key) => document.querySelectorAll(sel).forEach((a) => { if (a.dataset.view === key) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  mark('.rail a', name in RAIL_FOR ? RAIL_FOR[name] : name);
  mark('.tabbar a', TAB_FOR[name] || name);
  $('#bar-link').hidden = name !== 'live';
  document.title = `${TITLES[name]}: Car checkup`;
  ELI.seen = new Set();
  VIEWS[name]($(`#view-${name}`), arg, arg2);
  if (!$('#ask').hidden) paintAsk();
  if (userNav) { if (!arg || name === 'fix') scrollTo(0, 0); $('#main').focus({ preventScroll: true }); }
}

const viewHead = (id, title, lede) => h('div', { class: 'view-head' }, h('h1', { id, text: title }), lede && h('p', { text: lede }));

// ---------------------------------------------------------------- health (overview)
const CHECK = () => s('svg', { class: 'check', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: 'M5 12.5l4.5 4.5L19 7.5' }));
const fixHref = (req, code) => `#fix/${encodeURIComponent(req)}/${encodeURIComponent(code)}`;
const codeTitle = (code) => codeHelpFor(code)?.title || meaning(code);

/** Self-tests of every emissions computer; the engine's carry no label. */
const allMonitors = () => ecus().flatMap((e, i) => (decodeMonitors(pidVal(e.rx, '01'))?.list || []).map((x) => (i ? { ...x, name: `${x.name} (${e.name.toLowerCase()})` } : x)));

/** Everything the Health view and the verdict need, derived once from the loaded data. */
function healthSummary() {
  const mon8 = decodeMonitors(pidVal(engine(), '01'));
  const monitors = allMonitors();
  const obd = obdTotals();
  let warn = 0, quiet = 0, lamp = false;
  const faults = [];
  for (const m of S.modules) {
    const c = codesFor(m);
    for (const e of c.entries) if (e.cls === 'fault') faults.push({ ...e, mod: m.req });
    warn += c.entries.filter((e) => e.cls === 'warn').length; quiet += c.quiet;
    if (c.entries.some((e) => e.warning_lamp)) lamp = true;
  }
  faults.sort((a, b) => urgency(a) - urgency(b));
  return { mon8, monitors, done: monitors.filter((x) => x.done).length, obd, faults, warn, quiet, lamp,
    faultMods: [...new Set(faults.map((e) => e.mod))], mil: !!mon8?.mil, unread: unread(), noList: S.dtc ? S.modules.filter((m) => !codesFor(m).read && !S.dtc.unread?.[m.req]).length : 0, obdUnread: !S.dtc || unread().some((u) => ECU_NAME[u.id]) };
}

function verdictBlock(H) {
  const obdBad = H.obd.stored + H.obd.permanent;
  const n = H.faults.length;
  const [state, label] = H.mil || H.lamp ? ['fault', 'Warning light on'] : n ? ['warn', 'Needs a look'] : H.warn ? ['warn', 'Worth watching']
    : !S.dtc || H.unread.length ? ['warn', S.dtc ? 'Not fully read' : 'Reading'] : ['ok', 'All clear'];
  const silent = S.dtc && ![...Object.values(S.dtc.uds || {}), ...Object.values(S.dtc.obd || {}).map((e) => e['03'])].some(Array.isArray);
  const headline = !S.dtc ? 'Reading fault codes…'
    : silent ? 'The car is not answering.'
    : n ? `${plural(n, 'confirmed fault')} ${n === 1 ? 'needs' : 'need'} a look.`
      : H.warn ? `No confirmed faults. ${plural(H.warn, 'entry', 'entries')} failed recently.` : H.unread.length || H.noList ? 'No faults in what could be read.' : 'No faults stored.';
  const sub = silent ? 'Turn the ignition on, close other OBD apps, then press Refresh.' : n ? `In ${plural(H.faultMods.length, 'module')}: ${H.faultMods.map((m) => shortName(moduleName(m))).join(', ')}.`
    : H.unread.length ? 'Press Refresh with the ignition on to read the rest.' : 'Nothing for you to do right now.';
  const checks = [
    ...(H.unread.length && !silent ? [[false, `Codes not fully read: ${H.unread.map((u) => u.name).join(', ')}`]] : []),
    ...(H.noList ? [[false, `${plural(H.noList, 'module')} will not share codes with this app`]] : []),
    [H.mon8 && !H.mil, H.mon8 ? (H.mil ? 'Check-engine lamp on' : 'Check-engine lamp off') : 'Lamp status unknown'],
    [!obdBad && !H.obdUnread, obdBad ? `${plural(obdBad, 'emissions code')}` : H.obdUnread ? 'Emissions codes not read' : 'No emissions codes'],
    [H.monitors.length && H.done === H.monitors.length, `Self-tests ${H.done} of ${H.monitors.length} done`],
  ];
  // Start here: the first confirmed fault we have advice for, else the first confirmed fault.
  const first = H.faults[0];
  const help = first && codeHelpFor(first.code);
  const start = first ? h('div', { class: 'start' },
    h('span', { class: 'eyebrow', text: 'Start here' }),
    h('strong', { text: help ? help.best.split(/[;.]/)[0] : codeTitle(first.code) }),
    h('span', { text: help ? `${help.title} (${first.code}). ${help.best.split(/[;.]/).slice(1).join('.').trim()}`.trim() : `${first.code} on ${shortName(moduleName(first.mod))}.` }),
    h('div', { class: 'row' },
      h('a', { class: 'btn primary', href: fixHref(first.mod, first.code), text: 'Start the fix' }),
      h('a', { class: 'btn', href: '#codes', text: 'See all faults' }), h('a', { class: 'btn', href: '#workshop', text: 'Workshop list' })))
    : h('div', { class: 'start' }, h('span', { class: 'eyebrow', text: 'Have a question?' }),
      h('strong', { text: 'Ask the mechanic' }), h('span', { text: 'It reads the same data and answers in plain words.' }),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn primary', text: 'Ask the mechanic', onclick: () => openAsk() })));
  return h('section', { class: 'verdict', 'aria-labelledby': 'h-verdict' },
    h('div', { class: 'verdict-text' },
      h('span', { class: `pill ${state}`, text: label }),
      h('h2', { id: 'h-verdict', text: headline }),
      h('p', { text: sub }),
      h('ul', { class: 'verdict-checks' }, checks.map(([ok, text]) => h('li', null, ok ? CHECK() : h('span', { class: 'lamp', style: 'background:var(--warn)', 'aria-hidden': 'true' }), text))),
      lastClearLine()),
    start);
}

function renderOverview(el) {
  const v = S.info?.vehicle || {};
  const H = healthSummary();
  const tile = (state, label, value, note, href, ...plain) => h(href ? 'a' : 'div', { class: 'glance-tile', 'data-state': state, href },
    h('span', null, h('span', { class: 'lamp', 'aria-hidden': 'true' }), label), h('b', { text: value }), h('small', { text: note }), plain);
  const glance = h('section', { class: 'section', 'aria-labelledby': 'h-glance' },
    h('h2', { id: 'h-glance', text: 'At a glance' }),
    h('div', { class: 'glance' },
      tile(H.lamp ? 'fault' : H.faults.length ? 'fault' : H.warn ? 'warn' : H.unread.length || !S.dtc ? 'quiet' : 'ok', 'Confirmed faults', S.dtc ? String(H.faults.length) : '…',
        H.faults.length ? `In ${H.faultMods.join(', ')}.${H.warn ? ` ${plural(H.warn, 'more entry', 'more entries')} failed recently.` : ''}` : H.unread.length ? 'Some modules could not be read.' : 'No module is sure of a fault.', '#codes', gloss('Module')),
      tile(H.mon8 ? (H.mil ? 'fault' : 'ok') : 'quiet', 'Check-engine lamp', H.mon8 ? (H.mil ? 'On' : 'Off') : '?',
        H.mon8 ? (H.mil ? 'The engine computer has turned it on.' : H.lamp ? 'A module is asking for a warning light.' : 'No module is asking for a warning light.') : 'Monitor status (PID 01) not available.', null, gloss('Check-engine lamp')),
      tile(H.obd.stored + H.obd.permanent ? 'fault' : H.obd.pending ? 'warn' : H.obdUnread ? 'quiet' : 'ok', 'Emissions codes', H.obdUnread ? '?' : String(H.obd.stored + H.obd.permanent + H.obd.pending),
        `${H.obd.stored} stored · ${H.obd.pending} pending · ${H.obd.permanent} permanent`, null, gloss('OBD')),
      tile(H.monitors.length && H.done === H.monitors.length ? 'ok' : 'warn', 'Self-tests done', `${H.done} / ${H.monitors.length}`,
        H.monitors.length ? 'Emissions self-checks finished since codes were last cleared.' : 'No monitor data.', null, gloss('Readiness monitors')),
      H.quiet ? tile('quiet', 'Waiting for a drive', String(H.quiet), 'Self-tests not run yet this drive. Not faults.', null, gloss('Not tested yet this drive')) : null));

  const monitors = h('section', { class: 'card', 'aria-labelledby': 'h-mon' },
    h('h2', { id: 'h-mon', text: 'Self-tests' }),
    H.monitors.length ? h('ul', { class: 'monitors', 'aria-label': 'Readiness monitors' }, H.monitors.map((x) => h('li', { class: x.done ? '' : 'incomplete' },
      x.done ? CHECK() : h('span', { class: 'dot', 'aria-hidden': 'true' }, h('i')), h('span', { text: x.name }), h('span', { text: x.done ? 'Complete' : 'Not yet' }))))
      : h('p', { class: 'small dim', text: 'No monitor data in this capture.' }));

  fill(el,
    viewHead('h-overview', 'Health', [v.model?.replace(/\s*\(.*\)/, ''), v.year, v.engine].filter(Boolean).join(' · ')),
    verdictBlock(H), glance,
    h('div', { class: 'pair' }, batteryBlock(), carBlock(v)),
    h('div', { class: 'split' }, h('div', { class: 'main-col' }, factsBlock()), h('div', { class: 'side-col' }, monitors)));
}

function carBlock(v) {
  const segs = v.vin_parts || (v.vin ? [[v.vin, '']] : []);
  const blank = !v.model && !v.engine;
  return h('section', { class: 'card', 'aria-labelledby': 'h-car' },
    h('h2', { id: 'h-car', text: 'This car' }),
    segs.length ? h('div', { class: 'vin', role: 'img', 'aria-label': `VIN or chassis number ${v.vin}` }, segs.map(([t, note]) => h('span', { 'data-note': note, text: t }))) : null,
    segs.length ? gloss('VIN') : null,
    blank ? h('p', { class: 'small', text: `Add the model, year and engine in cars/${S.info?.car}/car.json. They make the workshop list and the mechanic's answers better.` }) : null,
    h('dl', { class: 'facts' },
      ...[['Model', v.model], ['Year, colour', [v.year, v.colour].filter(Boolean).join(', ')], ['Market', v.market], ['Engine', v.engine], ['Transmission', v.transmission],
        ['OBD standard', pidVal(engine(), '1C')], ['Fuel type', pidVal(engine(), '51')], ...ecus().map((e) => [`${e.name} software`, e.software, 'mono'])]
        .filter(([, val]) => val != null && val !== '')
        .map(([k, val, cls]) => h('div', null, h('dt', { text: k }), h('dd', { class: cls, text: String(val) })))),
    h('div', { class: 'eli-row' }, pidVal(engine(), '1C') === 'JOBD' ? gloss('JOBD') : null, ecus().some((e) => e.software) ? gloss('Calibration') : null));
}

function lastClearLine() {
  const last = (S.resolutions || []).filter((e) => e.kind === 'clear').at(-1);
  if (!last?.ok || last.verified === false || flatCodes(last.after).length) return null;
  return h('p', { class: 'cleared-line', text: `Cleared on ${resTime(last.time)}: ${scopeName(last)}.` });
}

function batteryBlock() {
  const v = parseVolt(S.info?.voltage);
  const lo = 10.5, hi = 15.5, pos = (x) => `${((Math.min(hi, Math.max(lo, x)) - lo) / (hi - lo)) * 100}%`;
  const [state, label, say] = v == null ? ['quiet', 'No reading', 'No voltage reading.']
    : v < 11.8 ? ['fault', 'Low', 'The battery may struggle to start the engine. Charge it.']
      : v < 12.4 ? ['warn', 'Low side of resting', 'Ignition on, engine off. Keep ignition-on sessions short.']
        : v < 13.0 ? ['ok', 'Healthy', 'Resting voltage looks healthy.']
          : v < 13.4 ? ['ok', 'Between rest and charging', 'Between resting and charging.']
            : v <= 14.8 ? ['ok', 'Charging', 'The alternator is charging.'] : ['fault', 'High', 'High. Check the charging system.'];
  const seen = ecus().map((e) => [e.name, pidVal(e.rx, '42')]).filter(([, x]) => typeof x === 'number');
  const key = (col, text) => h('li', null, h('i', { style: `background:${col}` }), text);
  return h('section', { class: 'card', 'aria-labelledby': 'h-batt' },
    h('div', { class: 'card-head' }, h('h2', { id: 'h-batt', text: 'Battery' }), h('span', { class: `pill ${state}`, text: label })),
    h('div', { class: 'volt-read' }, h('b', { text: v == null ? '—' : fmtNum(v, 1) }), h('span', { text: 'volts at the OBD port' })),
    v == null ? null : h('div', { class: 'volt-scale', role: 'img', 'aria-label': `${v} volts on a 10.5 to 15.5 volt scale` },
      h('div', { class: 'bands' }, h('i'), h('i'), h('i'), h('i'), h('i'), h('i')),
      h('span', { class: 'needle', style: `left:${pos(v)}` }),
      h('div', { class: 'ticks' }, [11, 12, 13, 14, 15].map((t) => h('span', { style: `left:${pos(t)}`, text: String(t) })))),
    h('p', { text: `${say} 12.4 V or more at rest is healthy; below 12.0 V, charge it.` }),
    h('ul', { class: 'volt-legend' },
      key('color-mix(in srgb, var(--fault) 80%, var(--panel))', 'Below 11.8 V: flat'),
      key('color-mix(in srgb, var(--ok) 75%, var(--panel))', '12.4–13.0 V: healthy at rest'),
      key('color-mix(in srgb, var(--accent) 70%, var(--panel))', '13.4–14.8 V: charging')),
    seen.length ? h('p', { class: 'small dim', text: `Measured inside the car: ${seen.map(([name, x]) => `${name.toLowerCase()} ${fmtNum(x, 2)} V`).join(', ')}.` }) : null);
}

function factsBlock() {
  const rows = [['31', 'Since codes cleared'], ['30', 'Warm-ups since cleared'], ['2F', 'Fuel level'], ['05', 'Coolant'],
    ['5C', 'Engine oil'], ['46', 'Outside air'], ['33', 'Air pressure'], ['1F', 'Run time']];
  return h('section', { class: 'card', 'aria-labelledby': 'h-facts' },
    h('div', { class: 'card-head' }, h('h2', { id: 'h-facts', text: 'Engine snapshot' }),
      h('span', { class: 'small dim', text: isLive() ? 'Read when this page loaded. Refresh for new values.' : `From the capture on ${fmtDate(S.info?.captured)}` })),
    h('dl', { class: 'facts' }, rows.map(([pid, label]) => {
      const r = pidRow(engine(), pid);
      if (!r || typeof r.value !== 'number') return null;
      return h('div', null, h('dt', { text: label }), h('dd', { class: 'big', text: `${fmtNum(r.value, Number.isInteger(r.value) ? 0 : 1)} ${r.unit}`.trim() }),
        NORMAL[pid] ? eli(NORMAL[pid], 'dd') : null);
    })));
}

// ---------------------------------------------------------------- live
const L = { last: {}, ecu: null, es: null, timer: null, watchdog: null, attempt: 0, paused: false, ui: {}, frames: [], restartT: null };

function selectedPids(ecu = L.ecu) {
  const avail = new Set((S.pids[ecu] || []).map((r) => r.pid));
  const list = store.get(carKey(`live.${ecu}`), null) || LIVE_SET[ecu];
  return list ? list.filter((p) => avail.has(p)) : LIVE_DEFAULT.filter((p) => avail.has(p)).slice(0, 9);
}

function setLink(state, text) {
  const el = $('#bar-link');
  el.dataset.state = state;
  $('#link-text').textContent = text;
  const status = $('#live-status');
  if (status) {
    status.textContent = text;
    $('#live-retry').hidden = state !== 'down';
  }
}

function liveStop() {
  if (L.es) L.es.close();
  L.es = null;
  clearTimeout(L.timer); clearTimeout(L.watchdog);
}

function liveStart() {
  liveStop();
  if (L.paused || current !== 'live' || document.hidden) return;
  const pids = selectedPids();
  if (!pids.length) { setLink('idle', 'Pick at least one reading to start the stream'); return; }
  setLink('wait', L.attempt ? `Reconnecting, attempt ${L.attempt}` : 'Connecting');
  const es = new EventSource(`/api/live?ecu=${encodeURIComponent(L.ecu)}&pids=${pids.join(',')}`);
  L.es = es;
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    L.attempt = 0;
    armWatchdog();
    onFrame(msg);
  };
  es.onerror = () => dropped('Stream dropped');
  armWatchdog();
}

function armWatchdog() {
  clearTimeout(L.watchdog);
  L.watchdog = setTimeout(() => dropped('No data for 8 seconds'), 8000);
}

/** Exponential backoff, capped at 30 s, with a visible countdown so it never spins silently. */
function dropped(reason) {
  if (!L.es) return;
  liveStop();
  L.attempt++;
  let left = Math.min(30, 2 ** (L.attempt - 1));
  const tick = () => {
    if (left <= 0) return liveStart();
    setLink('down', `${reason}. Adapter may be asleep. Retrying in ${left} s (attempt ${L.attempt})`);
    left--;
    L.timer = setTimeout(tick, 1000);
  };
  tick();
}

function onFrame(msg) {
  const now = Date.now();
  L.frames.push(now);
  while (L.frames.length && now - L.frames[0] > 5000) L.frames.shift();
  const rows = Array.isArray(msg.pids) ? msg.pids : [];
  const by = Object.fromEntries(rows.map((r) => [r.pid, r]));
  L.last = by;
  for (const [pid, ui] of Object.entries(L.ui)) ui.update(by[pid], now);
  const hz = L.frames.length > 1 ? (L.frames.length - 1) / ((now - L.frames[0]) / 1000) : 0;
  if (rows.length) setLink('ok', `Streaming ${(ECU_NAME[L.ecu] || '').toLowerCase()} data, ${fmtNum(hz, 1)} updates a second`);
  else setLink('wait', 'Connected, but the car is not answering. Is the ignition on?');
}

function renderLive(el) {
  const rows = S.pids[L.ecu] || [];
  const sel = selectedPids();

  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Module' },
    ecus().map(({ rx: ecu }) => h('button', {
      type: 'button', 'aria-pressed': String(ecu === L.ecu), text: `${ECU_NAME[ecu]} (${ecu})`,
      onclick: () => { L.ecu = ecu; store.set(carKey('ecu'), ecu); L.attempt = 0; renderLive(el); },
    })));
  const pause = h('button', {
    type: 'button', class: 'btn', text: L.paused ? 'Resume' : 'Pause',
    onclick: () => { L.paused = !L.paused; pause.textContent = L.paused ? 'Resume' : 'Pause'; if (L.paused) { liveStop(); setLink('idle', 'Paused'); } else liveStart(); },
  });

  const boxes = rows.map((r) => h('label', null,
    h('input', { type: 'checkbox', value: r.pid, checked: sel.includes(r.pid), onchange: onPick }),
    h('span', { text: r.name }), h('code', { text: r.pid })));
  function onPick() {
    const list = [...el.querySelectorAll('.picker input:checked')].map((i) => i.value);
    store.set(carKey(`live.${L.ecu}`), list);
    $('#picker-count').textContent = `${list.length} of ${rows.length}`;
    clearTimeout(L.restartT);
    L.restartT = setTimeout(() => buildGauges(el), 350);
  }
  const picker = h('details', { class: 'picker' },
    h('summary', null, 'Readings ', h('span', { class: 'dim', id: 'picker-count', text: `${sel.length} of ${rows.length}` })),
    h('fieldset', null, h('legend', { class: 'dim small', text: `Supported by the ${(ECU_NAME[L.ecu] || 'selected').toLowerCase()} module` }), boxes),
    h('div', { class: 'picker-actions' },
      h('button', { type: 'button', class: 'btn', text: 'Use the suggested set', onclick: () => { store.set(carKey(`live.${L.ecu}`), null); renderLive(el); } }),
      h('button', { type: 'button', class: 'btn ghost', text: 'Untick all', onclick: () => { boxes.forEach((b) => { b.firstChild.checked = false; }); onPick(); } })));

  fill(el,
    viewHead('h-live', 'Live data', 'Readings stream from the car as fast as the adapter can poll them. Each chart shows the last minute.'),
    h('div', { class: 'toolbar' }, seg,
      h('span', { class: 'live-status', id: 'live-status', role: 'status', 'aria-live': 'polite' }),
      h('div', { class: 'end' }, pause,
        h('button', { type: 'button', class: 'btn', id: 'live-retry', hidden: true, text: 'Reconnect now', onclick: () => { L.attempt = 0; liveStart(); } }))),
    h('div', { class: 'eli-row' }, { Engine: gloss('PCM'), Transmission: gloss('TCM') }[ECU_NAME[L.ecu]]),
    picker,
    h('div', { class: 'dials' }), h('div', { class: 'tiles' }));
  buildGauges(el);
}

function buildGauges(el) {
  const dials = $('.dials', el), tiles = $('.tiles', el);
  L.ui = {};
  const sel = selectedPids();
  dials.replaceChildren(); tiles.replaceChildren();
  for (const pid of sel) {
    const meta = pidRow(L.ecu, pid) || { name: `PID ${pid}`, unit: '' };
    const ui = pid === '0C' || pid === '0D' ? makeDial(pid, meta) : makeTile(pid, meta);
    (ui.dial ? dials : tiles).append(ui.el);
    L.ui[pid] = ui;
  }
  dials.hidden = !dials.childElementCount;
  tiles.hidden = !tiles.childElementCount;
  liveStart();
}

function makeDial(pid, meta) {
  const g = GAUGE[pid];
  const cx = 100, cy = 100, r = 80, A = 120; // sweep from -120 deg to +120 deg, clockwise from 12 o'clock
  const pt = (deg, rad = r) => [cx + rad * Math.sin(deg * Math.PI / 180), cy - rad * Math.cos(deg * Math.PI / 180)];
  const ang = (v) => -A + (2 * A) * (Math.min(g.max, Math.max(g.min, v)) - g.min) / (g.max - g.min);
  const arc = (a0, a1) => { const [x0, y0] = pt(a0), [x1, y1] = pt(a1); return `M${x0} ${y0} A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`; };
  const ticks = [];
  for (let v = g.min; v <= g.max; v += g.step) {
    const a = ang(v), [x0, y0] = pt(a, r - 9), [x1, y1] = pt(a, r - 15), [tx, ty] = pt(a, r - 25);
    ticks.push(s('line', { class: 'tick', x1: x0, y1: y0, x2: x1, y2: y1 }), s('text', { class: 'tick-l', x: tx, y: ty + 4 }, String(v / (g.scale || 1))));
  }
  const fill = s('path', { class: 'fill', d: arc(-A, A), pathLength: 100, 'stroke-dasharray': '0 100' });
  const val = s('text', { class: 'val', x: cx, y: cy + 12 }, '—');
  const svg = s('svg', { viewBox: '0 0 200 150', role: 'img', 'aria-label': meta.name },
    s('path', { class: 'track', d: arc(-A, A) }),
    g.red ? s('path', { class: 'red', d: arc(ang(g.red), A) }) : null,
    fill, ...ticks, val, s('text', { class: 'unit', x: cx, y: cy + 32 }, meta.unit));
  const name = h('div', { class: 'dial-name', text: meta.name });
  const el = h('div', { class: 'dial' }, svg, name, NORMAL[pid] ? eli(NORMAL[pid]) : null);
  return {
    el, dial: true,
    update(row, now) {
      if (!row || typeof row.value !== 'number') { val.textContent = '—'; name.textContent = `${meta.name}: no reply`; return; }
      const v = row.value;
      val.textContent = fmtNum(v, g.d);
      name.textContent = meta.name;
      fill.setAttribute('stroke-dasharray', `${(ang(v) + A) / (2 * A) * 100} 100`);
      svg.setAttribute('aria-label', `${meta.name} ${fmtNum(v, g.d)} ${meta.unit}`);
    },
  };
}

const RAW_HEX = /^[0-9a-f]{2}( [0-9a-f]{2})*$/i;

function makeTile(pid, meta) {
  const g = gaugeFor(pid, meta.unit);
  const val = h('div', { class: 'tile-val', text: '—' });
  const note = h('div', { class: 'tile-note' });
  const line = s('polyline', { points: '' });
  const chart = s('svg', { viewBox: '0 0 600 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, s('line', { x1: 0, y1: 50, x2: 600, y2: 50 }), line);
  const range = h('div', { class: 'tile-meta' });
  const el = h('div', { class: 'tile' }, h('div', { class: 'tile-name' }, h('span', { text: meta.name }), h('code', { text: pid })), val, note,
    NORMAL[pid] ? eli(NORMAL[pid]) : null, chart, range);
  const hist = [];
  return {
    el,
    update(row, now) {
      el.classList.toggle('stale', !row);
      if (!row) { note.className = 'tile-note'; note.textContent = 'No reply in the last update'; return; }
      const v = row.value;
      note.className = 'tile-note';
      note.textContent = '';
      val.className = 'tile-val';
      if (typeof v === 'number') {
        const d = g?.d ?? (Number.isInteger(v) ? 0 : 2);
        val.replaceChildren(fmtNum(v, d), h('small', { text: row.unit }));
        if (g && (v < g.min || v > g.max)) {
          note.className = 'tile-note bad';
          note.textContent = `Outside ${g.min} to ${g.max} ${row.unit}. The decoder may be misreading this PID (raw ${row.raw}).`;
        }
        hist.push([now, v]);
        while (hist.length && now - hist[0][0] > 60000) hist.shift();
        let lo = Math.min(...hist.map((p) => p[1])), hi = Math.max(...hist.map((p) => p[1]));
        const pad = Math.max((hi - lo) * 0.15, Math.abs(hi) * 0.02, 0.5);
        lo -= pad; hi += pad;
        line.setAttribute('points', hist.map(([t, y]) => `${(600 - (now - t) / 100).toFixed(1)},${(100 - (y - lo) / (hi - lo) * 100).toFixed(1)}`).join(' '));
        range.replaceChildren(h('span', { text: `min ${fmtNum(lo + pad, d)}` }), h('span', { text: 'last 60 s' }), h('span', { text: `max ${fmtNum(hi - pad, d)}` }));
      } else if (Array.isArray(v)) {
        val.replaceChildren(v.map((x) => (typeof x === 'number' ? fmtNum(x, Number.isInteger(x) ? 0 : 1) : String(x))).join(' / '), h('small', { text: row.unit }));
        note.textContent = 'One value per sensor. -40 °C usually means the sensor slot is not fitted.';
      } else if (v == null) {
        val.textContent = '—';
        note.textContent = `Could not decode. Raw bytes: ${row.raw}`;
      } else if (RAW_HEX.test(String(v)) && !row.unit) {
        val.className = 'tile-val raw';
        val.textContent = String(v);
        note.textContent = 'This app does not decode this reading yet, so these are its raw bytes';
      } else {
        val.textContent = String(v);
      }
    },
  };
}

document.addEventListener('visibilitychange', () => {
  if (current !== 'live') return;
  if (document.hidden) { liveStop(); setLink('idle', 'Paused while the tab is hidden'); } else if (!L.paused) liveStart();
});

// ---------------------------------------------------------------- 3D car (hand-written WebGL, no libraries)
/* Only shown when the car folder has a car.bin. World: metres, +x forward, +y up, +z to the car's right.
   Marker spots fit the bundled example. Another car can set its own with "locations" in car.json: applyCar(). */
const LOC = {
  'engine-bay': [[1.65, 0.75, 0.1], [1.4, 0.8, 0.5], [1.4, 0.8, -0.5], [1.9, 0.6, -0.2]],
  'front-grille': [[2.2, 0.45, 0.0]],
  front: [[2.0, 0.65, 0.55]],
  windscreen: [[0.35, 1.35, 0.0]],
  dash: [[0.75, 0.95, 0.3], [0.75, 0.9, -0.1]],
  'dash-left': [[0.75, 0.7, -0.6]],
  'steering-column': [[0.5, 0.85, 0.4], [0.6, 0.7, 0.4]],
  'centre-tunnel': [[0.1, 0.4, 0.0]],
  rear: [[-1.8, 0.7, -0.4]],
};
const LOC_NAME = {
  'engine-bay': 'Engine bay', 'front-grille': 'Behind the front grille', front: 'Front of the car', windscreen: 'Top of the windscreen',
  dash: 'Dashboard', 'dash-left': 'Under the dash, left side', 'steering-column': 'Steering column', 'centre-tunnel': 'Centre tunnel, under the console', rear: 'Rear of the car',
};

function placeModules(mods) {
  const used = {};
  return mods.map((m) => {
    const slots = LOC[m.location];
    if (!slots) return { m, pos: null };
    const i = used[m.location] = (used[m.location] ?? -1) + 1;
    const base = slots[i % slots.length];
    const extra = Math.floor(i / slots.length) * 0.15; // more modules than slots: nudge rearward
    return { m, pos: [base[0] - extra, base[1], base[2]] };
  });
}

/** Floor disc and soft-edged shadow, drawn unlit (alpha < 0 tells the shader). */
function buildFloor(floorCol, shadowCol) {
  const P = [], N = [], C = [];
  const disc = (rx, rz, y, col, n = 48) => {
    for (let i = 0; i < n; i++) {
      const a0 = i / n * Math.PI * 2, a1 = (i + 1) / n * Math.PI * 2;
      P.push(0, y, 0, rx * Math.cos(a0), y, rz * Math.sin(a0), rx * Math.cos(a1), y, rz * Math.sin(a1));
      for (let k = 0; k < 3; k++) { N.push(0, 1, 0); C.push(...col, -1); }
    }
  };
  disc(3.6, 3.6, -0.004, floorCol);
  disc(2.75, 1.25, -0.002, floorCol.map((v, i) => v * 0.6 + shadowCol[i] * 0.4));
  disc(2.55, 1.05, 0, floorCol.map((v, i) => v * 0.35 + shadowCol[i] * 0.65));
  return { p: new Float32Array(P), n: new Float32Array(N), c: new Float32Array(C), count: P.length / 3 };
}

/** blender_export.py makes one from a Blender model. cars/example/build_car.py documents the layout. X forward, Y up, Z to the car's right, metres. */
async function loadCar() {
  const r = await fetch('car.bin', { cache: 'no-cache' });
  if (!r.ok) throw new Error(`car.bin answered HTTP ${r.status}`);
  const buf = await r.arrayBuffer();
  const [magic, nv, ni] = new Uint32Array(buf, 0, 3);
  if (magic !== 0x31524143 || buf.byteLength !== 12 + nv * 20 + ni * 4) throw new Error('car.bin is damaged');
  return { p: new Float32Array(buf, 12, nv * 3), n: new Int8Array(buf, 12 + nv * 12, nv * 4), c: new Uint8Array(buf, 12 + nv * 16, nv * 4), i: new Uint32Array(buf, 12 + nv * 20, ni) };
}

// column-major 4x4 matrices
const M4 = {
  persp(fovy, asp, n, f) { const t = 1 / Math.tan(fovy / 2); return [t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, 2 * f * n / (n - f), 0]; },
  lookAt(e, c, u) {
    const nz = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); };
    const z = nz([e[0] - c[0], e[1] - c[1], e[2] - c[2]]);
    const x = nz([u[1] * z[2] - u[2] * z[1], u[2] * z[0] - u[0] * z[2], u[0] * z[1] - u[1] * z[0]]);
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const d = (a) => a[0] * e[0] + a[1] * e[1] + a[2] * e[2];
    return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -d(x), -d(y), -d(z), 1];
  },
  mul(a, b) { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; },
  apply(m, [x, y, z]) { return [0, 1, 2, 3].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r]); },
};

const VS = `attribute vec3 p;attribute vec3 n;attribute vec4 c;uniform mat4 mvp;varying vec3 vn;varying vec4 vc;varying vec3 vp;
void main(){gl_Position=mvp*vec4(p,1.);vn=n;vc=c;vp=p;}`;
const FS = `precision mediump float;varying vec3 vn;varying vec4 vc;varying vec3 vp;uniform vec3 eye;uniform vec3 L;
void main(){if(vc.a<0.){gl_FragColor=vec4(vc.rgb,1.);return;}
vec3 n=normalize(vn);vec3 v=normalize(eye-vp);float d=max(dot(n,L),0.);float hemi=.5+.5*n.y;
vec3 col=vc.rgb*(.30+.62*d+.28*hemi);float sp=pow(max(dot(reflect(-L,n),v),0.),30.)*vc.a;
float rim=pow(1.-max(dot(n,v),0.),3.)*.22*vc.a;gl_FragColor=vec4(col+vec3(sp*.7+rim),1.);}`;

function hexRGB(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.5, 0.5, 0.5];
  const n = parseInt(m[1], 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** Orbitable car with HTML module markers projected on top. Returns null if WebGL is unavailable. */
function createViewer(wrap, canvas, markersEl) {
  const gl = canvas.getContext('webgl', { antialias: true, alpha: true });
  if (!gl || !gl.getExtension('OES_element_index_uint')) return null;
  const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); return o; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);
  const loc = { mvp: gl.getUniformLocation(prog, 'mvp'), eye: gl.getUniformLocation(prog, 'eye'), L: gl.getUniformLocation(prog, 'L') };
  const attr = Object.fromEntries(['p', 'n', 'c'].map((k) => [k, gl.getAttribLocation(prog, k)]));
  Object.values(attr).forEach((a) => gl.enableVertexAttribArray(a));
  const buffer = (data, target = gl.ARRAY_BUFFER) => { const o = gl.createBuffer(); gl.bindBuffer(target, o); gl.bufferData(target, data, gl.STATIC_DRAW); return o; };
  const bind = (k, buf, size, type) => { gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.vertexAttribPointer(attr[k], size, type, type !== gl.FLOAT, 0, 0); };
  let floor, car;
  function upload() { // the floor follows the page theme; the car does not
    const css = getComputedStyle(document.documentElement);
    const f = buildFloor(hexRGB(css.getPropertyValue('--raise')), hexRGB(css.getPropertyValue('--line')));
    if (floor) ['p', 'n', 'c'].forEach((k) => gl.deleteBuffer(floor[k]));
    floor = { p: buffer(f.p), n: buffer(f.n), c: buffer(f.c), count: f.count };
  }
  upload();
  loadCar().then((m) => {
    car = { p: buffer(m.p), n: buffer(m.n), c: buffer(m.c), i: buffer(m.i, gl.ELEMENT_ARRAY_BUFFER), count: m.i.length };
    dirty = true; kick();
  }, (err) => wrap.querySelector('.viewer-hint')?.replaceWith(h('span', { class: 'viewer-hint', role: 'status', text: `The car model did not load (${err.message}). The markers still work.` })));
  gl.enable(gl.DEPTH_TEST);

  const cam = { yaw: 0.62, pitch: 0.34, dist: 8.2, target: [0.05, 0.62, 0] };
  let auto = !reducedMotion.matches, raf = 0, running = false, dirty = true, last = 0, markers = [];
  const ptrs = new Map();

  function resize() {
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    dirty = true; kick();
  }
  function frame(t) {
    raf = 0;
    if (!running) return;
    const dt = last ? Math.min(64, t - last) : 16; last = t;
    if (auto) { cam.yaw += dt * 0.00012; dirty = true; }
    if (dirty) draw();
    if (auto || ptrs.size) raf = requestAnimationFrame(frame); else last = 0;
  }
  function kick() { if (running && !raf) raf = requestAnimationFrame(frame); }
  function draw() {
    dirty = false;
    const { yaw, pitch, target: tg } = cam;
    const dist = cam.dist * Math.max(1, 1.3 / (canvas.width / canvas.height)); // vertical FOV: back off on narrow screens
    const eye = [tg[0] + dist * Math.cos(pitch) * Math.cos(yaw), tg[1] + dist * Math.sin(pitch), tg[2] + dist * Math.cos(pitch) * Math.sin(yaw)];
    const w = canvas.width, hgt = canvas.height;
    const mvp = M4.mul(M4.persp(0.55, w / hgt, 0.5, 40), M4.lookAt(eye, tg, [0, 1, 0]));
    gl.viewport(0, 0, w, hgt);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniformMatrix4fv(loc.mvp, false, new Float32Array(mvp));
    gl.uniform3fv(loc.eye, eye);
    const l = [0.45, 0.8, 0.35], ll = Math.hypot(...l); gl.uniform3fv(loc.L, l.map((x) => x / ll));
    bind('p', floor.p, 3, gl.FLOAT); bind('n', floor.n, 3, gl.FLOAT); bind('c', floor.c, 4, gl.FLOAT);
    gl.drawArrays(gl.TRIANGLES, 0, floor.count);
    if (car) {
      bind('p', car.p, 3, gl.FLOAT); bind('n', car.n, 4, gl.BYTE); bind('c', car.c, 4, gl.UNSIGNED_BYTE);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, car.i);
      gl.drawElements(gl.TRIANGLES, car.count, gl.UNSIGNED_INT, 0);
    }
    // project markers; ones on the far side of the car are dimmed
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    const centre = M4.apply(mvp, [0, 0.7, 0]), cDepth = centre[2] / centre[3];
    for (const mk of markers) {
      const c = M4.apply(mvp, mk.pos);
      const x = (c[0] / c[3] + 1) / 2 * cw, y = (1 - c[1] / c[3]) / 2 * ch;
      mk.el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`;
      mk.el.classList.toggle('far', c[2] / c[3] > cDepth + 0.0015);
    }
  }
  const api = { onAuto: null };
  const stopAuto = () => { if (auto) { auto = false; api.onAuto?.(false); } };

  canvas.addEventListener('pointerdown', (e) => { canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.clientX, e.clientY]); stopAuto(); kick(); });
  canvas.addEventListener('pointermove', (e) => {
    const prev = ptrs.get(e.pointerId);
    if (!prev) return;
    if (ptrs.size === 1) {
      cam.yaw += (e.clientX - prev[0]) * 0.008;
      cam.pitch = Math.min(1.25, Math.max(0.05, cam.pitch + (e.clientY - prev[1]) * 0.006));
    } else if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      const before = Math.hypot(a[0] - b[0], a[1] - b[1]);
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      const [c, d] = [...ptrs.values()];
      const after = Math.hypot(c[0] - d[0], c[1] - d[1]);
      if (before > 0 && after > 0) cam.dist = Math.min(14, Math.max(4.5, cam.dist * before / after));
    }
    ptrs.set(e.pointerId, [e.clientX, e.clientY]);
    dirty = true; kick();
  });
  const up = (e) => { ptrs.delete(e.pointerId); };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); stopAuto(); cam.dist = Math.min(14, Math.max(4.5, cam.dist * (1 + e.deltaY * 0.0012))); dirty = true; kick(); }, { passive: false });
  canvas.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: () => { cam.yaw -= 0.15; }, ArrowRight: () => { cam.yaw += 0.15; }, ArrowUp: () => { cam.pitch = Math.min(1.25, cam.pitch + 0.1); },
      ArrowDown: () => { cam.pitch = Math.max(0.05, cam.pitch - 0.1); }, '+': () => { cam.dist = Math.max(4.5, cam.dist - 0.6); }, '=': () => { cam.dist = Math.max(4.5, cam.dist - 0.6); },
      '-': () => { cam.dist = Math.min(14, cam.dist + 0.6); } }[e.key];
    if (!k) return;
    e.preventDefault(); stopAuto(); k(); dirty = true; kick();
  });
  reducedMotion.addEventListener('change', () => { if (reducedMotion.matches) auto = false; });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { upload(); dirty = true; kick(); });
  new ResizeObserver(resize).observe(wrap);

  return Object.assign(api, {
    setMarkers(list) { markers = list; dirty = true; kick(); },
    start() { running = true; resize(); },
    stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; last = 0; },
    toggleAuto() { auto = !auto && !reducedMotion.matches; kick(); return auto; },
  });
}

// ---------------------------------------------------------------- modules
let viewer;
let viewerDom;
let selectedReq = null;
const CONF_TEXT = {
  high: 'High confidence: identified by its part number.',
  medium: 'Medium confidence: its address fits, but nothing else confirms it.',
  low: 'Low confidence: it answered but gave too little to identify it. If you find out what it is, put the name in car.json.',
};

function marker(m, c, extraClass) {
  const badge = c.fault ? h('span', { class: 'badge', text: String(c.fault) }) : c.warn ? h('span', { class: 'badge warn', text: String(c.warn) }) : null;
  return h('button', {
    type: 'button', class: `node${extraClass ? ' ' + extraClass : ''}`, 'data-conf': m.confidence, 'data-req': m.req,
    'data-fault': c.fault ? 'true' : null, 'aria-pressed': String(m.req === selectedReq),
    'aria-label': `${m.req} ${m.name}, ${m.confidence} confidence${c.fault ? `, ${plural(c.fault, 'confirmed fault')}` : ''}`,
    onclick: () => selectModule(m.req),
  }, m.confidence === 'low' ? '?' : m.req, badge);
}

function selectModule(req, focusList) {
  selectedReq = req;
  history.replaceState(null, '', `#modules/${req}`);
  document.querySelectorAll('#view-modules [data-req]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.req === req)));
  renderDetail();
  if (!$('#ask-body').hidden) paintAsk();
  if (focusList) document.querySelector(`#view-modules .mod-list [data-req="${req}"]`)?.focus();
}

function renderDetail() {
  const box = $('#mod-detail');
  const m = S.modules.find((x) => x.req === selectedReq);
  if (!box || !m) return;
  const c = codesFor(m);
  const confirmed = c.entries.filter((e) => e.cls === 'fault');
  const codesLine = !c.read ? 'Will not share its codes with this app.'
    : [c.fault ? `${plural(c.fault, 'confirmed fault')}.` : 'No confirmed faults.', c.warn ? `${plural(c.warn, 'entry', 'entries')} failed recently.` : null,
      c.quiet ? `${c.quiet} self-tests not run yet this drive (not faults).` : (c.fault || c.warn ? null : 'Nothing stored.')].filter(Boolean).join(' ');
  fill(box,
    h('div', { class: 'card-head' }, h('span', { class: 'mono dim', text: m.req }), h('span', { class: 'pill plain', text: `${m.confidence[0].toUpperCase()}${m.confidence.slice(1)} confidence` })),
    h('h2', { text: shortName(m.name) }),
    m.job ? h('p', { class: 'job', text: m.job }) : null,
    confirmed.length ? h('div', { class: 'faultbox' },
      h('strong', { text: `${plural(confirmed.length, 'confirmed fault')}: ${confirmed.map((e) => e.code).join(', ')}` }),
      h('div', { class: 'row' }, confirmed.map((e) => h('a', { href: fixHref(m.req, e.code), text: `Fix ${e.code}` })))) : null,
    h('dl', { class: 'kv' }, ...[
      ['Full name', m.name, 'txt'], ['Address', `request ${m.req} · reply ${m.rx}`], ['Location', LOC_NAME[m.location] || m.location || 'Not known', 'txt'],
      ['Software part', m.part], ['Hardware part', m.hw], ['Serial', m.serial], ['Codes', codesLine, 'txt'],
    ].map(([k, v, cls]) => [h('dt', { text: k }), h('dd', { class: cls, text: v || 'Not reported' })])),
    h('p', { class: 'small dim', text: CONF_TEXT[m.confidence] || '' }),
    c.read && (c.entries.length || c.obd) ? h('a', { href: `#codes/${m.req}`, text: 'Show this module in Faults' }) : null);
}

function renderModules(el, arg) {
  const placed = placeModules(S.modules);
  selectedReq = S.modules.some((m) => m.req === arg) ? arg : selectedReq || S.modules.find((m) => codesFor(m).fault)?.req || S.modules[0]?.req;

  // the canvas and its context survive re-renders; only markers are rebuilt
  if (!viewerDom && S.info?.has_model) {
    const canvas = h('canvas', { tabindex: '0', 'aria-label': '3D model of the car. Drag or use arrow keys to turn it, scroll or plus and minus to zoom.' });
    const marks = h('div', { class: 'marks' });
    const wrap = h('div', { class: 'viewer' }, canvas, marks, h('span', { class: 'viewer-hint', 'aria-hidden': 'true', text: 'Drag to turn · scroll or pinch to zoom' }));
    viewerDom = { wrap, canvas, marks };
    viewer = createViewer(wrap, canvas, marks);
    if (!viewer) wrap.replaceChildren(h('p', { class: 'viewer-fallback', text: 'The 3D view needs WebGL, which this browser has turned off. The module list still works.' }));
  }
  const markers = placed.filter((p) => p.pos).map(({ m, pos }) => ({ m, pos, el: marker(m, codesFor(m)) }));
  viewerDom?.marks.replaceChildren(...markers.map((x) => x.el));

  const groups = {};
  for (const { m } of placed) (groups[LOC_NAME[m.location] || 'Location not known'] ||= []).push(m);
  const list = h('div', { class: 'mod-list' }, Object.entries(groups).map(([where, mods]) => h('section', null,
    h('h3', { text: where }),
    h('ul', null, mods.map((m) => {
      const c = codesFor(m);
      return h('li', null, h('button', { type: 'button', class: 'mod-row', 'data-req': m.req, 'data-conf': m.confidence, 'aria-pressed': String(m.req === selectedReq), onclick: () => selectModule(m.req, true) },
        h('span', { class: 'mod-req', text: m.req }), h('span', { class: 'mod-name' }, h('b', { text: shortName(m.name) }), m.job ? eli(m.job, 'span') : null),
        c.fault ? h('span', { class: 'pill fault', text: `${c.fault} confirmed` }) : c.warn ? h('span', { class: 'pill warn', text: `${c.warn} recent` }) : null));
    })))));

  const autoBtn = viewer ? h('button', { type: 'button', class: 'btn ghost', text: reducedMotion.matches ? 'Turntable off (reduced motion)' : 'Stop turning', disabled: reducedMotion.matches,
    onclick: () => { autoBtn.textContent = viewer.toggleAuto() ? 'Stop turning' : 'Turn slowly'; } }) : null;
  if (viewer) viewer.onAuto = (on) => { if (!reducedMotion.matches) autoBtn.textContent = on ? 'Stop turning' : 'Turn slowly'; };

  fill(el,
    viewHead('h-modules', 'Modules', `${plural(S.modules.length, 'computer')} answered on the OBD port. Pick one to see what is known about it.${viewerDom ? ' Markers show the area each lives in, not the exact mounting point.' : ''}`),
    gloss('Module'),
    h('div', { class: 'mod-layout' },
      !viewerDom ? null : h('div', { class: 'stage', role: 'region', 'aria-label': 'Car map' }, viewerDom.wrap,
        h('div', { class: 'stage-foot' },
          h('ul', { class: 'legend', 'aria-label': 'Legend' },
            h('li', null, h('i', { class: 'high' }), 'High confidence'), h('li', null, h('i'), 'Medium'), h('li', null, h('i', { class: 'low' }), 'Low, shown as ?'),
            h('li', null, h('i', { class: 'faulty' }), 'Has a confirmed fault')),
          autoBtn)),
      h('div', { class: 'mod-side' }, h('section', { class: 'card detail-card', id: 'mod-detail', 'aria-live': 'polite' }), list)));
  renderDetail();
  if (viewer) { viewer.setMarkers(markers); viewer.start(); }
}

// ---------------------------------------------------------------- faults
const CLR = { step: 'idle', busy: false, reply: null, error: null };
const OPEN = { code: undefined }; // which code card is expanded; undefined = the first one

function flagChips(e) {
  const rank = { fault: 0, warn: 1, '': 2 };
  const bits = STATUS_BITS.filter(([bit]) => e.status & bit).sort((a, b) => rank[a[2]] - rank[b[2]]);
  const fresh = bits.filter(([, label]) => !ELI.seen.has(`flag:${label}`)); // plain words only the first time per view
  fresh.forEach(([, label]) => ELI.seen.add(`flag:${label}`));
  return h('div', { class: 'flags-wrap' },
    h('div', { class: 'flags' }, bits.map(([, label, cls, title]) => h('span', { class: `flag ${cls}`, title, text: label }))),
    fresh.map(([, label, , , plain]) => h('p', { class: 'eli' }, h('b', { text: label }), ` = ${plain}.`)));
}

function codeHelp(code) {
  const x = codeHelpFor(code);
  if (!x) return h('div', { class: 'code-help' }, h('div', null, h('h4', { text: 'What it means' }), h('p', { text: meaning(code) })));
  return h('div', { class: 'code-help' },
    h('div', null, h('h4', { text: 'What it means' }), h('p', { text: x.means })),
    h('div', null, h('h4', { text: 'Best thing to do' }), h('p', { text: x.best })),
    h('div', null, h('h4', { text: 'Other options' }), h('ul', null, (x.other || []).map((t) => h('li', { text: t })))),
    h('p', { class: 'src', text: `Source: ${x.source || 'not given'}.` }));
}

/** One fault, plain meaning first. Expand for the car.json advice; Fix it opens the step-by-step flow. */
function codeCard(e, open) {
  const more = h('div', { class: 'code-more', id: `more-${e.mod}-${e.code}`, hidden: !open }, codeHelp(e.code));
  const toggle = h('button', { type: 'button', class: 'btn', 'aria-expanded': String(open), 'aria-controls': more.id, text: open ? 'Hide details' : 'Details',
    onclick: () => { const on = more.hidden; more.hidden = !on; toggle.setAttribute('aria-expanded', String(on)); toggle.textContent = on ? 'Hide details' : 'Details'; OPEN.code = on ? e.code : null; } });
  return h('article', { class: 'code-card' },
    h('div', { class: 'code-top' },
      h('div', null,
        h('h3', { text: codeTitle(e.code) }),
        h('div', { class: 'code-meta' }, h('span', { class: 'dtc-code', text: e.code }),
          h('span', { text: `${shortName(moduleName(e.mod))} · ${e.mod}` }), h('span', { text: faultType(e.code) })),
        flagChips(e)),
      h('div', { class: 'row' }, toggle,
        h('button', { type: 'button', class: 'btn', text: 'Ask', 'aria-label': `Ask the mechanic about ${e.code}`, onclick: () => { ASK.code = e.code; openAsk(`Is ${e.code} serious?`); } }),
        h('a', { class: 'btn primary', href: fixHref(e.mod, e.code), text: 'Fix it', 'aria-label': `Fix ${e.code}` }))),
    more);
}

function dtcTable(entries, req) {
  return h('table', { class: 'dtc-table' },
    h('thead', null, h('tr', null, h('th', { text: 'Code' }), h('th', { text: 'Fault type' }), h('th', { text: 'Status' }), h('th', { text: 'Meaning' }))),
    h('tbody', null, entries.map((e) => h('tr', null,
      h('td', { class: 'dtc-code', text: e.code }),
      h('td', { text: faultType(e.code) || 'Emissions' }),
      h('td', null, flagChips(e)),
      h('td', { class: 'dim' }, codeHelpFor(e.code)?.means || meaning(e.code),
        e.cls !== 'quiet' ? h('div', null, h('a', { href: fixHref(req, e.code), text: `Fix ${e.code}` })) : null)))));
}

function renderCodes(el, arg) {
  const head = viewHead('h-codes', 'Faults', `Every module's fault memory, most urgent first.${S.dtc?.read_at ? ` Read ${fmtDate(S.dtc.read_at)}.` : ''}`);
  if (!S.dtc) { el.replaceChildren(head, h('p', { class: 'dim', text: 'Reading fault codes. In live mode this takes about a minute.' })); return; }
  const mods = S.modules.map((m) => ({ m, c: codesFor(m) }));
  const all = mods.flatMap(({ m, c }) => c.entries.map((e) => ({ ...e, mod: m.req })));
  const needs = all.filter((e) => e.cls === 'fault').sort((a, b) => urgency(a) - urgency(b));
  const missed = unread();
  const watch = all.filter((e) => e.cls === 'warn');
  const nQuiet = mods.reduce((a, { c }) => a + c.quiet, 0);
  const obd = obdTotals();
  const nObd = obd.stored + obd.pending + obd.permanent;
  const lamp = all.some((e) => e.warning_lamp);
  if (OPEN.code === undefined) OPEN.code = needs[0]?.code ?? null;

  const go = (id) => () => $(`#${id}`)?.scrollIntoView({ block: 'start', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  const jumpBtn = (id, state, text) => h('button', { type: 'button', 'data-state': state, onclick: go(id) }, state ? h('span', { class: 'lamp', 'aria-hidden': 'true' }) : null, text);
  const jump = h('nav', { class: 'jump', 'aria-label': 'Jump to section' },
    jumpBtn('sec-needs', needs.length ? 'fault' : 'ok', `Needs action · ${needs.length}`),
    watch.length ? jumpBtn('sec-watch', 'warn', `Watch · ${watch.length}`) : null,
    nQuiet ? jumpBtn('sec-quiet', 'quiet', `Not faults · ${nQuiet}`) : null,
    jumpBtn('sec-obd', nObd ? 'warn' : 'ok', `Emissions · ${nObd}`),
    jumpBtn('sec-mods', null, `By module · ${S.modules.length}`));

  const section = (id, title, lede, ...kids) => h('section', { class: 'section', id, 'aria-labelledby': `${id}-h` },
    h('div', { class: 'section-head' }, h('h2', { id: `${id}-h`, text: title }), lede ? h('p', { text: lede }) : null), kids);

  const needsSec = section('sec-needs', 'Needs action',
    needs.length ? `Confirmed by the car${lamp ? ', and at least one module is asking for a warning light' : ''}. Start with the first one.` : missed.length ? 'Nothing confirmed in what could be read.' : 'No module has a confirmed fault.',
    missed.length ? h('div', { class: 'callout', role: 'status' }, h('strong', { text: 'Some codes could not be read, so faults may be missing.' }),
      h('ul', null, missed.map((u) => h('li', { text: `${u.name} (${u.id}): ${u.why}` }))),
      h('p', { text: isLive() ? 'Check the ignition is on and close other OBD apps, then press Refresh.' : 'Connect to the car and refresh to read them again.' })) : null,
    h('div', { class: 'eli-row' }, gloss('DTC')),
    needs.map((e) => codeCard(e, e.code === OPEN.code)));
  const watchSec = watch.length ? section('sec-watch', 'Watch', 'Failed recently or since the last clear, but not confirmed. Usually nothing to do unless it comes back.',
    watch.map((e) => codeCard(e, e.code === OPEN.code))) : null;
  const quietSec = nQuiet ? h('section', { class: 'callout', id: 'sec-quiet', 'aria-labelledby': 'sec-quiet-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'sec-quiet-h', text: `${nQuiet} entries are not faults` }),
      h('button', { type: 'button', class: 'btn', text: 'See them by module', onclick: go('sec-mods') })),
    h('p', { text: 'They only say "not tested yet this drive". Modules run their self-tests while the car is driven; with the engine off most cannot run. They clear on their own after a normal drive. Chase only entries marked Confirmed, Pending, Failing now or Warning lamp.' }),
    gloss('Not tested yet this drive')) : null;

  const obdSec = section('sec-obd', 'Emissions codes', 'OBD modes 03 (stored), 07 (pending) and 0A (permanent).',
    h('div', { class: 'eli-row' }, gloss('OBD')),
    h('div', { class: 'obd-codes' }, Object.entries(S.dtc.obd || {}).map(([rx, e]) => h('div', null,
      h('h3', null, `${ECU_NAME[rx] || rx} `, h('span', { class: 'dim', text: rx })),
      h('dl', null, [['03', 'Stored'], ['07', 'Pending'], ['0A', 'Permanent']].flatMap(([k, label]) => [
        h('dt', { text: label }), h('dd', { class: e[k] == null ? 'dim' : '', text: e[k] == null ? 'No answer' : e[k].length ? e[k].map((c) => `${c}: ${codeTitle(c)}`).join('; ') : 'None' })]))))));

  const modsSec = section('sec-mods', 'By module', 'Full code memory of every module (UDS). Open one to see each entry.',
    h('div', { class: 'eli-row' }, gloss('UDS')),
    h('div', null, mods.map(({ m, c }) => h('details', { class: 'mod-codes', id: `codes-${m.req}`, open: arg === m.req ? true : null },
      h('summary', null, h('h3', { text: shortName(m.name) }), h('span', { class: 'mono', text: m.req }),
        h('span', { class: 'counts' },
          S.dtc.unread?.[m.req] ? h('span', { class: 'warn', text: 'Not fully read' }) : !c.read ? h('span', { text: 'No code reading' }) : null,
          c.fault ? h('span', { class: 'fault', text: `${c.fault} confirmed` }) : null,
          c.warn ? h('span', { class: 'warn', text: `${c.warn} recent` }) : null,
          c.read ? h('span', { text: c.quiet ? `${c.quiet} not tested yet` : c.fault + c.warn ? '' : S.dtc.unread?.[m.req] ? '' : 'No codes' }) : null)),
      h('div', null,
        S.dtc.unread?.[m.req] ? h('p', { class: 'small', text: `Not fully read: ${S.dtc.unread[m.req]}. Codes may be missing.` }) : null,
        !c.read && S.dtc.unread?.[m.req] ? null : !c.read ? h('p', { class: 'small dim', text: 'This module will not share its codes with this app. That does not mean it has none.' })
          : c.entries.length ? dtcTable(c.entries, m.req) : h('p', { class: 'small dim', text: 'The module returned no codes.' }),
        c.empty ? h('p', { class: 'small dim', text: `Hidden: ${plural(c.empty, 'empty P0000 record')} at the end of the reply (padding, not a code).` }) : null)))));

  const legend = h('section', { class: 'card', 'aria-labelledby': 'h-legend' },
    h('h2', { id: 'h-legend', text: 'What the labels mean' }),
    h('dl', { class: 'flag-legend' }, STATUS_BITS.map(([, label, cls, , plain]) => h('div', null,
      h('dt', null, h('span', { class: `flag ${cls}`, text: label })), h('dd', { text: `${plain[0].toUpperCase()}${plain.slice(1)}.` })))));

  fill(el, head, jump,
    h('div', { class: 'split' },
      h('div', { class: 'main-col' }, needsSec, watchSec, quietSec, obdSec, modsSec),
      h('div', { class: 'side-col' }, noticedBox(), clearBox(), historyBlock(), legend)));
  if (arg) $(`#codes-${CSS.escape(arg)}`)?.scrollIntoView({ block: 'start', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
}

/** Mode 04 control, used by the Faults page and by the Fix steps of a code only mode 04 can clear. */
function emissionsClear(st, code, after) {
  const monitors = allMonitors();
  const who = ecus().map((e) => e.name.toLowerCase()).join(' and ');
  return clearControl(st, {
      code, after, scope: 'obd', label: 'Clear emissions codes', confirmLabel: 'Clear codes and reset self-tests',
      explain: [
        h('p', { text: `Sends OBD mode 04 to: ${who}. Do this after a repair, not to hide a fault: a real fault comes back.` }),
        h('p', { class: 'eli' }, h('b', { text: 'Clear' }), ` = ${PLAIN.Clear}.`)],
      warning: [
        h('p', null, h('strong', { text: 'This also resets the emissions self-tests (readiness monitors).' })),
        h('p', { class: 'eli' }, h('b', { text: 'Self-tests reset' }), ` = ${PLAIN['Self-tests reset']}.`),
        h('ul', null,
          h('li', { text: 'Stored and pending codes and freeze-frame data are erased.' }),
          h('li', { text: monitors.length ? `These go back to incomplete until the car is driven enough to rerun them: ${monitors.map((x) => x.name).join(', ')}.` : 'Every self-test goes back to incomplete until the car is driven enough to rerun it.' }),
          h('li', { text: 'Body and chassis module codes are not affected. Clear those one module at a time from a fault\'s Fix steps.' }))],
  });
}
const clearBox = () => h('section', { class: 'card', 'aria-labelledby': 'h-clear' }, h('h2', { id: 'h-clear', text: 'Clear emissions codes' }), emissionsClear(CLR));

// ---------------------------------------------------------------- clearing, shared by the emissions box and Resolve
/** before/after are lists for a module clear and {module: [codes]} for an emissions clear. */
const flatCodes = (x) => (Array.isArray(x) ? x : Object.entries(x || {}).flatMap(([mod, list]) => (list || []).map((c) => `${c} (${mod})`)))
  .map((c) => (typeof c === 'string' ? c : c?.code)).filter(Boolean);
const moduleName = (req) => S.modules.find((m) => m.req === req)?.name || `Module ${req}`;
const scopeName = (e) => (e.scope === 'obd' ? 'emissions codes' : `${moduleName(e.module).split(/[:(]/)[0].trim()} (${e.module})`);
const resTime = (t) => fmtDate(String(t || '').replace(' ', 'T'));

function clearResult(entry, code) {
  const before = flatCodes(entry.before), after = flatCodes(entry.after);
  if (!entry.ok) {
    return h('div', { class: 'res-result', 'data-state': 'fault', role: 'status' },
      h('strong', { text: 'The car did not confirm the clear.' }),
      h('p', null, 'It replied: ', h('code', { text: String(entry.reply || 'no reply') })),
      h('p', { class: 'small dim', text: 'Check the ignition is on with the engine off, then read the codes again to see what is still stored.' }));
  }
  if (entry.verified === false) {
    return h('div', { class: 'res-result', 'data-state': 'warn', role: 'status' },
      h('strong', { text: 'Cleared, but not checked.' }),
      h('p', { text: 'The car accepted the clear, but its codes could not be read afterwards. Press Refresh to see whether they are gone.' }));
  }
  const stillThere = code ? after.filter((c) => c.startsWith(code)) : after;
  const list = (title, codes) => h('div', null, h('h4', { text: title }), codes.length ? h('ul', null, codes.map((c) => h('li', { text: c }))) : h('p', { class: 'small dim', text: 'None' }));
  return h('div', { class: 'res-result', 'data-state': stillThere.length ? 'warn' : 'ok', role: 'status' },
    h('strong', { text: stillThere.length ? `${code || plural(stillThere.length, 'code')} ${stillThere.length === 1 && code ? 'is' : 'are'} still there.` : code ? `${code} is gone.` : 'All cleared.' }),
    h('p', { text: stillThere.length ? 'The module wrote it again straight away, so the problem is still present. Go back to the plan.'
      : code ? 'The module memory no longer holds it. Drive the car and check again later to be sure it stays gone.' : 'No meaningful codes came back. Drive the car and check again later to be sure they stay gone.' }),
    h('div', { class: 'beforeafter' }, list('Before', before), list('After', after)));
}

/** Two-step clear with a typed reason. `st` holds this control's state between re-renders. */
function clearControl(st, o) {
  const box = h('div', { class: 'clear-ctl' }, o.explain);
  if (isLive()) box.append(h('p', { class: 'small', text: 'Needs the ignition on and the engine off, parked. An engine that stop-start has paused at the lights does not count as off. Clearing is experimental and at your own risk.' }));
  const again = () => { const fresh = clearControl(st, o); box.replaceWith(fresh); return fresh; };
  if (!isLive()) {
    box.append(h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn danger-outline', disabled: true, text: `${o.label}…` }),
      h('span', { class: 'small dim', text: `Not available in ${S.info?.mode || 'offline'} mode: there is no car connected. Clearing needs the live server with the car on.` })));
  } else if (st.step !== 'confirm') {
    box.append(h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn danger-outline', text: `${o.label}…`, onclick: () => { st.step = 'confirm'; st.result = st.error = null; again().querySelector('input')?.focus(); } })));
  } else {
    const id = `reason-${o.scope}-${o.module || 'obd'}`;
    const input = h('input', { type: 'text', id, value: st.reason || '', maxlength: '300', autocomplete: 'off', disabled: st.busy,
      oninput: () => { st.reason = input.value; go.disabled = !input.value.trim(); } });
    const go = h('button', {
      type: 'button', class: 'btn danger', disabled: st.busy || !(st.reason || '').trim(), text: st.busy ? 'Clearing' : o.confirmLabel,
      onclick: async () => {
        st.busy = true; again();
        try {
          st.result = await postJSON('/api/dtc/clear', { scope: o.scope, module: o.module, confirm: true, reason: st.reason.trim() });
        } catch (err) { st.error = err.message; }
        st.busy = false; st.step = 'idle'; st.reason = '';
        await loadAll();
        o.after?.();
      },
    });
    box.append(h('div', { class: 'res-confirm', role: 'group', 'aria-label': 'Confirm clearing' }, o.warning,
      h('label', { for: id, text: 'Why are you clearing? This is saved in History.' }), input,
      h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'btn ghost', disabled: st.busy, text: 'Cancel', onclick: () => { st.step = 'idle'; again(); } }))));
  }
  if (st.result) box.append(clearResult(st.result, o.code));
  if (st.error) box.append(h('p', { role: 'alert', class: 'small', text: `Clearing failed: ${st.error}` }));
  return box;
}

function historyBlock() {
  const items = [...(S.resolutions || [])].reverse();
  const line = (e) => {
    if (e.kind === 'note') return `Note${e.code ? ` on ${e.code}` : ''}${e.module ? ` (${shortName(moduleName(e.module))})` : ''}: ${e.note}`;
    if (e.kind !== 'clear') return JSON.stringify(e);
    const before = flatCodes(e.before), after = flatCodes(e.after);
    if (!e.ok) return `Tried to clear ${scopeName(e)}. Not confirmed: ${e.reply || 'no reply'}.`;
    if (e.verified === false) return `Cleared ${scopeName(e)}, but the codes could not be read afterwards.`;
    return `Cleared ${scopeName(e)}. ${plural(before.length, 'code')} before, ${after.length} after.${after.length ? ' Some came straight back, so those problems are still there.' : ''}`;
  };
  return h('section', { class: 'card', 'aria-labelledby': 'h-history' },
    h('h2', { id: 'h-history', text: 'Your notes and clears' }),
    items.length ? h('ul', { class: 'history' }, items.map((e) => h('li', null,
      h('time', { text: resTime(e.time) }), h('span', { text: line(e) }),
      e.reason ? h('span', { class: 'reason', text: `Reason: ${e.reason}` }) : null)))
      : h('p', { class: 'small dim', text: 'Nothing recorded yet. Notes you save and codes you clear appear here, newest first.' }));
}

// ---------------------------------------------------------------- resolve one code
const RES = { code: null, module: null, ctrl: null, tick: null, error: null, checked: null, note: '', noteMsg: null, clr: {} };
const planKey = () => carKey(`plan.${RES.module}.${RES.code}`);

function renderFix(el, req, code) {
  if (RES.code !== code || RES.module !== req) Object.assign(RES, { code, module: req, error: null, checked: null, note: '', noteMsg: null, clr: {} });
  renderResolve();
}

function currentEntry() {
  const m = S.modules.find((x) => x.req === RES.module);
  return m ? codesFor(m).entries.find((e) => e.code === RES.code) || null : null;
}

async function getPlan() {
  if (RES.ctrl) return;
  const ctrl = new AbortController();
  RES.ctrl = ctrl; RES.error = null;
  const timer = setTimeout(() => ctrl.abort('timeout'), ASK_TIMEOUT_MS);
  const e = currentEntry();
  const flags = e ? STATUS_BITS.filter(([bit]) => e.status & bit).map(([, label]) => label) : [];
  renderResolve();
  try {
    const res = await requestAsk({
      mode: 'plan', eli5: ELI.on,
      question: `Make a resolution plan for ${RES.code} on the ${moduleName(RES.module)} (${RES.module}).`,
      context: { view: 'resolve', code: RES.code, module: RES.module, status: flags, live: isLive() },
    }, ctrl.signal);
    sess.set(planKey(), { ...res, at: Date.now() });
  } catch (err) { RES.error = err.message; }
  clearTimeout(timer);
  RES.ctrl = null;
  renderResolve();
}

function renderResolve() {
  const body = $('#view-fix');
  if (current !== 'fix') return;
  clearInterval(RES.tick);
  const code = RES.code, req = RES.module;
  const crumb = h('nav', { class: 'crumb', 'aria-label': 'Breadcrumb' }, h('a', { href: '#codes', text: 'Faults' }), ' / ', h('span', { 'aria-current': 'page', text: code || 'Fix' }));
  if (!code || !req) {
    body.replaceChildren(crumb, h('h1', { id: 'h-fix', text: 'Fix a fault' }), h('p', null, 'Pick a fault on the ', h('a', { href: '#codes', text: 'Faults' }), ' page and choose Fix it.'));
    return;
  }
  const name = moduleName(req);
  const help = codeHelpFor(code);
  const plan = sess.get(planKey(), null);
  const e = currentEntry();
  const step = (title, ...kids) => h('li', null, h('div', null, h('h2', { text: title }), kids));

  // 1: plan
  let planPart;
  if (RES.ctrl) {
    const elapsed = h('span', { class: 'dim' });
    const t0 = Date.now();
    const upd = () => { elapsed.textContent = `${Math.round((Date.now() - t0) / 1000)} s`; };
    upd(); RES.tick = setInterval(upd, 1000);
    planPart = h('div', { class: 'ask-status', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, 'The mechanic is thinking, usually 15–40 s. ', elapsed),
      h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => RES.ctrl?.abort('cancel') }));
  } else {
    planPart = h('div', { class: 'row' }, h('button', { type: 'button', class: plan ? 'btn' : 'btn primary', text: plan ? 'Ask for a new plan' : 'Get the plan', onclick: getPlan }));
  }
  const planBlock = plan ? h('div', { class: 'res-plan' },
    h('p', { class: 'qa-who', text: `The mechanic (AI, from captured data)${plan.seconds != null ? `, answered in ${Math.round(plan.seconds)} s` : ''}` }),
    renderAnswer(plan.answer),
    h('p', { class: 'qa-note', text: 'Not a substitute for a workshop inspection.' })) : null;

  // 2: notes
  const notes = (S.resolutions || []).filter((n) => n.kind === 'note' && (n.code === code || (!n.code && n.module === req))).reverse();
  const noteBox = h('textarea', { id: 'res-note', rows: '3', placeholder: 'For example: cleaned the sensor plug and refitted it', oninput: () => { RES.note = noteBox.value; } });
  noteBox.value = RES.note;
  const saveNote = async () => {
    const note = noteBox.value.trim();
    if (!note) { RES.noteMsg = 'Write what you did first.'; renderResolve(); return; }
    try {
      const entry = await postJSON('/api/resolutions', { note, code, module: req });
      S.resolutions = [...(S.resolutions || []), entry];
      RES.note = ''; RES.noteMsg = 'Saved to History.';
    } catch (err) { RES.noteMsg = `Could not save: ${err.message}`; }
    renderResolve();
    $('#res-note')?.focus();
  };

  // 4: verify
  const planSaysDrive = plan && /\bdriv(e|ing)\b/i.test(plan.answer);
  let verifyMsg = null;
  if (RES.checked) {
    const missed = S.dtc?.unread?.[req];
    const stateOf = !S.dtc || (missed && !e) ? ['warn', `Could not check: ${missed || 'the codes were not read'}.`]
      : !e ? ['ok', `${code} is not stored any more.`]
      : e.cls === 'quiet' ? ['ok', `${code} is still listed, but only as "not tested yet". It is not active.`]
        : ['warn', `${code} is still stored: ${STATUS_BITS.filter(([bit]) => e.status & bit).map(([, l]) => l).join(', ')}.`];
    verifyMsg = h('div', { class: 'res-result', 'data-state': stateOf[0], role: 'status' }, h('strong', { text: stateOf[1] }),
      h('p', { class: 'small dim', text: `Checked ${new Date(RES.checked).toLocaleTimeString(undefined)}.${isLive() ? '' : ' In demo or replay mode this is the captured data, so it will not change.'}` }));
  }

  const isPowertrain = isEmissions(req);
  const viaObd = isPowertrain && (e?.obd || !Array.isArray(S.dtc?.uds?.[req])); // no code list of its own: only mode 04 can clear it
  const askQ = (q) => () => { ASK.code = code; openAsk(); ask(q); };
  fill(body,
    crumb,
    h('section', { class: 'fix-head', 'aria-labelledby': 'h-fix' },
      h('div', null,
        h('div', { class: 'code-meta' }, h('span', { class: 'dtc-code', text: code }), h('span', { text: faultType(code) })),
        e ? flagChips(e) : h('p', { class: 'small dim', text: 'Not stored in the latest read.' }),
        h('h1', { id: 'h-fix', text: codeTitle(code) }),
        h('p', { text: `From the ${shortName(name)} (${req}).${moduleJob(req) ? ` ${moduleJob(req)}` : ''}` })),
      help ? h('div', { class: 'start' }, h('span', { class: 'eyebrow', text: 'Likely fix' }), h('span', { text: help.best }),
        h('span', { class: 'small dim', text: `Source: ${help.source || 'not given'}.` })) : null),
    h('div', { class: 'split' },
      h('div', { class: 'main-col' },
        h('ol', { class: 'steps', role: 'list' },
          step('Get a plan',
            h('p', { text: 'The mechanic writes five steps: what the code means, what to check first, the fix, when it is safe to clear, and how to check it worked.' }),
            planPart, RES.error ? h('p', { role: 'alert', class: 'small', text: RES.error }) : null, planBlock),
          step('Write down what you did',
            h('label', { for: 'res-note', class: 'small', text: 'What you checked or fixed. Saved in History; the mechanic reads it next time.' }),
            noteBox,
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', text: 'Save note', onclick: saveNote }),
              RES.noteMsg ? h('span', { class: 'small', role: 'status', text: RES.noteMsg }) : null),
            notes.length ? h('ul', { class: 'res-notes', 'aria-label': 'Earlier notes' }, notes.map((n) => h('li', null, h('time', { text: resTime(n.time) }), n.note))) : null),
          viaObd ? step('Clear the emissions codes', emissionsClear(RES.clr, code, renderResolve)) : step("Clear this module's codes",
            clearControl(RES.clr, {
              scope: 'module', module: req, code, label: `Clear ${req} codes`, confirmLabel: `Clear ${req} codes`,
              explain: [
                h('p', { text: `Wipes the code memory of the ${shortName(name)} (${req}) only. Every other module keeps its codes. Do this after the fix.` }),
                isPowertrain ? h('p', null, h('strong', { text: `Because this is an emissions computer (${ECU_NAME[ecus().find((x) => x.req === req).rx].toLowerCase()}), its emissions self-tests (readiness monitors) reset too.` }), ' They complete again over the next few drives.') : null,
                h('p', { class: 'eli' }, h('b', { text: 'Module memory' }), ` = ${PLAIN['Module memory']}.`),
                h('p', { class: 'eli' }, h('b', { text: 'Clear' }), ` = ${PLAIN.Clear}.`),
                isPowertrain ? h('p', { class: 'eli' }, h('b', { text: 'Self-tests reset' }), ` = ${PLAIN['Self-tests reset']}.`) : null],
              warning: [h('p', null, h('strong', { text: `Clear every stored code in ${req}${isPowertrain ? ' and reset its emissions self-tests' : ''}?` })),
                h('p', { class: 'small', text: 'Best done after the fix in the plan. If the problem is still there, the code comes back.' })],
              after: renderResolve,
            })),
          step('Check it worked',
            h('p', { text: `Read the codes again and see whether ${code} is still stored.` }),
            planSaysDrive ? h('p', null, h('strong', { text: 'The plan mentions driving: ' }), 'drive it for about 20 minutes, then check.') : null,
            h('div', { class: 'row' }, h('button', {
              type: 'button', class: 'btn', text: 'Read codes again',
              onclick: async (ev) => { ev.currentTarget.disabled = true; ev.currentTarget.textContent = 'Reading codes'; await loadAll(); RES.checked = Date.now(); renderResolve(); },
            })),
            verifyMsg))),
      h('div', { class: 'side-col' },
        h('section', { class: 'card', 'aria-labelledby': 'h-fix-ask' },
          h('h2', { id: 'h-fix-ask', text: 'Ask about this code' }),
          h('div', { class: 'suggest row', role: 'group', 'aria-label': 'Suggested questions' },
            [`Is ${code} serious?`, 'What are my options?', 'Should I clear the codes?'].map((q) => h('button', { type: 'button', class: 'btn', text: q, onclick: askQ(q) }))),
          h('button', { type: 'button', class: 'btn primary', text: 'Ask a follow-up question', onclick: () => { ASK.code = code; openAsk(`About ${code}: `); } }),
          h('p', { class: 'small dim', text: 'Answers come from an AI mechanic reading the captured data. Not a substitute for a workshop.' })),
        help ? h('section', { class: 'card', 'aria-labelledby': 'h-fix-opts' },
          h('h2', { id: 'h-fix-opts', text: 'Other options' }),
          h('ul', { class: 'small' }, (help.other || []).map((t) => h('li', { text: t }))),
          h('p', { class: 'small dim', text: `What it means: ${help.means}` })) : null)));
}

// ---------------------------------------------------------------- workshop list
const FIELDS = [['name', 'Your name', 'text', 'name'], ['phone', 'Your phone', 'tel', 'tel'], ['plate', 'Number plate', 'text', 'off'], ['km', 'Odometer (km)', 'text', 'off'], ['to', "Workshop's email", 'email', 'off']];

/** Everything on offer: confirmed faults from the newest read, noticed symptoms, standard work. */
function workshopItems() {
  const faults = S.modules.flatMap((m) => codesFor(m).entries.filter((e) => e.cls === 'fault').map((e) => ({ ...e, mod: m.req })))
    .sort((a, b) => urgency(a) - urgency(b)).map((e) => {
      const x = codeHelpFor(e.code);
      return { id: e.code, on: !x?.diy, title: `${codeTitle(e.code)} (${e.code})`, why: x?.diy ? 'You can do this one yourself.' : null,
        ask: `${x?.ask || 'Please diagnose.'} Stored in ${shortName(moduleName(e.mod))}: ${e.test_failed ? 'failing when read' : 'confirmed, not failing when read'}.` };
    });
  return { issues: [...faults, ...SYMPTOMS.map((x) => ({ ...x, on: true }))], service: SERVICE };
}
const picked = (x) => WS.pick[x.id] ?? x.on;

/** One structure feeds the paper, the email and the copied text, so they can never disagree. */
function workshopDoc() {
  const f = Object.fromEntries(FIELDS.map(([k]) => [k, (WS.field[k] || '').trim()]));
  const v = S.info?.vehicle || {};
  const { issues, service } = workshopItems();
  const extra = (WS.field.extra || '').split('\n').map((t) => t.trim()).filter(Boolean);
  const missed = unread();
  return {
    to: f.to,
    car: [['Car', [v.year, v.model].filter(Boolean).join(' ')], ['Engine', v.engine], ['VIN or chassis no.', v.vin], ['Number plate', f.plate], ['Odometer', f.km && `${f.km.replace(/\s*km$/i, '')} km`],
      ['Owner', [f.name, f.phone].filter(Boolean).join(', ')]].filter(([, t]) => t),
    issues: [...issues.filter(picked).map((x) => [x.title, x.ask]), ...extra.map((t) => [t, ''])],
    service: service.filter(picked).map((x) => x.text),
    notes: ['Please quote before doing any work, and read the codes before clearing them.',
      S.dtc?.read_at ? `Codes were last read on ${fmtDate(S.dtc.read_at)}.${missed.length ? ` Not fully read: ${missed.map((u) => u.name).join(', ')}.` : ''}` : 'The fault codes could not be read for this list.'],
  };
}
const workshopText = (d) => [
  d.car.map(([k, t]) => `${k}: ${t}`).join('\n'),
  d.issues.length ? `PROBLEMS\n${d.issues.map(([t, ask], i) => `${i + 1}. ${t}${ask ? `\n   ${ask}` : ''}`).join('\n')}` : '',
  d.service.length ? `SERVICING\n${d.service.map((t) => `- ${t}`).join('\n')}` : '',
  d.notes.join('\n')].filter(Boolean).join('\n\n');

function sheet() {
  const d = workshopDoc();
  const box = () => h('span', { class: 'tick', 'aria-hidden': 'true' });
  return h('article', { class: 'sheet', id: 'sheet', 'aria-label': 'Preview of the list' },
    h('h2', { text: 'Work request' }),
    h('dl', null, d.car.map(([k, t]) => h('div', null, h('dt', { text: k }), h('dd', { text: t })))),
    d.issues.length ? [h('h3', { text: 'Problems' }), h('ol', null, d.issues.map(([t, ask]) => h('li', null, box(), h('div', null, h('strong', { text: t }), ask ? h('p', { text: ask }) : null))))] : null,
    d.service.length ? [h('h3', { text: 'Servicing' }), h('ul', null, d.service.map((t) => h('li', null, box(), h('div', { text: t }))))] : null,
    !d.issues.length && !d.service.length ? h('p', { text: 'Nothing ticked yet.' }) : null,
    d.notes.map((t) => h('p', { class: 'sheet-note', text: t })),
    h('p', { class: 'sheet-lines', text: 'Workshop notes' }));
}

function noticedBox() {
  if (!SYMPTOMS.length) return null;
  return h('section', { class: 'card', 'aria-labelledby': 'h-noticed' }, h('h2', { id: 'h-noticed', text: 'Things you noticed' }),
    SYMPTOMS.map((x) => h('div', null, h('h3', { text: x.title }), h('p', { class: 'small', text: x.why }))),
    h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '#workshop', text: 'Take these to a workshop' })));
}

function renderWorkshop(el) {
  const at = el.contains(document.activeElement) ? document.activeElement : null; // a background refresh redraws the page: keep the cursor
  const caret = at?.matches('textarea, [type=text], [type=tel]') ? at.selectionStart : null;
  const msg = h('p', { class: 'small', role: 'status' });
  const save = () => { store.set(carKey('workshop'), WS); $('#sheet').replaceWith(sheet()); msg.textContent = ''; };
  const pick = (x, title, note) => h('label', { class: 'pick' },
    h('input', { type: 'checkbox', id: `pick-${x.id}`, checked: picked(x), onchange: (ev) => { WS.pick[x.id] = ev.target.checked; save(); } }),
    h('span', null, title, note ? h('small', { text: note }) : null));
  const { issues, service } = workshopItems();
  const recall = S.info?.guide.recall || { title: 'Check for recalls', text: "Look up your VIN on the car maker's site or your government's vehicle recall site. Recall repairs are usually free." };
  const extra = h('textarea', { id: 'ws-extra', rows: '3', placeholder: 'For example: squeak from the front left when braking', oninput: () => { WS.field.extra = extra.value; save(); } });
  extra.value = WS.field.extra || '';
  const print = h('button', { type: 'button', class: 'btn primary', text: 'Print or save as PDF', onclick: () => window.print() });
  const email = h('button', { type: 'button', class: 'btn', text: 'Email it', onclick: () => {
    const d = workshopDoc();
    location.href = `mailto:${encodeURIComponent(d.to).replace('%40', '@')}?subject=${encodeURIComponent(`Work request: ${d.car[0]?.[1] || 'my car'}`)}&body=${encodeURIComponent(workshopText(d).replace(/\n/g, '\r\n'))}`;
    msg.textContent = 'Your email app should open with the list filled in. Check it, then send it yourself. If nothing opens, use Copy text.';
  } });
  const copy = h('button', { type: 'button', class: 'btn', text: 'Copy text', onclick: async () => {
    try { await navigator.clipboard.writeText(workshopText(workshopDoc())); msg.textContent = 'Copied. Paste it into an email or message.'; } catch { msg.textContent = 'Could not copy. Select the text in the preview instead.'; }
  } });
  fill(el,
    viewHead('h-workshop', 'Workshop list', 'Tick what you want done, then print it or email it.'),
    h('div', { class: 'split' },
      h('div', { class: 'main-col' },
        h('section', { class: 'card', 'aria-labelledby': 'h-ws-issues' }, h('h2', { id: 'h-ws-issues', text: 'Problems' }),
          !S.dtc ? h('p', { class: 'dim', text: 'Reading fault codes…' }) : null,
          issues.map((x) => pick(x, x.title, x.why)),
          h('label', { for: 'ws-extra', text: 'Anything else you have noticed? One per line.' }), extra),
        h('section', { class: 'card', 'aria-labelledby': 'h-ws-service' }, h('h2', { id: 'h-ws-service', text: 'Standard servicing' }),
          h('p', { class: 'small dim', text: "Untick anything you know was done recently. This app does not know the car's service history." }),
          service.map((x) => pick(x, x.text)))),
      h('div', { class: 'side-col' },
        h('section', { class: 'card', 'aria-labelledby': 'h-ws-send' }, h('h2', { id: 'h-ws-send', text: 'Your details' }),
          FIELDS.map(([k, label, type, auto]) => {
            const input = h('input', { type, id: `ws-${k}`, class: 'field', autocomplete: auto, inputmode: k === 'km' ? 'numeric' : null, value: WS.field[k] || '', oninput: () => { WS.field[k] = input.value; save(); } });
            return h('div', { class: 'ws-field' }, h('label', { for: `ws-${k}`, text: label }), input);
          }),
          h('div', { class: 'row' }, print, email, copy), msg,
          h('p', { class: 'small dim', text: 'Saved in this browser only. Nothing is sent until you send the email.' })),
        h('section', { class: 'card', 'aria-labelledby': 'h-ws-recall' }, h('h2', { id: 'h-ws-recall', text: recall.title }),
          h('p', { class: 'small', text: recall.text }),
          /^https:/.test(recall.url || '') ? h('p', { class: 'small' }, h('a', { href: recall.url, target: '_blank', rel: 'noreferrer', text: recall.link || recall.url })) : null))),
    sheet());
  if (at?.id) {
    const again = document.getElementById(at.id);
    again?.focus({ preventScroll: true });
    if (caret != null) again?.setSelectionRange(caret, caret);
  }
}

// ---------------------------------------------------------------- console
const CON = { log: [], hist: store.get('checkup.cmdhist', []), idx: -1 };
const PRESETS = [['ATRV', 'Battery voltage'], ['ATDP', 'Protocol in use'], ['0100', 'Supported readings'], ['03', 'Stored codes'], ['0902', 'VIN']];

function renderConsole(el) {
  const logEl = h('div', { class: 'term-log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Command history' });
  const input = h('input', { id: 'cmd', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'e.g. 010C', 'aria-describedby': 'cmd-help' });
  const sendBtn = h('button', { type: 'submit', class: 'btn primary', text: 'Send' });
  const paint = () => {
    logEl.replaceChildren(...(CON.log.length ? CON.log.flatMap((e) => [
      h('div', { class: 'in' }, e.cmd, h('time', { text: e.at })),
      h('div', { class: `out${/^refused/i.test(e.reply) ? ' refused' : ''}`, text: e.reply ?? 'Waiting for reply' })])
      : [h('p', { class: 'dim', text: 'Replies appear here. Try ATRV for the battery voltage.' })]));
    logEl.scrollTop = logEl.scrollHeight;
  };
  async function send(cmd) {
    cmd = cmd.trim();
    if (!cmd) return;
    const entry = { cmd, reply: null, at: new Date().toLocaleTimeString(undefined) };
    CON.log.push(entry);
    CON.hist = [cmd, ...CON.hist.filter((c) => c !== cmd)].slice(0, 30);
    store.set('checkup.cmdhist', CON.hist);
    CON.idx = -1;
    paint();
    sendBtn.disabled = true;
    try { entry.reply = String((await postJSON('/api/cmd', { cmd })).reply ?? '').replace(/\r\n?/g, '\n').trim() || '(empty reply)'; } catch (err) { entry.reply = `Error: ${err.message}`; }
    sendBtn.disabled = false;
    paint();
  }
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    CON.idx = Math.max(-1, Math.min(CON.hist.length - 1, CON.idx + (e.key === 'ArrowUp' ? 1 : -1)));
    input.value = CON.idx < 0 ? '' : CON.hist[CON.idx];
  });
  const form = h('form', { onsubmit: (e) => { e.preventDefault(); send(input.value); input.value = ''; } },
    h('label', { for: 'cmd', class: 'sr', text: 'Command' }), input, sendBtn);

  fill(el,
    viewHead('h-console', 'Console', 'Send a raw command to the ELM327 adapter and read the reply. For people who know the protocol; the rest of the app does this for you.'),
    h('div', { class: 'card rules', id: 'cmd-help' },
      h('div', null, h('b', { text: 'Allowed (read-only)' }), h('span', null, 'Harmless AT commands (ATI, ATRV, ATDP, ATSH, ATCRA and a few more) and read services ', h('code', { text: '01 02 03 06 07 09 0A 19 22 3E' }))),
      h('div', null, h('b', { text: 'Refused' }), h('span', null, 'Everything else, including anything that clears, writes or reconfigures')),
      h('p', { class: 'small dim', text: 'Up and down arrows recall earlier commands.' })),
    isLive() ? null : h('div', { class: 'callout' }, h('strong', { text: `${S.info?.mode === 'demo' ? 'Demo' : 'Replay'} mode: the adapter is not connected.` }), h('p', { text: 'Every command gets a placeholder reply from the backend.' })),
    h('div', { class: 'term' },
      h('div', { class: 'chips', role: 'group', 'aria-label': 'Common commands' }, PRESETS.map(([c, what]) => h('button', { type: 'button', 'aria-label': `${c}, ${what}`, onclick: () => send(c) }, h('b', { text: c }), h('span', { text: what })))),
      logEl, form));
  paint();
}

// ---------------------------------------------------------------- settings
function renderSettings(el) {
  const withPart = S.modules.filter((m) => m.part || m.hw).length;
  const udsRead = Object.keys(S.dtc?.uds || {}).length;
  const item = (title, href, text) => h('div', null, h('dt', null, h('a', { href, text: title })), h('dd', { text }));
  fill(el,
    viewHead('h-settings', 'Car settings', null),
    h('div', { class: 'pair' },
      h('section', { class: 'card', 'aria-labelledby': 'h-set-off' },
        h('h2', { id: 'h-set-off', text: 'Changing car settings is off' }),
        h('span', { class: 'pill plain', style: 'justify-self:start', text: 'Read-only. Nothing here can change the car.' }),
        h('p', { text: 'Comfort settings such as auto-lock, headlamp-off delay and wiper behaviour live in the body modules. Changing them needs UDS write services (WriteDataByIdentifier, usually behind SecurityAccess), and this app refuses those by design.' })),
      h('section', { class: 'card', 'aria-labelledby': 'h-set-read' },
        h('h2', { id: 'h-set-read', text: 'What you can read today' }),
        h('dl', { class: 'readable' },
          item('Live data', '#live', `${ecus().map((e) => `${(S.pids[e.rx] || []).length} from ${e.name.toLowerCase()}`).join(', ')}. Some are shown as raw bytes.`),
          item('Faults', '#codes', `Emissions codes from ${ecus().map((e) => e.name.toLowerCase()).join(' and ')}. Full code memory from ${plural(udsRead, 'module')}, with status labels explained.`),
          item('Modules', '#modules', `${plural(S.modules.length, 'module')} found in the car. Part numbers for ${withPart} of them, plus serials where reported.`),
          item('Health', '#overview', 'VIN, model and software versions. Battery voltage and self-tests.')))));
}

// ---------------------------------------------------------------- more (phone menu)
function renderMore(el) {
  const v = parseVolt(S.info?.voltage);
  const [word, rest] = MODE_TEXT[S.info?.mode] || MODE_TEXT.error;
  const chev = () => s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: 'M9 6l6 6-6 6' }));
  const icon = (d) => s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, d.map((x) => s(x[0], x[1])));
  const sw = h('button', { type: 'button', class: 'list-row switch', role: 'switch', 'aria-checked': String(ELI.on), 'data-eli-toggle': '', onclick: () => setEli(!ELI.on) },
    h('span', { 'aria-hidden': 'true' }), h('span', null, h('span', { text: 'Explain simply' }), h('small', { text: "Adds plain-word definitions and keeps the mechanic's answers jargon-free." })),
    h('span', { class: 'switch-track', 'aria-hidden': 'true' }, h('span', { class: 'switch-knob' })));
  const refresh = h('button', { type: 'button', class: 'btn', 'data-refresh': '', onclick: loadAll }, h('span', { text: 'Refresh data' }));
  fill(el,
    viewHead('h-more', 'More', null),
    h('section', { class: 'card list-card', 'aria-label': 'Reading' }, h('span', { class: 'eyebrow', text: 'Reading' }), sw),
    h('section', { class: 'card', 'aria-labelledby': 'h-conn' },
      h('span', { class: 'eyebrow', id: 'h-conn', text: 'Connection' }),
      h('dl', { class: 'kv' },
        h('dt', { text: 'Status' }), h('dd', { text: `${word} ${rest}` }),
        h('dt', { text: 'Adapter' }), h('dd', { 'data-adapter': '', text: S.info?.adapter?.name ? `${S.info.adapter.name} over Bluetooth LE` : 'Unknown' }),
        h('dt', { text: 'Battery' }), h('dd', { text: v == null ? 'No reading' : `${fmtNum(v, 1)} V at the OBD port` }),
        h('dt', { text: 'Data' }), h('dd', { text: S.info ? dataTime() : 'Loading' })),
      refresh),
    h('nav', { class: 'card list-card', 'aria-label': 'Tools' }, h('span', { class: 'eyebrow', text: 'Tools' }),
      h('a', { class: 'list-row', href: '#workshop' }, icon([['path', { d: 'M6 3h9l4 4v14H6z' }], ['path', { d: 'M9.5 11h6M9.5 14.5h6M9.5 18h4' }]]),
        h('span', null, h('span', { text: 'Workshop list' }), h('small', { text: 'Print or email your issues and servicing' })), chev()),
      h('a', { class: 'list-row', href: '#console' }, icon([['rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 2 }], ['path', { d: 'M6.5 9.5l3 2.5-3 2.5M12 15h5' }]]),
        h('span', null, h('span', { text: 'Console' }), h('small', { text: 'Send read-only commands to the adapter' })), chev()),
      h('a', { class: 'list-row', href: '#settings' }, icon([['rect', { x: 5, y: 10.5, width: 14, height: 10, rx: 2 }], ['path', { d: 'M8 10.5V7.5a4 4 0 0 1 8 0v3' }]]),
        h('span', null, h('span', { text: 'Car settings' }), h('small', { text: "Read-only. What you can and can't change" })), chev())),
    h('p', { class: 'small dim', text: [S.info?.vehicle?.model, S.info?.vehicle?.vin, S.info?.vehicle?.year].filter(Boolean).join(' · ') }));
}

// ---------------------------------------------------------------- explain-simply switch
function setEli(on) {
  ELI.on = on;
  store.set('checkup.eli5', on);
  document.body.classList.toggle('eli5', on); // plain-language lines are always rendered; CSS hides them when off
  document.querySelectorAll('[data-eli-toggle]').forEach((b) => b.setAttribute('aria-checked', String(on)));
  $('#ask-mode').textContent = on ? 'Explain simply is on: answers assume no car knowledge.' : 'Explain simply is off: answers may use workshop terms.';
}

// ---------------------------------------------------------------- ask the mechanic
const sess = {
  get(k, d) { try { const v = sessionStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* fine */ } },
};
const ASK = { history: [], busy: null, code: null, opener: null, tick: null };
const ASK_TIMEOUT_MS = 250000; // the server gives the model 240 s

const firstFaultCode = () => {
  for (const m of S.modules) { const e = codesFor(m).entries.find((x) => x.cls === 'fault'); if (e) return e.code; }
  return null;
};

function suggestions() {
  const mod = S.modules.find((m) => m.req === selectedReq);
  const code = ASK.code || firstFaultCode();
  return {
    overview: ['Is my car ok to drive?', 'What should I do first?', 'Give me a full check-up.', 'Is my battery healthy?'],
    codes: [code && `Is ${code} serious?`, 'What are my options?', 'Which of these codes actually matter?', 'Should I clear the codes?'],
    live: ['Is this number normal?', 'What should these read once the engine is warm?', pidRow(engine(), '7A') && 'Is my soot filter (DPF) ok?'],
    modules: [mod && `What does the ${mod.name.split(/[:(]/)[0].trim()} do?`, 'Which modules have problems?', 'Why are some modules unknown?'],
    console: ['What does ATRV tell me?', 'Which commands are safe to send?'],
    fix: [RES.code && `Is ${RES.code} serious?`, 'What are my options?', 'Should I clear the codes?'],
    more: ['Is my car ok to drive?', 'What should I do first?'],
    settings: ['Which car settings could be changed later?', 'Is it safe to change settings with a scanner?'],
  }[current]?.filter(Boolean) || [];
}

function askContext() {
  const c = { view: current, mode: S.info?.mode };
  if (current === 'modules' && selectedReq) c.module = selectedReq;
  if (current === 'codes') c.code = ASK.code || firstFaultCode();
  if (current === 'fix') { c.code = RES.code; c.module = RES.module; }
  if (current === 'live') {
    c.ecu = L.ecu;
    c.values = Object.fromEntries(Object.values(L.last).map((r) => [`${r.name} (${r.pid})`,
      typeof r.value === 'number' || Array.isArray(r.value) ? `${[].concat(r.value).join(' / ')} ${r.unit}`.trim() : `raw ${r.raw}`]));
  }
  return c;
}

/** Plain text with '-' bullets and **bold** only. Built from text nodes, so nothing in the answer is parsed as HTML. */
function renderAnswer(text) {
  const inline = (t) => t.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? h('strong', { text: part }) : part));
  const out = [];
  let list = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const bullet = /^-\s+(.*)$/.exec(line);
    if (bullet) {
      if (!list) { list = h('ul'); out.push(list); }
      list.append(h('li', null, inline(bullet[1])));
    } else {
      list = null;
      if (line) out.push(h('p', null, inline(line)));
    }
  }
  return out;
}

function paintAsk() {
  const log = $('#ask-log');
  log.replaceChildren(...(ASK.history.length ? ASK.history.map((e, i) => h('article', { class: 'qa' },
    h('p', { class: 'qa-q' }, h('span', { class: 'qa-who', text: 'You asked' }), e.q),
    e.a != null ? h('div', { class: 'qa-a' },
      h('p', { class: 'qa-who', text: `The mechanic (AI, from captured data)${e.seconds != null ? `, answered in ${Math.round(e.seconds)} s` : ''}` }),
      renderAnswer(e.a),
      h('p', { class: 'qa-note', text: 'Not a substitute for a workshop inspection.' }))
      : e.error ? h('div', { class: 'qa-err', role: 'alert' }, h('p', { text: e.error }),
        h('button', { type: 'button', class: 'btn', disabled: !!ASK.busy, text: 'Ask again', onclick: () => { ASK.history.splice(i, 1); ask(e.q); } }))
        : null))
    : [h('p', { class: 'dim small', text: 'Ask anything about the car. The mechanic reads the data captured from it and answers in a few paragraphs.' })]));
  log.scrollTop = log.scrollHeight;
  $('#ask-suggest').replaceChildren(...suggestions().map((q) => h('button', { type: 'button', class: 'btn', text: q, disabled: !!ASK.busy, onclick: () => ask(q) })));
  $('#ask-submit').disabled = !!ASK.busy;
}

function setThinking(on) {
  const st = $('#ask-status');
  st.hidden = !on;
  clearInterval(ASK.tick);
  if (on) {
    const t0 = Date.now();
    const upd = () => { $('#ask-elapsed').textContent = `${Math.round((Date.now() - t0) / 1000)} s`; };
    upd();
    ASK.tick = setInterval(upd, 1000);
  }
}

/** POST /api/ask; throws an Error whose message is ready to show the owner. */
async function requestAsk(body, signal) {
  let r;
  try {
    r = await fetch('/api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify(body) });
  } catch (err) {
    if (signal?.aborted) throw new Error(signal.reason === 'timeout' ? 'No answer after 4 minutes, so the app stopped waiting. Try again later.' : 'Cancelled. The question was not answered.');
    throw new Error('Could not reach the backend. Check that server.py is running, then try again.');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error ? `The mechanic could not answer: ${j.error}` : `The server answered HTTP ${r.status}.`);
  return { answer: String(j.answer || '').trim() || '(The mechanic returned an empty answer.)', seconds: j.seconds };
}

async function ask(question) {
  question = String(question || '').trim();
  if (!question || ASK.busy) return;
  const entry = { q: question, a: null, error: null, seconds: null };
  ASK.history.push(entry);
  const ctrl = new AbortController();
  ASK.busy = ctrl;
  const timer = setTimeout(() => ctrl.abort('timeout'), ASK_TIMEOUT_MS);
  setThinking(true);
  paintAsk();
  try {
    const res = await requestAsk({ question, eli5: ELI.on, context: askContext() }, ctrl.signal);
    entry.a = res.answer;
    entry.seconds = res.seconds;
  } catch (err) {
    entry.error = err.message;
  }
  clearTimeout(timer);
  ASK.busy = null;
  setThinking(false);
  sess.set(carKey('ask'), ASK.history.filter((e) => e.a != null));
  paintAsk();
}

function openAsk(prefill) {
  const panel = $('#ask');
  if (panel.hidden) ASK.opener = document.activeElement;
  panel.hidden = false;
  document.body.classList.add('ask-open');
  paintAsk();
  const q = $('#ask-q');
  if (prefill) q.value = prefill;
  q.focus();
}
function closeAsk() {
  $('#ask').hidden = true;
  document.body.classList.remove('ask-open');
  ASK.opener?.focus?.();
}

// ---------------------------------------------------------------- boot
document.querySelectorAll('[data-eli-toggle]').forEach((b) => b.addEventListener('click', () => setEli(!ELI.on)));
setEli(ELI.on);
document.querySelectorAll('[data-ask]').forEach((b) => b.addEventListener('click', () => openAsk()));
$('#ask-close').addEventListener('click', closeAsk);
$('#ask-cancel').addEventListener('click', () => ASK.busy?.abort('cancel'));
$('#ask').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAsk(); });
$('#ask-form').addEventListener('submit', (e) => { e.preventDefault(); const q = $('#ask-q'); if (!ASK.busy && q.value.trim()) { ask(q.value); q.value = ''; } });
$('#ask-q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#ask-form').requestSubmit(); });
window.addEventListener('hashchange', () => route(true));
$('#refresh').addEventListener('click', loadAll);
loadAll();
