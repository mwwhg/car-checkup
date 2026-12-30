"""Mode-01 PID decoders (SAE J1979), for petrol and diesel cars.

Each entry: pid -> (name, unit, fn(bytes) -> value). fn returns None-safe
numbers; PIDs with vendor-defined or multi-field layouts keep the raw hex.
"""


def _u16(b):
    return (b[0] << 8) | b[1]


def _temp(b):
    return b[0] - 40


def _pct(b):
    return round(b[0] * 100 / 255, 1)


def _trim(b):
    return round(b[0] * 100 / 128 - 100, 1)


def _lambda(b):
    return round(_u16(b) * 2 / 65536, 3)


def _cat(b):
    return round(_u16(b) / 10 - 40, 1)


def _raw(b):
    return b.hex(" ")


def _s16(b):
    return int.from_bytes(b[:2], "big", signed=True)


FUEL_TYPES = {1: "Petrol", 2: "Methanol", 3: "Ethanol", 4: "Diesel", 5: "LPG", 6: "CNG"}
OBD_STD = {1: "OBD-II", 3: "OBD+OBD-II", 6: "EOBD", 7: "EOBD+OBD-II", 10: "JOBD", 11: "JOBD+OBD-II", 13: "JOBD+EOBD+OBD-II"}

FUEL_SYSTEM = {0: "Off", 1: "Open loop, still cold", 2: "Closed loop", 4: "Open loop, load or coasting", 8: "Open loop, fault", 16: "Closed loop, sensor fault"}

PIDS = {
    0x01: ("Monitor status", "", _raw),
    0x03: ("Fuel system status", "", lambda b: FUEL_SYSTEM.get(b[0], str(b[0]))),
    0x04: ("Engine load", "%", _pct),
    0x05: ("Coolant temperature", "°C", _temp),
    0x06: ("Short-term fuel trim, bank 1", "%", _trim),
    0x07: ("Long-term fuel trim, bank 1", "%", _trim),
    0x08: ("Short-term fuel trim, bank 2", "%", _trim),
    0x09: ("Long-term fuel trim, bank 2", "%", _trim),
    0x0A: ("Fuel pressure", "kPa", lambda b: b[0] * 3),
    0x0B: ("Intake manifold pressure", "kPa", lambda b: b[0]),
    0x0C: ("Engine speed", "rpm", lambda b: _u16(b) / 4),
    0x0D: ("Vehicle speed", "km/h", lambda b: b[0]),
    0x0E: ("Ignition timing advance", "°", lambda b: b[0] / 2 - 64),
    0x0F: ("Intake air temperature", "°C", _temp),
    0x10: ("Mass air flow", "g/s", lambda b: _u16(b) / 100),
    0x11: ("Throttle position", "%", _pct),
    0x14: ("Oxygen sensor, bank 1 sensor 1", "V", lambda b: b[0] / 200),
    0x15: ("Oxygen sensor, bank 1 sensor 2", "V", lambda b: b[0] / 200),
    0x18: ("Oxygen sensor, bank 2 sensor 1", "V", lambda b: b[0] / 200),
    0x19: ("Oxygen sensor, bank 2 sensor 2", "V", lambda b: b[0] / 200),
    0x1C: ("OBD standard", "", lambda b: OBD_STD.get(b[0], str(b[0]))),
    0x1F: ("Run time since start", "s", _u16),
    0x21: ("Distance with MIL on", "km", _u16),
    0x23: ("Fuel rail pressure", "kPa", lambda b: _u16(b) * 10),
    0x24: ("Air-fuel ratio (lambda), sensor 1", "", _lambda),
    0x2C: ("Commanded EGR", "%", _pct),
    0x2D: ("EGR error", "%", _trim),
    0x2E: ("Commanded evaporative purge", "%", _pct),
    0x2F: ("Fuel level", "%", _pct),
    0x30: ("Warm-ups since codes cleared", "", lambda b: b[0]),
    0x31: ("Distance since codes cleared", "km", _u16),
    0x33: ("Barometric pressure", "kPa", lambda b: b[0]),
    0x34: ("Air-fuel ratio (lambda), sensor 1", "", _lambda),
    0x3C: ("Catalyst temperature, bank 1 sensor 1", "°C", _cat),
    0x3D: ("Catalyst temperature, bank 2 sensor 1", "°C", _cat),
    0x3E: ("Catalyst temperature, bank 1 sensor 2", "°C", _cat),
    0x3F: ("Catalyst temperature, bank 2 sensor 2", "°C", _cat),
    0x42: ("Control module voltage", "V", lambda b: _u16(b) / 1000),
    0x43: ("Absolute load", "%", lambda b: round(_u16(b) * 100 / 255, 1)),
    0x44: ("Commanded air-fuel ratio (lambda)", "", _lambda),
    0x45: ("Relative throttle position", "%", _pct),
    0x46: ("Ambient air temperature", "°C", _temp),
    0x47: ("Absolute throttle B", "%", _pct),
    0x49: ("Accelerator pedal D", "%", _pct),
    0x4A: ("Accelerator pedal E", "%", _pct),
    0x4C: ("Commanded throttle actuator", "%", _pct),
    0x4D: ("Run time with check-engine lamp on", "min", _u16),
    0x4E: ("Time since codes cleared", "min", _u16),
    0x4F: ("Max values (ER, O2, MAP, MAF)", "", _raw),
    0x50: ("Max MAF", "g/s", lambda b: b[0] * 10),
    0x51: ("Fuel type", "", lambda b: FUEL_TYPES.get(b[0], str(b[0]))),
    0x52: ("Ethanol in fuel", "%", _pct),
    0x59: ("Fuel rail absolute pressure", "kPa", lambda b: _u16(b) * 10),
    0x5A: ("Relative accelerator pedal", "%", _pct),
    0x5B: ("Hybrid battery remaining", "%", _pct),
    0x5C: ("Engine oil temperature", "°C", _temp),
    0x5D: ("Fuel injection timing", "°", lambda b: round(_u16(b) / 128 - 210, 2)),
    0x5E: ("Engine fuel rate", "L/h", lambda b: _u16(b) / 20),
    0x61: ("Torque the driver asked for", "%", lambda b: b[0] - 125),
    0x62: ("Actual engine torque", "%", lambda b: b[0] - 125),
    0x63: ("Reference engine torque", "Nm", _u16),
    0x66: ("MAF sensor A/B", "g/s", lambda b: _u16(b[1:3]) / 32),
    0x67: ("Coolant temp sensors 1/2", "°C", lambda b: [b[1] - 40, b[2] - 40]),
    0x68: ("Intake air temp sensors", "°C", lambda b: [b[1] - 40, b[2] - 40]),
    0x69: ("Commanded EGR / EGR error", "", _raw),
    0x6C: ("Commanded throttle actuator / position", "", _raw),
    0x6D: ("Fuel pressure control", "", _raw),
    0x6F: ("Turbo compressor inlet pressure", "", _raw),
    0x70: ("Boost pressure control", "", _raw),
    0x72: ("Wastegate control", "", _raw),
    0x73: ("Exhaust pressure", "", _raw),
    0x77: ("Charge air cooler temperature", "°C", lambda b: [x - 40 for x in b[1:5]]),
    0x78: ("Exhaust gas temperature bank 1", "°C", lambda b: round(_u16(b[1:3]) / 10 - 40, 1)),
    0x7A: ("DPF differential pressure", "kPa", lambda b: round(_s16(b[1:3]) / 100, 2)),  # signed per J1979
    0xA6: ("Odometer", "km", lambda b: int.from_bytes(b[:4], "big") / 10),
}


def decode(pid, data):
    """Return {"pid","name","unit","value","raw"} for a payload (bytes after 41 xx)."""
    name, unit, fn = PIDS.get(pid, (f"PID {pid:02X}", "", _raw))
    try:
        value = fn(data)
    except (IndexError, TypeError):
        value = None
    return {"pid": f"{pid:02X}", "name": name, "unit": unit, "value": value, "raw": data.hex(" ")}


if __name__ == "__main__":
    assert decode(0x0C, bytes.fromhex("1AF8"))["value"] == 1726.0
    assert decode(0x05, bytes.fromhex("46"))["value"] == 30
    assert decode(0x42, bytes.fromhex("2F2D"))["value"] == 12.077
    assert decode(0x1C, bytes.fromhex("0A"))["value"] == "JOBD"
    assert decode(0x7A, bytes.fromhex("010064"))["value"] == 1.0
    assert decode(0x7A, bytes.fromhex("01ffe7"))["value"] == -0.25
    assert decode(0x06, b"\x80")["value"] == 0 and decode(0x0E, b"\x80")["value"] == 0
    assert decode(0x44, b"\x80\x00")["value"] == 1.0
    assert decode(0x3C, b"\x11\x94")["value"] == 410.0
    assert decode(0x5D, b"\x69\x00")["value"] == 0
    assert decode(0xA6, bytes.fromhex("000F4240"))["value"] == 100000.0
    assert decode(0x0C, b"\x1a")["value"] is None, "a short reply is not a number"
    print("pids ok")
