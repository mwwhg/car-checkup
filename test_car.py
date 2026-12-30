"""Checks setup, reading and clearing against pretend cars. No adapter, no packages, touches no real files.

  python test_car.py
"""
import asyncio
import contextlib
import http.client
import io
import os
import shutil
import tempfile
from types import SimpleNamespace as NS

import elm
import garage
import health
import server
from elm import Elm, isotp

REAL_CARS = garage.CARS


def frames(rx, payload):
    """Encode bytes the way the adapter prints them (headers on, padded CAN frames)."""
    head = " ".join(rx[i:i + 2] for i in range(0, 8, 2)) if len(rx) == 8 else rx
    if len(payload) < 8:
        return f"{head} {len(payload):02X} " + payload.ljust(7, b"\xaa").hex(" ").upper()
    out = [f"{head} {0x10 | len(payload) >> 8:02X} {len(payload) & 0xFF:02X} " + payload[:6].hex(" ").upper()]
    rest = payload[6:]
    for i in range(0, len(rest), 7):
        out.append(f"{head} {0x20 | (i // 7 + 1) & 0xF:02X} " + rest[i:i + 7].ljust(7, b"\0").hex(" ").upper())
    return "\n".join(out)


def mask(pids, base):
    """Supported-PID bitmask, with the last bit set when a higher block has anything."""
    pids = set(pids) | ({base + 0x20} if any(p > base + 0x20 for p in pids) else set())
    return sum(1 << (31 - (p - base - 1)) for p in pids if base < p <= base + 0x20).to_bytes(4, "big")


class Car:
    """What a pretend car does; each test bends one behaviour. Computers are keyed by request address."""
    protocol = "6"

    def __init__(self):
        self.on, self.connected, self.rpm, self.speed = True, True, 0, 0
        self.rx = {"7E0": "7E8", "7E1": "7E9", "740": "748", "7A0": "7A8"}
        self.codes = {"740": "403513084040130a", "7E0": "0171002f04200028", "7E1": "", "7A0": ""}  # own (UDS) code lists
        self.stored = {}  # emissions codes: {request: "0420..."}
        self.pids = {}  # what 01 xx answers, besides rpm and speed
        self.vin = None
        self.no_rpm = False
        self.group = {}  # addresses that several computers hear: {request: [computers]}
        self.starts_after_clear = False
        self.refuse, self.busy, self.cut, self.deaf_after_clear, self.returns = {}, set(), set(), set(), {}
        self.sent, self.header, self.waiting, self.rejects = [], None, None, ()

    def reply(self, text):
        if text.startswith("AT"):
            if text.startswith(self.rejects or "\0"):
                return "?"
            if text.startswith("ATSH"):
                self.header = ("18" if len(text) == 10 else "") + text[4:]
            if text == "ATD":
                self.header = None
            return {"ATRV": "12.4V", "ATI": "ELM327 v1.5", "ATDPN": "A" + self.protocol}.get(text, "OK")
        self.sent.append((self.header, text))
        if not self.on:
            return "NO DATA"
        if self.header is None:  # broadcast
            return "SEARCHING...\n" + "\n".join(filter(None, (self.answer(q, x, text) for q, x in self.rx.items() if q in ("7E0", "7E1", "18DA10F1")))) + "\n"
        req = self.header
        if req in self.group:
            return "\n".join(filter(None, (self.answer(q, self.rx[q], text) for q in self.group[req])))
        if req not in self.rx:
            return "NO DATA"
        if text == "3E80":
            out, self.waiting = self.waiting or "NO DATA", None
            return out
        out = self.answer(req, self.rx[req], text) or "NO DATA"
        if req in self.busy and text[:2] in ("14", "19"):
            self.waiting = out
            return frames(self.rx[req], bytes.fromhex(f"7F{text[:2]}78"))
        return out

    def answer(self, req, rx, text):
        if text[:2] in ("14", "04"):
            self.rpm = 900 if self.starts_after_clear else self.rpm
            if req in self.refuse:
                return frames(rx, bytes.fromhex(f"7F{text[:2]}{self.refuse[req]}"))
            if req in self.codes:
                self.codes[req] = self.returns.get(req, "")
            self.stored.pop(req, None)
            if req in self.deaf_after_clear:
                self.cut.add(req)
            return frames(rx, bytes([int(text[:2], 16) + 0x40]))
        if text.startswith("1902") and req in self.codes:
            out = frames(rx, bytes.fromhex("5902FF" + self.codes[req]))
            return "\n".join(out.splitlines()[:1]) + "\nBUFFER FULL" if req in self.cut else out
        if text == "3E00":
            return frames(rx, b"\x7e\x00")
        if text == "22F188" and req == "740":
            return frames(rx, b"\x62\xf1\x88EX-2040-A1\0\0")
        if text[:2] == "01":
            return self.reading(rx, int(text[2:], 16))
        if text in ("03", "07", "0A"):
            codes = bytes.fromhex(self.stored.get(req, "")) if text == "03" else b""
            return frames(rx, bytes([int(text, 16) + 0x40, len(codes) // 2]) + codes)
        if text == "0902" and self.vin:
            return frames(rx, b"\x49\x02\x01" + self.vin.encode())
        return None

    def reading(self, rx, pid):
        live = dict(self.pids)
        if not self.no_rpm:
            live |= {0x0C: (self.rpm * 4).to_bytes(2, "big"), 0x0D: bytes([self.speed])}
        if pid % 0x20 == 0:
            m = mask(live, pid)
            return frames(rx, bytes([0x41, pid]) + m) if any(m) or pid == 0 else None
        return frames(rx, bytes([0x41, pid]) + live[pid]) if pid in live else None


def plug_in(car):
    """Every Elm in the program now talks to this pretend car."""
    class FakeElm(Elm):
        async def __aenter__(self):
            car.connected = True
            self.client = type("C", (), {"is_connected": property(lambda _: car.connected)})()
            return self

        async def __aexit__(self, *_):
            pass

        async def cmd(self, text, timeout=12.0):
            return car.reply(text)
    elm.Elm = server.Elm = FakeElm


def fresh_garage(with_example=False):
    garage.CARS = tempfile.mkdtemp()
    if with_example:
        shutil.copytree(os.path.join(REAL_CARS, garage.EXAMPLE), os.path.join(garage.CARS, garage.EXAMPLE),
                        ignore=shutil.ignore_patterns("build_car.py", "car.bin", "resolutions.json"))


def live(car=None, **bend):
    """The live server wired to a pretend car, starting from the example car's files."""
    car = car or Car()
    for k, v in bend.items():
        setattr(car, k, v)
    fresh_garage(with_example=True)
    garage.load(garage.EXAMPLE)
    plug_in(car)
    return server.Live("fake"), car


def set_up(car, name="my-car", **options):
    """Run the real setup command against a pretend car, then load what it wrote."""
    plug_in(car)
    said = io.StringIO()
    with contextlib.redirect_stdout(said):
        asyncio.run(elm.setup(name, "fake", **options))
    garage.load(name)
    return said.getvalue()


def stops(fn, *a, **kw):
    try:
        fn(*a, **kw)
    except SystemExit as e:
        return str(e)
    raise AssertionError("expected it to stop with a message")


def clears(car):
    return [(h, t) for h, t in car.sent if t in ("04", "14FFFFFF")]


def disk():
    with open(os.path.join(garage.DIR, "dataset.json"), encoding="utf-8") as f:
        return f.read()


def test_reading():
    full = frames("7E8", bytes(range(1, 31)))
    assert isotp(full)["7E8"] == bytes(range(1, 31)), "padding must be trimmed"
    assert "7E8" not in isotp("\n".join(full.splitlines()[:-1]) + "\nBUFFER FULL"), "a cut-short reply is not a short reply"
    assert isotp(frames("18DAF110", bytes(range(1, 31))))["18DAF110"] == bytes(range(1, 31)), "29-bit addresses"

    srv, car = live(busy={"7A0"}, cut={"7E0"})
    before = disk()
    got = srv.dtc()
    assert [c["code"] for c in got["uds"]["740"]] == ["C0035-13", "C0040-13"]
    assert got["uds"]["7A0"] == [] and "7A0" not in got["unread"], "slow module must be waited for"
    assert got["uds"]["7E0"] is None and "cut short" in got["unread"]["7E0"]
    assert disk() != before, "live read is kept for the mechanic"

    srv, car = live(on=False)
    before = disk()
    got = srv.dtc()
    assert len(got["unread"]) == len(garage.DATA["uds"]) + 2, "a silent car is unread, not clean"
    assert disk() == before, "last good read survives"


def test_clearing():
    srv, car = live(busy={"740"})
    e = srv.clear("module", "740", "new wheel sensor")
    assert (e["ok"], e["verified"], e["before"], e["after"]) == (True, True, ["C0035-13", "C0040-13"], []), e
    assert clears(car) == [("740", "14FFFFFF")], "sent once, to that module only"

    srv, car = live(returns={"7E0": "0171002f"})
    e = srv.clear("module", "7E0")
    assert e["ok"] and e["after"] == ["P0171-00"], "a fault that is still there comes back"

    srv, car = live(refuse={"7E0": "22"})
    e = srv.clear("obd")
    assert not e["ok"] and "7E0 refused: conditions not correct" in e["reply"] and "7E1 cleared" in e["reply"], e
    assert e["after"]["7E0"] == ["P0171-00", "P0420-00"]

    srv, car = live(deaf_after_clear={"740"}, returns={"740": "403513084040130a"})
    e = srv.clear("module", "740")
    assert e["ok"] and e["verified"] is False and e["after"] is None, "unread afterwards is not proof it is gone"

    srv, car = live()
    car.connected = False
    try:
        srv.clear("module", "740")
        raise AssertionError("clear must stop when the adapter had dropped out")
    except ConnectionError:
        assert not clears(car)
    assert srv.clear("module", "740")["ok"], "works again after the reconnect"
    assert "error" in srv.clear("everything") and "error" in srv.clear("module", "999")


def test_clearing_needs_proof_the_engine_is_off():
    for bend, why in (({"rpm": 800}, "engine is running"), ({"speed": 30}, "engine is running"), ({"no_rpm": True}, "did not report its engine speed")):
        for scope in (("module", "740"), ("obd",)):
            srv, car = live(**bend)
            assert why in srv.clear(*scope)["error"] and not clears(car), (bend, scope)


    srv, car = live(starts_after_clear=True)
    e = srv.clear("obd")
    assert clears(car) == [("7E0", "04")] and not e["ok"] and "7E1 not cleared: the engine is running" in e["reply"], e

    fresh_garage()
    set_up(petrol(rx={"7E1": "7E9"}))  # only the gearbox answered, and it reports 0 rpm
    assert "did not find the engine" in server.Live("fake").clear("obd")["error"]


def test_address_shared_by_several_computers_is_not_one_computer():
    fresh_garage()
    car = Car()
    car.group = {"700": ["740"], "710": ["740", "7A0"]}  # at 700 only one was quick enough to answer
    set_up(car, modules=True)
    assert [m["req"] for m in garage.INFO["modules"]] == ["7E0", "7E1", "740", "7A0"], garage.INFO["modules"]


def test_damaged_car_folder_is_refused():
    def load_with(change):
        live()
        change(garage.INFO, garage.DATA)
        garage.write_json(os.path.join(garage.DIR, "car.json"), garage.INFO)
        garage.save_data()
        return stops(garage.load, garage.EXAMPLE)
    cr = "\r04\r2E1234FF"
    assert "protocol" in load_with(lambda i, d: i.update(protocol="6" + cr))
    for change in (lambda i, d: i["ecus"][0].update(req="7E0" + cr), lambda i, d: i["ecus"][0].update(rx="7E8" + cr),
                   lambda i, d: i["ecus"][0].update(req="7DF"), lambda i, d: i["modules"][0].update(req="130"),
                   lambda i, d: i["ecus"][0].update(req="18DB33F1", rx="18DAF110"),
                   lambda i, d: d["uds"].update({"7E0\n": {"rx": "7E8"}}), lambda i, d: d["uds"]["745"].update(rx="748")):
        assert "not a usable pair" in load_with(change)


def test_stuck_adapter_gets_nothing_more():
    """If the adapter never says it is ready, the next command could arrive with its start missing."""
    sent, hung_up = [], []

    async def write(_ch, data, response):
        sent.append(data)

    async def disconnect():
        hung_up.append(True)

    async def go():
        e = Elm("fake")
        e.client, e.write = NS(write_gatt_char=write, disconnect=disconnect), NS(properties=["write"])
        await e.cmd("010C", timeout=0.01)
    try:
        asyncio.run(go())
        raise AssertionError("must not carry on")
    except ConnectionError:
        assert sent == [b"010C\r", b" "] and hung_up

    try:
        live(rejects=("ATCAF1",))
        raise AssertionError("must not use an adapter that may send commands raw")
    except ConnectionError:
        pass


def test_adapter_names():
    for yes in ("OBDII", "ELM327 v1.5", "iCar Pro", "IOS-Vlink", "VEEPEAK"):
        assert elm.ADAPTER_NAME.search(yes), yes
    for no in ("Helmet Cam", "Selma's AirPods", "Medicare BP", "Elmer's TV", "Anselm iPhone"):
        assert not elm.ADAPTER_NAME.search(no), no


def test_wrong_address_sends_nothing():
    srv, car = live(rejects=("ATSH",))
    try:
        srv.clear("module", "740")
        raise AssertionError("must stop when the adapter refuses the address")
    except ConnectionError:
        assert not clears(car)


def test_console_cannot_change_anything():
    live()
    for bad in ("04", "14FFFFFF", "0100\r04", "0100\n14FFFFFF", "1003", "2E F190 00", "3101FF00", "AT PP 00 SV 01", "ATZ", "ATD",
                "ATCAF0", "AT CAF 0", "ATSP0", "ATMA", "ATBRD23", "ATLP", "ATCP18", "", "AT", "STPX",
                "ATSH130", "ATSH7E8", "ATSH741", "ATSHDA10F1", "ATSH0007E0", "0300", "3E01", "22F1", "01" + "0C" * 7):
        assert server.refused(bad), bad
    for good in ("01 0C", "0902", "03", "22F190", "ATRV", "ATSH7E0", "ATSH740", "ATSH7DF", "1902AF", "ATCRA7E8", "atdpn"):
        assert not server.refused(good), good
    garage.INFO, garage.DATA = {"ecus": [{"req": "18DA10F1"}]}, {"uds": {}}
    assert not server.refused("ATSHDA10F1") and server.refused("ATSH7E0") and server.refused("ATSHFEF100"), "29-bit car"


def test_question_cannot_become_an_option():
    live()
    ran = {}
    real = server.subprocess.run, server.os.path.exists
    server.subprocess.run = lambda args, **kw: ran.update(args=args, system=open(args[-1], encoding="utf-8").read(), **kw) or NS(returncode=0, stdout="ok", stderr="")
    server.os.path.exists = lambda p: "claude" in p or real[1](p)
    try:
        assert server.ask_mechanic("--mcp-config=evil")["answer"] == "ok"
    finally:
        server.subprocess.run, server.os.path.exists = real
    assert ran["input"].startswith("--mcp-config") and not any(str(a).startswith("--mcp-config") for a in ran["args"])
    assert "P0420" in ran["system"] and not any("P0420" in str(a) for a in ran["args"]), "car data stays off the command line"
    assert garage.HERE not in ran["cwd"], "the folder path is sent with the question, so it must say nothing"


def test_other_websites_are_refused():
    def ask(path, **headers):
        said = {}
        me = NS(path=path, headers={"Host": "localhost:8766", **{k.replace("_", "-"): v for k, v in headers.items()}}, _json=lambda o, status=200: said.update(status=status))
        server.Handler._safely(me, lambda: said.update(status=200))
        return said["status"]
    assert ask("/api/dtc") == ask("/api/dtc", Sec_Fetch_Site="same-origin", Origin="http://localhost:8766") == ask("/", Sec_Fetch_Site="cross-site") == 200
    assert ask("/api/dtc", Sec_Fetch_Site="cross-site") == ask("//x/api/dtc", Sec_Fetch_Site="cross-site") == ask("/api/cmd", Origin="https://evil.example") == ask("/", Host="evil.example") == 403


def test_no_page_can_be_framed():
    live()
    server.Handler.car = server.Replay(demo=True)
    httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    server.threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        for path in ("/", "/app.js", "/api/info", "/api/nothing"):
            c = http.client.HTTPConnection("127.0.0.1", httpd.server_port, timeout=5)
            c.request("GET", path)
            r = c.getresponse()
            assert r.headers["X-Frame-Options"] == "DENY" and "frame-ancestors 'none'" in r.headers["Content-Security-Policy"], path
            c.close()
    finally:
        httpd.shutdown()
        httpd.server_close()


def petrol(**bend):
    """An ordinary petrol car: one computer, standard emissions codes only."""
    car = Car()
    car.rx, car.codes, car.vin = {"7E0": "7E8"}, {}, "TESTVIN0000000001"
    car.stored = {"7E0": "04200171"}
    car.pids = {0x01: bytes.fromhex("82076500"), 0x05: b"\x7b", 0x06: b"\x85", 0x42: b"\x30\x70", 0x51: b"\x01"}
    for k, v in bend.items():
        setattr(car, k, v)
    return car


def test_setup_petrol_car():
    fresh_garage()
    car = petrol()
    set_up(car)
    assert garage.owned() == ["my-car"] and garage.INFO["protocol"] == "6"
    assert garage.INFO["ecus"] == [{"req": "7E0", "rx": "7E8", "name": "Engine", "software": None}]
    assert garage.INFO["vehicle"]["vin"] == "TESTVIN0000000001"
    assert garage.DATA["obd"]["7E8"]["mode01"]["05"] == "7b" and garage.DATA["uds"] == {}
    assert not clears(car), "setup never clears"

    srv = server.Live("fake")
    got = srv.dtc()
    assert got["obd"]["7E8"]["03"] == ["P0420", "P0171"] and not got["unread"], got
    assert "P0420" in health.text(health.report())
    assert {r["name"] for r in server.pid_rows(srv, "7E8")} >= {"Coolant temperature", "Short-term fuel trim, bank 1", "Engine speed"}
    e = srv.clear("obd", reason="new catalyst")
    assert e["ok"] and e["verified"] and e["before"] == {"7E0": ["P0420", "P0171"]} and e["after"] == {"7E0": []}, e
    assert clears(car) == [("7E0", "04")]


def test_unfinished_self_tests():
    assert health.monitors("00770000")["incomplete"] == ["Misfire", "Fuel system", "Components"]
    assert health.monitors("00071010")["incomplete"] == ["Particulate filter"] and health.monitors("0007ff00")["incomplete"] == []


def test_setup_again_keeps_what_you_wrote():
    fresh_garage()
    set_up(petrol())
    garage.INFO["vehicle"]["model"] = "Corolla"
    garage.INFO["codes"] = {"P0420": {"title": "Known", "means": "x", "best": "y"}}
    garage.INFO["modules"][0]["name"] = "My engine"
    garage.write_json(os.path.join(garage.DIR, "car.json"), garage.INFO)
    set_up(petrol())
    assert garage.INFO["vehicle"]["model"] == "Corolla" and "P0420" in garage.INFO["codes"] and garage.INFO["modules"][0]["name"] == "My engine"


def test_setup_29_bit_car():
    fresh_garage()
    car = petrol(rx={"18DA10F1": "18DAF110"}, stored={"18DA10F1": "0301"}, protocol="7")
    set_up(car)
    assert garage.INFO["ecus"][0] == {"req": "18DA10F1", "rx": "18DAF110", "name": "Engine", "software": None}
    e = server.Live("fake").clear("obd")
    assert e["ok"] and e["before"] == {"18DA10F1": ["P0301"]} and clears(car) == [("18DA10F1", "04")], e


def test_setup_finds_other_computers():
    fresh_garage()
    car = Car()
    set_up(car, modules=True)
    assert [m["req"] for m in garage.INFO["modules"]] == ["7E0", "7E1", "740", "7A0"]
    assert next(m for m in garage.INFO["modules"] if m["req"] == "740")["part"] == "EX-2040-A1"
    assert [c["code"] for c in garage.codes_from(garage.DATA)["uds"]["740"]] == ["C0035-13", "C0040-13"]
    set_up(car)
    assert "740" in garage.DATA["uds"], "a quick refresh keeps computers found earlier"


def test_setup_says_why_it_stopped():
    fresh_garage()
    plug_in(petrol(on=False))
    run = lambda name="my-car": asyncio.run(elm.setup(name, "fake"))
    with contextlib.redirect_stdout(io.StringIO()):
        assert "did not answer" in stops(run)
        plug_in(petrol(protocol="3"))
        assert "pre-CAN" in stops(run)
        assert "not a usable car name" in stops(run, "../evil") and "example" in stops(run, garage.EXAMPLE)
    assert garage.owned() == [], "nothing half-written is left behind"
    assert "No car set up yet" in stops(garage.load)


def test_old_clone_adapter():
    """Cheap adapters may lack the flow-control commands; the standard emissions addresses work without them."""
    fresh_garage()
    set_up(petrol(rejects=("ATFC",)))
    assert garage.INFO["ecus"][0]["rx"] == "7E8"


def test_finding_the_serial_service():
    ch = lambda uuid, *props: NS(uuid=uuid, properties=props)
    battery = NS(uuid="0000180f-0000", characteristics=[ch("2a19", "read", "notify")])
    one = NS(uuid="0000ffe0-0000", characteristics=[ch("ffe1", "write", "notify")])
    two = NS(uuid="000018f0-0000", characteristics=[ch("2af0", "notify"), ch("2af1", "write-without-response")])
    odd = NS(uuid="12345678-0000", characteristics=[ch("aa", "write"), ch("bb", "indicate")])
    names = lambda *s: tuple(c.uuid for c in elm.pick_chars(s))
    assert names(battery, odd, one) == ("ffe1", "ffe1") and names(battery, two) == ("2af0", "2af1") and names(battery, odd) == ("bb", "aa")
    try:
        elm.pick_chars([battery])
        raise AssertionError("a heart-rate strap is not an adapter")
    except ConnectionError:
        pass


if __name__ == "__main__":
    elm.log = server.log = lambda line: None
    server.time.sleep = lambda s: None
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
