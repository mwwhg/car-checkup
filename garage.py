"""Car folders and fault-code decoding. No Bluetooth here, so demo mode needs nothing installed.

Each car is a folder, cars/<name>/:
  car.json          what the car is: adapter, protocol, computers, and optional advice (hand-editable)
  dataset.json      the newest readings (written by setup and by every live code read)
  notes.md          optional: what is known about this car, for the mechanic
  car.bin           optional: 3D model for the Modules page (docs/3d-car.md)
  resolutions.json  owner notes and code clears (written by the app)
"""
import json
import os
import re
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CARS = os.path.join(HERE, "cars")
EXAMPLE = "example"
PY = r".venv\Scripts\python" if os.name == "nt" else ".venv/bin/python"  # for messages that say what to run

RISK = "Car checkup is experimental. Use it at your own risk, and only when parked. See DISCLAIMER.md."

# The loaded car. INFO is car.json, DATA is dataset.json. Always reach these as garage.INFO, never `from garage import INFO`.
NAME, DIR, INFO, DATA = None, None, {}, {}


# Addresses that every computer hears. A clear sent to one would reach the whole car.
BROADCAST = ("7DF", "700")


def valid_name(name):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", name or ""):
        raise SystemExit(f"'{name}' is not a usable car name. Use lower-case letters, digits and dashes, for example: my-corolla")
    return name


def owned():
    """Your own cars: every folder with a car.json, except the bundled example."""
    if not os.path.isdir(CARS):
        return []
    return sorted(d for d in os.listdir(CARS) if d != EXAMPLE and os.path.exists(os.path.join(CARS, d, "car.json")))


def load(name=None):
    """Load a car by name, or the only one you have."""
    global NAME, DIR, INFO, DATA
    if name is None:
        cars = owned()
        if len(cars) != 1:
            raise SystemExit(f"Which car? Add --car with one of: {', '.join(cars)}" if cars else
                             f"No car set up yet. With the ignition on, run:  {PY} elm.py setup my-car\n"
                             "To look around without a car, run:              python3 server.py --demo")
        name = cars[0]
    folder = os.path.join(CARS, valid_name(name))
    if not os.path.exists(os.path.join(folder, "car.json")):
        raise SystemExit(f"There is no car called '{name}'. Set it up with:  {PY} elm.py setup {name}")
    NAME, DIR = name, folder
    INFO, DATA = read_json("car.json"), read_json("dataset.json")
    check_addresses(INFO, DATA)


def check_addresses(info, data):
    """Stop on a damaged or hostile car folder. These values become adapter commands, and the adapter runs one command
    per CR, so "6\r04" as a protocol would clear codes just by connecting."""
    if info.get("protocol") not in ("0", "6", "7", "8", "9"):
        raise SystemExit(f"cars/{NAME}/car.json: protocol must be 0, 6, 7, 8 or 9. Run setup again to fix it.")
    asks = {}
    for req, rx in ([(x.get("req"), x.get("rx")) for x in info["ecus"] + info.get("modules", [])]
                    + [(req, u.get("rx")) for req, u in data["uds"].items()]):
        ok = any(re.fullmatch(q, str(req)) and re.fullmatch(a, str(rx))
                 for q, a in (("7[0-9A-F]{2}", "7[0-9A-F]{2}"), ("18DA[0-9A-F]{2}F1", "18DAF1[0-9A-F]{2}")))
        # One reply address, one computer: otherwise a clear meant for one goes to the other.
        if not ok or req in BROADCAST or asks.setdefault(rx, req) != req:
            raise SystemExit(f"cars/{NAME}: {req!r} with reply {rx!r} is not a usable pair of computer addresses. Fix car.json or run setup again.")


def read_json(filename, default=None):
    path = os.path.join(DIR, filename)
    if default is not None and not os.path.exists(path):
        return default
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_json(path, obj):
    """Write then rename, so a crash cannot leave half a file."""
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=1, ensure_ascii=False)
    os.replace(path + ".tmp", path)


def save_data():
    write_json(os.path.join(DIR, "dataset.json"), DATA)


def resolutions():
    return read_json("resolutions.json", [])


def add_resolution(entry):
    entry = {"time": time.strftime("%Y-%m-%d %H:%M:%S"), **entry}
    write_json(os.path.join(DIR, "resolutions.json"), resolutions() + [entry])
    return entry


def ecu_name(rx):
    return next((e["name"] for e in INFO.get("ecus", []) if e["rx"] == rx), rx)


# ---------------------------------------------------------------- fault codes
def obd_code(b):
    """Two bytes -> 'P0420' style code."""
    return f"{'PCBU'[b[0] >> 6]}{(b[0] >> 4) & 3}{b[0] & 0xF:X}{b[1] >> 4:X}{b[1] & 0xF:X}"


def decode_mode03(resp):
    """Whole CAN response (43/47/4A, count, 2-byte codes); None if negative or absent."""
    if not resp or resp[0] == 0x7F:
        return None
    return [obd_code(resp[i:i + 2]) for i in range(2, len(resp) - 1, 2) if any(resp[i:i + 2])]


def decode_1902(hexstr):
    """59 02 mask then 4-byte records -> list of {code, status, flags}. None: no code list from this module."""
    if not hexstr or not hexstr.startswith("5902"):
        return None
    b = bytes.fromhex(hexstr)[3:]
    out = []
    for i in range(0, len(b) - 3, 4):
        s = b[i + 3]
        if b[i:i + 4] == b"\x00\x00\x00\x00":
            continue  # trailing padding, not a code
        out.append({
            "code": f"{obd_code(b[i:i + 2])}-{b[i + 2]:02X}",
            "status": s,
            "confirmed": bool(s & 0x08), "pending": bool(s & 0x04),
            "test_failed": bool(s & 0x01), "warning_lamp": bool(s & 0x80),
            "not_completed_this_cycle": bool(s & 0x40),
        })
    return out


def meaningful(codes):
    """Codes whose status is more than 'not tested yet'. None (unread) stays None: it is not "no codes"."""
    return None if codes is None else [c["code"] for c in codes if c["status"] & 0xAF]


def codes_from(ds):
    """Decode every code list in a dataset. "unread" is what must not be mistaken for "no codes".

    A computer's "silent" list holds the modes it never answered during setup; those are not expected."""
    res = {"obd": {}, "uds": {}, "unread": {}, "read_at": ds.get("codes_read") or ds.get("captured")}
    for rx, m in ds["obd"].items():
        res["obd"][rx] = {k[4:]: decode_mode03(bytes.fromhex(m[k]) if m.get(k) else None)
                          for k in ("mode03", "mode07", "mode0A")}
        missing = [k for k in ("03", "07") if res["obd"][rx][k] is None and k not in m.get("silent", ())]
        if missing:
            res["unread"][rx] = "no answer to emissions mode " + " and ".join(missing)
    for req, u in ds["uds"].items():
        res["uds"][req] = decode_1902(u.get("dtc_1902"))
        if u.get("dtc_error"):
            res["unread"][req] = u["dtc_error"]
    return res
