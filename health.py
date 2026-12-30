"""Plain-facts health report for the mechanic agent.

  python health.py --car my-car          # from its newest saved readings (car can be off)
  python health.py --car my-car --json   # same, machine-readable

Prints only what the data says. Interpretation is the agent's job.
"""
import argparse
import json

import garage
import pids as P

STATUS_BITS = {0x01: "failing now", 0x02: "failed this drive", 0x04: "pending", 0x08: "confirmed",
               0x10: "not tested since cleared", 0x20: "failed since cleared", 0x40: "not tested this drive",
               0x80: "warning lamp requested"}
KEY_PIDS = [0x05, 0x5C, 0x0F, 0x46, 0x42, 0x2F, 0x31, 0x33, 0x0B, 0x06, 0x07, 0x08, 0x09, 0x23, 0x78, 0x7A, 0x1C, 0x51]


def monitors(raw):
    """PID 01 -> MIL on?, DTC count, self-tests not finished yet."""
    b = bytes.fromhex(raw)
    a, m = b[0], b[1]
    out = {"mil_on": bool(a & 0x80), "dtc_count": a & 0x7F, "compression_ignition": bool(m & 0x08), "incomplete": []}
    out["incomplete"] = [n for i, n in enumerate(("Misfire", "Fuel system", "Components")) if m & (1 << i) and m & (16 << i)]
    names = ["Catalyst/NMHC", "NOx aftertreatment", "-", "Boost pressure", "-", "Exhaust gas sensor", "PM filter", "EGR/VVT"] \
        if m & 0x08 else ["Catalyst", "Heated catalyst", "Evap", "Secondary air", "Particulate filter", "O2 sensor", "O2 heater", "EGR/VVT"]
    for i, n in enumerate(names):
        if b[2] & (1 << i) and b[3] & (1 << i):
            out["incomplete"].append(n)
    return out


def report():
    d = garage.DATA
    mods = {m["req"]: m for m in garage.INFO["modules"]}
    r = {"captured": d["captured"], "vehicle": garage.INFO.get("vehicle", {}), "battery": d.get("voltage_end") or d.get("voltage_start"),
         "engine": {}, "monitors": None, "obd_codes": {}, "module_codes": [], "quiet_entries": 0, "modules": [],
         "resolutions": garage.resolutions()[-10:]}
    dtc = garage.codes_from(d)
    r["codes_read"], r["unread"] = dtc["read_at"], {mods.get(k, {}).get("name") or garage.ecu_name(k): v for k, v in dtc["unread"].items()}
    pcm = d["obd"].get(garage.INFO["ecus"][0]["rx"], {}).get("mode01", {})
    if pcm.get("01"):
        r["monitors"] = monitors(pcm["01"])
    for pid in KEY_PIDS:
        h = pcm.get(f"{pid:02X}")
        if h:
            x = P.decode(pid, bytes.fromhex(h))
            r["engine"][x["name"]] = f"{x['value']} {x['unit']}".strip()
    r["obd_codes"] = dtc["obd"]
    for req in d["uds"]:
        name = mods.get(req, {}).get("name", req)
        codes = dtc["uds"][req]
        r["modules"].append({"id": req, "name": name, "confidence": mods.get(req, {}).get("confidence"),
                             "part": mods.get(req, {}).get("part"), "codes_readable": codes is not None,
                             "code_count": len(codes or [])})
        for c in codes or []:
            if (c["status"] & 0xAF) == 0:  # only "not tested" bits set, or nothing
                r["quiet_entries"] += 1
                continue
            flags = [v for k, v in STATUS_BITS.items() if c["status"] & k]
            r["module_codes"].append({"module": name, "id": req, "code": c["code"], "flags": flags})
    return r


def text(r):
    v = r["vehicle"]
    lines = [f"Captured {r['captured']}  |  {v.get('model') or 'model not filled in'} {v.get('year') or ''}, {v.get('engine') or 'engine not filled in'}",
             f"Battery at OBD port: {r['battery']}", ""]
    mon = r["monitors"]
    if mon:
        lines.append(f"Check-engine lamp: {'ON' if mon['mil_on'] else 'off'}; emissions codes reported by the engine computer: {mon['dtc_count']}; "
                     f"monitors incomplete: {', '.join(mon['incomplete']) or 'none'}")
    lines.append("Engine snapshot: " + "; ".join(f"{k} {v}" for k, v in r["engine"].items()))
    lines.append("")
    lines.append("OBD emissions codes (03 stored / 07 pending / 0A permanent):")
    for ecu, c in r["obd_codes"].items():
        lines.append(f"  {garage.ecu_name(ecu)} ({ecu}): " + ", ".join(f"{k}={'no answer' if v is None else (v or 'none')}" for k, v in c.items()))
    lines.append("")
    lines.append(f"Module codes that mean something ({len(r['module_codes'])}); {r['quiet_entries']} further entries are only 'not tested this drive'. Read {r['codes_read']}:")
    for c in r["module_codes"]:
        lines.append(f"  {c['code']}  in {c['module']} ({c['id']}): {', '.join(c['flags'])}")
    if r["unread"]:
        lines.append("NOT FULLY READ, so codes may be missing (this is not a clean result):")
        lines += [f"  {name}: {why}" for name, why in r["unread"].items()]
    lines.append("")
    if r["resolutions"]:
        lines.append("What the owner has done (newest last):")
        for e in r["resolutions"]:
            what = e.get("note") if e["kind"] == "note" else f"cleared {e.get('scope')} {e.get('module') or ''}: {e.get('reply')}; before {e.get('before')} after {e.get('after')}"
            lines.append(f"  {e['time']}  {what}")
        lines.append("")
    lines.append("Modules on the bus:")
    for m in r["modules"]:
        codes = f"{m['code_count']} code entries" if m["codes_readable"] else "cannot read codes"
        lines.append(f"  {m['id']}  {m['name']}  [{m['confidence']}]  {m['part'] or ''}  {codes}")
    return "\n".join(lines)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--car", help="folder name in cars/ (not needed if you have only one)")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    garage.load(a.car)
    r = report()
    print(json.dumps(r, indent=1) if a.json else text(r))
