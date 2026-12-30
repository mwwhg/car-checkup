"""Bluetooth LE client for ELM327-type OBD2 adapters, and the command that sets up a new car.

Usage (ignition on, engine off, phone OBD apps closed):
  python elm.py scan                          # find the adapter
  python elm.py setup my-car                  # connect, read the car, write cars/my-car/
  python elm.py setup my-car --modules        # also look for body, brake, airbag... computers (slower)
  python elm.py setup my-car --adapter ADDR   # when more than one adapter is found, or its name is unusual
  python elm.py cmd ADDR ATI ATRV             # send raw commands (no safety filter: know what you send)

Setup can be run again at any time: it refreshes the readings and keeps what you wrote in car.json.
Every exchange with the adapter is appended to log.txt. That file can contain your VIN; git ignores it.
"""
import argparse
import asyncio
import contextlib
import os
import re
import sys
from datetime import datetime

import garage

LOG = os.path.join(garage.HERE, "log.txt")
# Serial-style services seen on Bluetooth LE adapters. Also used by lamps, scales and so on, so never proof by itself.
SERIAL_SERVICES = ("0000ffe0", "0000fff0", "000018f0", "e7810a71", "6e400001")
ADAPTER_NAME = re.compile(r"obd|\b(elm|icar)(?![a-z])|v-?link|veepeak|vgate|le-?link|carista|konnwei|viecar|unicarscan", re.I)
# ELM327 protocol digit -> CAN with 11-bit or 29-bit addresses. Anything else is an older, pre-CAN car.
CAN_11, CAN_29 = ("6", "8"), ("7", "9")


def log(line):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S} {line}\n")


# ---------------------------------------------------------------- finding the adapter
def bleak():
    try:
        import bleak
    except ImportError:
        raise SystemExit("Talking to a car needs the 'bleak' package:  python -m pip install -r requirements.txt")
    return bleak


async def candidates():
    """Nearby devices as (likely adapters, possible adapters), each a list of (address, name, signal)."""
    found = await bleak().BleakScanner.discover(timeout=8.0, return_adv=True)
    likely, possible = [], []
    for d, adv in found.values():
        name = adv.local_name or d.name or ""
        row = (d.address, name, adv.rssi)
        if ADAPTER_NAME.search(name):
            likely.append(row)
        elif any(u.lower().startswith(SERIAL_SERVICES) for u in adv.service_uuids):
            possible.append(row)
    return likely, possible


def show(rows):
    return "\n".join(f"  {a}  signal {rssi}  {name or '(no name)'}" for a, name, rssi in rows)


async def scan():
    print("Scanning for 8 seconds...")
    likely, possible = await candidates()
    if likely:
        print("Looks like an OBD adapter:\n" + show(likely))
    if possible:
        print("Could be an adapter, but might be a lamp or a scale:\n" + show(possible))
    if not likely and not possible:
        print(NOT_FOUND)


NOT_FOUND = ("No adapter found. Check that it is plugged in, the ignition is on, and no phone app is connected to it.\n"
             "It must be a Bluetooth LE (BLE, Bluetooth 4.0) adapter. Classic Bluetooth, Wi-Fi and USB ones do not work here.")


async def find_adapter():
    """The one device whose name says it is an adapter. Never guesses: a wrong guess writes to a stranger's gadget."""
    print("Looking for the adapter (8 seconds)...")
    likely, possible = await candidates()
    if len(likely) == 1:
        return likely[0][0], likely[0][1]
    if likely or possible:
        raise SystemExit("Pick the adapter and run setup again with --adapter ADDRESS:\n" + show(likely + possible))
    raise SystemExit(NOT_FOUND)


def pick_chars(services):
    """(notify, write) characteristics of the adapter's serial service; known services first."""
    known = lambda s: next((i for i, u in enumerate(SERIAL_SERVICES) if s.uuid.lower().startswith(u)), 99)
    for s in sorted(services, key=known):
        listen = [c for c in s.characteristics if {"notify", "indicate"} & set(c.properties)]
        write = [c for c in s.characteristics if {"write", "write-without-response"} & set(c.properties)]
        if listen and write:
            return listen[0], listen[0] if listen[0] in write else write[0]
    raise ConnectionError("this device has no serial service, so it is probably not an OBD adapter")


# ---------------------------------------------------------------- the adapter
class Elm:
    def __init__(self, addr):
        self.addr = addr
        self.client = None
        self.buf = bytearray()
        self.got_prompt = asyncio.Event()
        self.notify = self.write = None

    def _on_notify(self, _h, data):
        self.buf += data
        if b">" in data:
            self.got_prompt.set()

    async def __aenter__(self):
        self.client = bleak().BleakClient(self.addr, timeout=20)
        await self.client.connect()
        self.notify, self.write = pick_chars(self.client.services)
        log(f"connect notify={self.notify.uuid} write={self.write.uuid}")
        await self.client.start_notify(self.notify, self._on_notify)
        return self

    async def __aexit__(self, *_):
        try:
            await self.client.stop_notify(self.notify)
        finally:
            await self.client.disconnect()

    async def cmd(self, text, timeout=12.0):
        self.buf.clear()
        self.got_prompt.clear()
        data = (text + "\r").encode()
        ack = "write-without-response" not in self.write.properties
        for i in range(0, len(data), 20):  # chunk to 20 bytes for old BLE MTUs
            await self.client.write_gatt_char(self.write, data[i:i + 20], response=ack)
        try:
            await asyncio.wait_for(self.got_prompt.wait(), timeout)
        except asyncio.TimeoutError:
            # Interrupt the adapter and wait for its prompt, or its late reply is taken as
            # the answer to the next command. A space, not CR: a bare CR repeats the last command.
            await self.client.write_gatt_char(self.write, b" ", response=ack)
            try:
                await asyncio.wait_for(self.got_prompt.wait(), 2.0)
            except asyncio.TimeoutError:
                # Send nothing more to a busy adapter: it may drop the first characters, and "0104" (engine load)
                # without them is 04, clear codes. Hanging up makes the next use start from a clean connection.
                with contextlib.suppress(Exception):
                    await self.client.disconnect()
                raise ConnectionError(f"the adapter stopped answering (after {text}). Unplug it, plug it back in and try again") from None
        out = self.buf.decode(errors="replace").replace("\r", "\n").replace(">", "").strip()
        if out.startswith(text):  # echo on
            out = out[len(text):].strip()
        log(f"> {text}\n{out}")
        return out

    async def start(self, protocol):
        """Put the adapter in a known state. Another app may have left spaces, headers or formatting off."""
        for c in ("ATD", "ATE0", "ATH1", "ATS1", "ATCAF1", f"ATSP{protocol}", "ATAT1", "ATST32"):
            if "OK" not in await self.cmd(c) and c == "ATCAF1":  # without it "0104" goes out raw, as a clear request
                raise ConnectionError("the adapter refused ATCAF1, so it is not safe to use")

    async def select(self, req, rx):
        """Talk to one computer only. Raises if the adapter did not take the address."""
        for c in select_cmds(req, rx):
            if "OK" in await self.cmd(c):
                continue
            # For the standard emissions addresses the adapter's built-in flow control already fits.
            if c.startswith("ATFC") and (len(rx) == 8 or "7E8" <= rx <= "7EF"):
                continue
            raise ConnectionError(f"adapter did not accept {c}; nothing was sent to the car")

    async def request(self, text, rx, timeout=6.0):
        """Send one request; return (reply bytes or None, raw text).

        A module may answer 7F xx 78 ("got it, still working") and send the real reply
        later. Keep listening with 3E 80 (tester present, no reply wanted); never resend."""
        out = await self.cmd(text, timeout)
        r = isotp(out).get(rx)
        for _ in range(5):
            if not is_busy(r):
                break
            out = await self.cmd("3E80", timeout)
            r = isotp(out).get(rx) or r
        return r, out

    async def read_codes(self, rx):
        """UDS code list of the selected module: (hex reply or None, why it is unread or None).

        Mask AF leaves out codes that are only "not tested yet": a full FF list can overflow
        a cheap adapter (BUFFER FULL) and hide real faults."""
        for mask in ("AF", "FF"):
            r, out = await self.request("1902" + mask, rx)
            if r is None and "BUFFER" not in out:
                r, out = await self.request("1902" + mask, rx)  # a read is safe to repeat once
            if r and (r[:2] == b"\x59\x02" or r == b"\x7f\x19\x11"):  # 11: module has no code list
                return r.hex(), None
            if r is None or is_busy(r):
                break  # FF is only worth trying when the module rejected AF itself
        if is_busy(r):
            return None, "still busy, did not finish answering"
        if r and r[:2] == b"\x7f\x19" and r[2:3] in (b"\x12", b"\x7e", b"\x7f"):
            return r.hex(), None  # will not give its list this way, ever: "cannot read", not "try again"
        if r:
            return None, f"refused (NRC {r[2:3].hex()})" if r[:1] == b"\x7f" else f"unexpected reply {r.hex()}"
        return None, "reply was cut short" if "BUFFER" in out else "no reply"


def select_cmds(req, rx):
    """11-bit example: 7E0 -> 7E8. 29-bit example: 18DA10F1 -> 18DAF110."""
    head = ["ATCP18", f"ATSH{req[2:]}"] if len(req) == 8 else [f"ATSH{req}"]
    return head + [f"ATCRA{rx}", f"ATFCSH{req}", "ATFCSD300000", "ATFCSM1"]


def request_id(rx):
    """Request address for a standard emissions reply address."""
    return f"18DA{rx[6:]}F1" if len(rx) == 8 else f"{int(rx, 16) - 8:03X}"


def isotp(out):
    """Reassemble ELM lines (headers and spaces on) into {reply address: bytes}.

    Trims CAN padding to the declared length, and drops incomplete messages: a
    half-received code list must read as "unread", never as a shorter list."""
    msgs, size = {}, {}
    for line in out.splitlines():
        p = line.replace("SEARCHING...", "").split()
        if len(p) >= 5 and p[0].upper() == "18" and p[1].upper() == "DA":  # 29-bit: 18 DA F1 10
            p = ["".join(p[:4]).upper()] + p[4:]
        if len(p) < 2 or len(p[0]) not in (3, 8):
            continue
        try:
            rx, b = p[0], bytes(int(x, 16) for x in p[1:])
        except ValueError:  # adapter noise ("CAN ERROR", "<DATA ERROR") mixed into the reply
            continue
        kind, low = b[0] >> 4, b[0] & 0xF
        if kind == 0:
            msgs[rx], size[rx] = b[1:], low
        elif kind == 1 and len(b) > 1:
            msgs[rx], size[rx] = b[2:], low << 8 | b[1]
        elif kind == 2 and rx in msgs:
            msgs[rx] += b[1:]
    return {rx: m[:size[rx]] for rx, m in msgs.items() if len(m) >= size[rx] > 0}


def is_busy(r):
    return bool(r) and r[:1] == b"\x7f" and r[2:3] == b"\x78"


# ---------------------------------------------------------------- setting up a car
def supported(mask, base):
    """Expand a 4-byte supported-PID bitmask into PID numbers."""
    bits = int.from_bytes(mask[:4], "big")
    return [base + 1 + i for i in range(32) if bits & (1 << (31 - i))]


def text_of(r):
    """Printable part of an identifier reply, or None."""
    t = "".join(chr(c) for c in r or b"" if 32 <= c < 127).strip()
    return t if len(t) > 2 else None


async def find_protocol(e):
    """Let the adapter work out how the car talks. Returns (protocol digit, replies to 01 00)."""
    await e.start("0")
    first = await e.cmd("0100", timeout=25)
    again = await e.cmd("0100", timeout=12)  # without the SEARCHING... text, and with every computer awake
    replies = {rx: r for rx, r in {**isotp(first), **isotp(again)}.items() if r[:2] == b"\x41\x00"}
    proto = (await e.cmd("ATDPN")).strip().upper().removeprefix("A")
    if proto and proto not in CAN_11 + CAN_29 and proto not in ("0", "?"):
        raise SystemExit("This car uses an older, pre-CAN diagnostic protocol (common before about 2008). It is not supported yet.")
    if proto not in CAN_11 + CAN_29:
        proto = "0"  # adapter would not say; let it search again each time
    if not replies:
        raise SystemExit("The adapter works, but the car did not answer. Turn the ignition fully on (dash lights lit) and run setup again.\n"
                         "Electric cars often do not support these standard readings at all.")
    return proto, replies


def computer_name(rx, label):
    label = (label or "").upper()
    if label.startswith(("ECM", "PCM", "DCM")) or rx in ("7E8", "18DAF110"):
        return "Engine"
    if label.startswith(("TCM", "TCU")) or rx in ("7E9", "18DAF118"):
        return "Transmission"
    return f"Computer {rx[-3:]}"


async def read_computer(e, rx):
    """Every standard reading one computer supports: (entry for dataset.json, vin, software, its own name)."""
    m = {"mode01": {}, "silent": []}
    todo = []
    for base in range(0x00, 0xE0, 0x20):
        r, _ = await e.request(f"01{base:02X}", rx)
        if not r or r[:2] != bytes([0x41, base]) or len(r) < 6:
            break
        m["mode01"][f"{base:02X}"] = r[2:].hex()
        found = supported(r[2:], base)
        todo += [p for p in found if p % 0x20]
        if base + 0x20 not in found:
            break
    for p in todo:
        r, _ = await e.request(f"01{p:02X}", rx)
        m["mode01"][f"{p:02X}"] = r[2:].hex() if r and r[:2] == bytes([0x41, p]) else None
    for mode in ("03", "07", "0A"):
        r, _ = await e.request(mode, rx)
        if not r:
            r, _ = await e.request(mode, rx)
        m["mode" + mode] = r.hex() if r else None
        if not r:
            m["silent"].append(mode)
    info = {}
    for item in ("02", "04", "0A"):  # VIN, software, the computer's own name
        r, _ = await e.request("09" + item, rx)
        info[item] = text_of(r[3:]) if r and r[0] == 0x49 else None
    return m, info["02"], info["04"], info["0A"]


async def find_modules(e, skip):
    """Ask every 11-bit address 700-7F7 "are you there?" (3E 00: no effect on the car). Returns {request: reply address}."""
    print("Looking for other computers (about two minutes)...")
    for c in ("ATAT0", "ATST14", "ATCM700", "ATCF700"):
        await e.cmd(c)
    found = {}
    for n in range(0x700, 0x7F8):
        req = f"{n:03X}"
        if req in garage.BROADCAST or 0x7E0 <= n <= 0x7EF or req in found.values():  # emissions computers are already known
            continue
        await e.cmd(f"ATSH{req}")
        replies = isotp(await e.cmd("3E00", timeout=1.0))
        rx = next((k for k, r in replies.items() if r[:2] == b"\x7e\x00" or r[:2] == b"\x7f\x3e"), None)
        # Two answers mean a broadcast address of this car maker, not a computer: a clear sent there would reach them all.
        if rx and len(replies) == 1 and rx not in skip and rx not in found.values():
            found[req] = rx
            print(f"  found one at {req}")
    for c in ("ATAT1", "ATST32", "ATCM000", "ATCF000"):
        await e.cmd(c)
    return found


async def identify(e, rx):
    """Part numbers a module gives away through standard identifiers."""
    got = {}
    for key, dids in (("part", ("F188", "F187")), ("hw", ("F191",)), ("serial", ("F18C",)), ("label", ("F197",))):
        for did in dids:
            r, _ = await e.request("22" + did, rx, timeout=3.0)
            got[key] = got.get(key) or (text_of(r[3:]) if r and r[0] == 0x62 else None)
    return got


async def setup(name, address=None, modules=False):
    folder = os.path.join(garage.CARS, garage.valid_name(name))
    if name == garage.EXAMPLE:
        raise SystemExit("That name belongs to the bundled example. Pick another one.")
    old = {}
    if os.path.exists(os.path.join(folder, "car.json")):
        garage.load(name)
        old = garage.INFO
    adapter = dict(old.get("adapter") or {})
    if address:
        adapter = {"name": adapter.get("name") if adapter.get("address") == address else None, "address": address}
    elif not adapter.get("address"):
        adapter["address"], adapter["name"] = await find_adapter()

    data = {"captured": datetime.now().isoformat(timespec="seconds"), "obd": {}, "uds": {}}
    print(garage.RISK)
    print("Connecting...")
    async with Elm(adapter["address"]) as e:
        try:
            ident = await e.cmd("ATI", timeout=5)
        except ConnectionError:
            ident = ""
        if not re.search(r"elm|obd|stn|v\d", ident, re.I):
            raise SystemExit(f"That device does not answer like an OBD adapter (it said: {ident!r}).")
        adapter["name"] = adapter.get("name") or ident.splitlines()[-1][:40]
        proto, answered = await find_protocol(e)
        await e.start(proto)
        data["voltage_start"] = await e.cmd("ATRV")

        ecus, mods, vin = [], [], None
        for rx in answered:
            req = request_id(rx)
            await e.select(req, rx)
            print(f"Reading computer {rx}...")
            data["obd"][rx], this_vin, software, label = await read_computer(e, rx)
            vin = vin or this_vin
            ecus.append({"req": req, "rx": rx, "name": computer_name(rx, label), "software": software})
            mods.append({"req": req, "rx": rx, "name": f"{ecus[-1]['name']} computer", "confidence": "medium"})
            hexlist, why = await e.read_codes(rx)
            if hexlist or why != "no reply":  # silent here means it only speaks the standard emissions modes
                data["uds"][req] = {"rx": rx, "dtc_1902": hexlist, "dtc_error": why}
        ecus.sort(key=lambda x: (x["name"] != "Engine", x["rx"]))  # the app treats the first one as the engine

        if modules and proto in CAN_29:
            print("The search for other computers only works on cars with 11-bit addresses, so it was skipped.")
        elif modules:
            for req, rx in (await find_modules(e, set(answered))).items():
                await e.select(req, rx)
                got = await identify(e, rx)
                label = got.pop("label")
                mods.append({"req": req, "rx": rx, "name": label or f"Module {req}", "confidence": "low", **got})
                hexlist, why = await e.read_codes(rx)
                if hexlist or why != "no reply":
                    data["uds"][req] = {"rx": rx, "dtc_1902": hexlist, "dtc_error": why}
        elif old:  # a quick refresh keeps modules found by an earlier --modules run, and re-reads their codes
            for m in old.get("modules", []):
                if m["req"] not in [x["req"] for x in mods]:
                    await e.select(m["req"], m["rx"])
                    hexlist, why = await e.read_codes(m["rx"])
                    mods.append(m)
                    data["uds"][m["req"]] = {"rx": m["rx"], "dtc_1902": hexlist, "dtc_error": why}
        data["voltage_end"] = await e.cmd("ATRV")

    was = {m["req"]: m for m in old.get("modules", [])}
    names = {x["rx"]: x["name"] for x in old.get("ecus", [])}
    info = {"vehicle": {"nickname": name, "model": "", "year": "", "engine": "", "transmission": "", "vin": vin}, **old,
            "adapter": adapter, "protocol": proto,
            "ecus": [{**x, "name": names.get(x["rx"], x["name"])} for x in ecus],
            "modules": [{**m, **was.get(m["req"], {})} for m in mods]}  # hand-written names and locations win
    os.makedirs(folder, exist_ok=True)
    garage.write_json(os.path.join(folder, "dataset.json"), data)
    garage.write_json(os.path.join(folder, "car.json"), info)
    readings = sum(len([k for k in m["mode01"] if int(k, 16) % 0x20]) for m in data["obd"].values())
    print(f"\nDone: {len(mods)} computers, {readings} live readings. Saved in cars/{name}/ (git ignores it).\n"
          f"Next: put the model, year and engine in cars/{name}/car.json, then run  {garage.PY} server.py --car {name}")
    if ecus[0]["name"] != "Engine" or "0C" not in data["obd"][ecus[0]["rx"]]["mode01"]:
        print("Note: no engine speed reading was found, so clearing codes will stay switched off for this car.")


async def run_cmds(addr, cmds):
    async with Elm(addr) as e:
        for c in cmds:
            print(f"> {c}\n{await e.cmd(c)}")
            await asyncio.sleep(0.2)  # pace the bus


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="what", required=True)
    sub.add_parser("scan")
    p = sub.add_parser("setup")
    p.add_argument("name")
    p.add_argument("--adapter", metavar="ADDR")
    p.add_argument("--modules", action="store_true")
    p = sub.add_parser("cmd")
    p.add_argument("addr")
    p.add_argument("cmds", nargs="+")
    a = ap.parse_args(argv)
    if a.what == "scan":
        asyncio.run(scan())
    elif a.what == "setup":
        asyncio.run(setup(a.name, a.adapter, a.modules))
    else:
        asyncio.run(run_cmds(a.addr, a.cmds))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except ConnectionError as e:
        raise SystemExit(f"Stopped: {e}") from None
