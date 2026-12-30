"""Local web app for one car, on top of elm.py.

  python server.py --demo                 # the example car with moving gauges; needs no adapter and no packages
  python server.py --car my-car           # live, over Bluetooth
  python server.py --car my-car --replay  # the newest saved readings, car not needed

API (all JSON, local machine only):
  GET  /api/info                 the car, its computers and advice (car.json), adapter, mode (live|replay|demo)
  GET  /api/modules              computers found in the car
  GET  /api/pids?ecu=7E8         supported readings with current decoded values
  GET  /api/live?ecu=7E8&pids=0C,0D   server-sent events, one per poll round
  GET  /api/dtc                  codes per computer, plus "unread": {id: why} for anything that did not answer.
                                 A live read is saved to dataset.json, so replay and the mechanic use the newest one.
  POST /api/cmd  {"cmd": "..."}  raw command, read-only allowlist
  POST /api/dtc/clear {"scope":"obd"|"module","module":"740","confirm":true,"reason":"..."}
       obd: mode 04 to each emissions computer in turn (also resets the self-tests)
       module: UDS 14 FF FF FF to that one module
       Live mode only, and only when the car itself reports 0 rpm and 0 km/h.
  GET  /api/resolutions          history of clears and owner notes
  POST /api/resolutions {"note": "..."}
  POST /api/ask  {"question": "...", "eli5": true, "context": {...}}
       asks the mechanic (.claude/agents/mechanic.md) through the local `claude` command, if installed

Safety: the only thing this program can change in a car is its stored fault codes, behind an explicit confirm.
"""
import argparse
import asyncio
import contextlib
import copy
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import garage
import health
import pids as P
from elm import Elm, bleak, isotp, log

# Requests allowed through /api/cmd, each at its exact length. Everything else is refused.
READ_REQUEST = re.compile(r"01(..){1,6}|02....|03|06..|07|09..|0A|19(..){1,5}|22(....){1,3}|3E[08]0")
# Adapter commands allowed there. An allowlist, because some others defeat the check above: after AT CAF0 the adapter
# sends bytes as typed, so "0104" would go out as a clear-codes request.
READ_AT = re.compile(r"AT(I|RV|DPN?|@1|E[01]|H[01]|AT[012]|ST[0-9A-F]{2}|CRA([0-9A-F]{3}|[0-9A-F]{8})?)")
NRC = {"11": "service not supported by this module", "13": "wrong message length", "22": "conditions not correct (needs ignition on, engine off)",
       "31": "request out of range", "33": "locked; needs a workshop tool", "78": "still busy, did not finish answering",
       "7f": "needs an extended diagnostic session, which this app does not open"}


def diagnostic_address(head):
    """Is this a request address for a car computer? Any other one could be a message the car acts on while driving.

    The length must fit the car: on an 11-bit car the adapter keeps only the end of a longer address, so DA10F1 becomes 0F1."""
    known = [e["req"] for e in garage.INFO["ecus"]] + list(garage.DATA["uds"])
    if len(known[0]) == 8:
        return bool(re.fullmatch(r"DA[0-9A-F]{2}F1|DB33F1", head))
    return head in known or bool(re.fullmatch(r"7DF|7E[0-7]", head))


def refused(text):
    t = text.replace(" ", "").upper()
    # The adapter runs one command per CR, so "0100\r04" would slip a clear past a prefix check.
    if READ_AT.fullmatch(t) or (re.fullmatch(r"[0-9A-F]+", t) and READ_REQUEST.fullmatch(t)):
        return None
    if t.startswith("ATSH") and diagnostic_address(t[4:]):
        return None
    return f"refused: {text} is not on the read-only allowlist"


class Replay:
    def __init__(self, demo=False):
        self.demo = demo
        self.mode = "demo" if demo else "replay"
        self.t0 = time.time()

    def pid(self, ecu, pid):
        h = garage.DATA["obd"].get(ecu, {}).get("mode01", {}).get(f"{pid:02X}")
        if not h:
            return None
        if self.demo and pid in (0x0C, 0x0D, 0x04, 0x10):  # make gauges move
            t = time.time() - self.t0
            v = {0x0C: int((900 + 700 * (1 + math.sin(t / 3))) * 4), 0x0D: int(40 + 30 * math.sin(t / 5)),
                 0x04: int(255 * (0.3 + 0.2 * math.sin(t / 2))), 0x10: int(1500 + 1000 * math.sin(t / 3))}[pid]
            return v.to_bytes(2, "big") if pid in (0x0C, 0x10) else bytes([v])
        return bytes.fromhex(h)

    def dtc(self):
        return garage.codes_from(garage.DATA)

    def voltage(self):
        return garage.DATA.get("voltage_end") or garage.DATA.get("voltage_start")

    def cmd(self, text):
        return refused(text) or f"{self.mode} mode: adapter not connected"

    def clear(self, scope="obd", module=None, reason=""):
        return {"error": f"{self.mode} mode: nothing cleared; start the live server with the car on"}


class Live:
    """Owns the single adapter connection on a private asyncio thread."""
    mode = "live"

    def __init__(self, addr):
        self.addr = addr
        self.loop = asyncio.new_event_loop()
        self.lock = asyncio.Lock()
        self.serial = threading.RLock()  # one HTTP thread talks to the adapter at a time (header state is shared)
        self.elm = None
        self.rx = None  # the computer the adapter is currently pointed at
        # Which address to send to for each reply address.
        self.req = {u["rx"]: req for req, u in garage.DATA["uds"].items()}
        self.req.update({e["rx"]: e["req"] for e in garage.INFO["ecus"]})
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        asyncio.run_coroutine_threadsafe(self._connect(), self.loop).result(60)

    async def _connect(self):
        elm = await Elm(self.addr).__aenter__()
        await elm.start(garage.INFO["protocol"])
        self.elm = elm

    async def _guard(self, fn):
        async with self.lock:
            if not self.elm.client.is_connected:
                self.rx = None
                await self._connect()
                # Never carry on with the caller's command: the adapter may have lost its
                # header, and a clear sent without one would reach every module.
                raise ConnectionError("the adapter had dropped out; it is reconnected, so try again")
            return await fn()

    def _call(self, fn, timeout):
        return asyncio.run_coroutine_threadsafe(self._guard(fn), self.loop).result(timeout + 30)

    def raw(self, text, timeout=5):
        return self._call(lambda: self.elm.cmd(text, timeout), timeout)

    def request(self, text, rx):
        return self._call(lambda: self.elm.request(text, rx), 45)

    def _select(self, rx):
        if rx not in self.req:
            raise ValueError(f"unknown computer {rx}")
        if self.rx != rx:
            self.rx = None
            self._call(lambda: self.elm.select(self.req[rx], rx), 30)
            self.rx = rx

    @contextlib.contextmanager
    def _patient(self):
        """Hold the adapter and wait a full second for each answer: slow modules reply in two parts."""
        with self.serial:
            self.raw("ATAT0")
            self.raw("ATSTFF")
            try:
                yield
            finally:
                with contextlib.suppress(Exception):  # a dropped link gets these again on reconnect
                    self.raw("ATAT1")
                    self.raw("ATST32")

    def pid(self, ecu, pid):
        with self.serial:
            self._select(ecu)
            r = isotp(self.raw(f"01{pid:02X}", 3)).get(ecu)
        if not r or r[:2] != bytes([0x41, pid]):
            return None
        saved = garage.DATA["obd"].get(ecu, {}).get("mode01", {})
        if f"{pid:02X}" in saved:
            saved[f"{pid:02X}"] = r[2:].hex()  # written to disk with the next code read
        return r[2:]

    def _emissions(self, rx, mode):
        """Raw reply to mode 03, 07 or 0A, or None. A read is safe to repeat once."""
        for _ in range(2):
            r, _out = self.request(mode, rx)
            if r:
                break
        return r if r and r[0] in (int(mode, 16) + 0x40, 0x7F) else None

    def dtc(self):
        fresh = copy.deepcopy(garage.DATA)
        answered = False
        with self._patient():
            for rx, m in fresh["obd"].items():
                self._select(rx)
                for mode in ("03", "07", "0A"):
                    r = self._emissions(rx, mode)
                    m["mode" + mode] = r.hex() if r else None
                    answered |= bool(r)
            for u in fresh["uds"].values():
                self._select(u["rx"])
                u["dtc_1902"], u["dtc_error"] = self._call(lambda: self.elm.read_codes(u["rx"]), 90)
                answered |= u["dtc_1902"] is not None
        fresh["codes_read"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        if answered:  # ignition off must not wipe the last good read
            fresh["captured"] = fresh["codes_read"]
            for rx, m in fresh["obd"].items():
                m["mode01"] = garage.DATA["obd"][rx]["mode01"]
            garage.DATA.update(fresh)
            garage.save_data()
        return garage.codes_from(fresh)

    def voltage(self):
        with self.serial:
            v = self.raw("ATRV")
        if re.fullmatch(r"\d+(\.\d+)?V", v):
            garage.DATA["voltage_end"] = v
        return v

    def cmd(self, text):
        if refused(text):
            return refused(text)
        with self.serial:
            self.rx = None  # a raw command may change headers; re-select next time
            try:
                return self.raw(text, 8)
            finally:
                if text.strip().upper().startswith("AT"):  # undo anything that would garble later replies
                    for c in ("ATE0", "ATH1", "ATAT1", "ATST32"):
                        self.raw(c)

    # -------------------------------------------------------------- clearing
    def _not_stopped(self):
        """Why clearing is not safe now, or None. Only a car that says 0 rpm and 0 km/h itself counts as stopped:
        no answer is not proof, and cars differ in what they answer."""
        if garage.INFO["ecus"][0]["name"] != "Engine":
            return "setup did not find the engine computer, so this app cannot confirm the engine is off. Nothing was cleared"
        engine = garage.INFO["ecus"][0]["rx"]
        for pid, what in ((0x0C, "engine speed"), (0x0D, "road speed")):
            b = self.pid(engine, pid) or self.pid(engine, pid)
            if not b:
                return f"the car did not report its {what}, so this app cannot confirm the engine is off. Nothing was cleared"
            if any(b):
                return "the engine is running or the car is moving. Stop, turn the engine off, leave the ignition on, then clear"
        return None

    def _module_codes(self, req):
        """Codes that mean something in one computer's own list; None if it could not be read."""
        rx = garage.DATA["uds"][req]["rx"]
        self._select(rx)
        return garage.meaningful(garage.decode_1902(self._call(lambda: self.elm.read_codes(rx), 90)[0]))

    def _emissions_codes(self, ecu):
        """Stored and pending codes of an emissions computer, plus its own list if it has one; None if not fully read."""
        rx, req = ecu["rx"], ecu["req"]
        silent = garage.DATA["obd"][rx].get("silent", ())
        self._select(rx)
        codes = []
        for mode in ("03", "07"):
            got = garage.decode_mode03(self._emissions(rx, mode))
            if got is None and mode not in silent:
                return None
            codes += [c for c in got or [] if c not in codes]
        if garage.decode_1902(garage.DATA["uds"].get(req, {}).get("dtc_1902")) is not None:
            own = self._module_codes(req)
            if own is None:
                return None
            codes = own + [c for c in codes if not any(o.startswith(c) for o in own)]
        return codes

    def _erase(self, text, rx):
        """Send one clear request, once. Only the computer's own positive reply counts as cleared."""
        self._select(rx)
        r, out = self.request(text, rx)
        if r and r[0] == int(text[:2], 16) + 0x40:
            return True, "cleared"
        if r and r[0] == 0x7F:
            nrc = r[2:3].hex()
            return False, f"refused: {NRC.get(nrc, 'NRC ' + nrc)}"
        return False, f"no usable reply: {out!r}"

    def clear(self, scope="obd", module=None, reason=""):
        if scope == "module" and module in garage.DATA["uds"]:
            targets = {module: (garage.DATA["uds"][module]["rx"], "14FFFFFF", lambda: self._module_codes(module))}
        elif scope == "obd":
            targets = {e["req"]: (e["rx"], "04", lambda e=e: self._emissions_codes(e)) for e in garage.INFO["ecus"]}
        else:
            return {"error": f"cannot clear {scope} {module or ''}".strip()}
        with self._patient():
            before = {req: read() for req, (_, _, read) in targets.items()}
            why = self._not_stopped()  # checked last, right before anything is sent
            if why:
                return {"error": why}
            replies = {}
            for req, (rx, text, _) in targets.items():
                try:
                    why = self._not_stopped() if replies else None  # the engine may have been started since the last one
                    replies[req] = (False, f"not cleared: {why}") if why else self._erase(text, rx)
                except Exception as e:  # keep the record even if the link drops half way
                    replies[req] = (False, f"connection problem: {e}")
            time.sleep(1.0)
            after = {}
            for req, (_, _, read) in targets.items():
                try:
                    after[req] = read()
                except Exception:
                    after[req] = None
        reply = "; ".join(said if scope == "module" else f"{req} {said}" for req, (_, said) in replies.items())
        log(f"CLEAR {scope} {module or ''}: {reply}")
        return garage.add_resolution({
            "kind": "clear", "scope": scope, "module": module, "ok": all(done for done, _ in replies.values()),
            "verified": None not in after.values(), "reply": reply, "reason": reason,
            "before": before[module] if scope == "module" else before, "after": after[module] if scope == "module" else after})


def ask_mechanic(question, eli5=True, context=None, mode="ask"):
    """Run the mechanic persona headless through the Claude Code CLI with the facts inlined. It gets no tools."""
    claude = shutil.which("claude") or os.path.expanduser("~/.local/bin/claude")
    if not os.path.exists(claude):
        return {"error": "The mechanic needs Claude Code, which is not installed here. Everything else works without it."}
    with open(os.path.join(garage.HERE, ".claude", "agents", "mechanic.md"), encoding="utf-8") as f:
        persona = f.read().split("---", 2)[-1]
    notes = os.path.join(garage.DIR, "notes.md")
    known = open(notes, encoding="utf-8").read() if os.path.exists(notes) else "(No notes have been written for this car.)"
    history = garage.resolutions()[-15:]
    system = (persona
              + ("\n\n## What the owner has already done (newest last)\n" + json.dumps(history, indent=0) if history else "")
              + ("\n\n## This request is a RESOLUTION PLAN. Answer with exactly these bold steps, each with '-' bullets: "
                 "**1. What this code means** · **2. Check first** (things the owner can look at or try, cheapest first) · "
                 "**3. The fix** (best option, then other options with cost/effort) · **4. When it is safe to clear** "
                 "(what must be true first; note that clearing engine codes also resets the emissions self-tests) · "
                 "**5. How to verify it worked** (what to re-read and when; what it means if the code comes back). "
                 "Say plainly if you are unsure of the code's meaning on this make." if mode == "plan" else "")
              + "\n\n## Facts already gathered (you have no tools in this mode; answer from these)\n"
              + "```\n" + health.text(health.report()) + "\n```\n\n## notes.md\n" + known
              + "\n\n## Advice already written for this car (car.json)\n"
              + json.dumps({k: garage.INFO[k] for k in ("codes", "symptoms", "recall", "normal") if garage.INFO.get(k)}, ensure_ascii=False)
              + ("\n\nThe owner has ELI5 mode ON: assume no car knowledge at all; translate every term the first time." if eli5
                 else "\n\nThe owner has ELI5 mode OFF: still plain, but you may use normal workshop terms.")
              + "\n\nAnswer in plain text with short paragraphs or '-' bullets; no tables, no headings larger than bold.")
    prompt = question.strip() or "Give me a full check-up."
    if context:
        prompt += "\n\n(What the owner is looking at in the app right now: " + json.dumps(context) + ")"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CLAUDECODE", "CLAUDE_CODE"))}
    t0 = time.time()
    # The prompt goes in a file, not on the command line, where other users of this computer could read it. Claude Code
    # also reports the folder it runs in, so that is an empty one.
    try:
        with tempfile.TemporaryDirectory() as empty:
            with open(os.path.join(empty, "prompt.md"), "w", encoding="utf-8") as f:
                f.write(system)
            r = subprocess.run([claude, "-p", "--no-session-persistence", "--tools", "",
                                # no connectors, plugins or hooks: they are not needed and can overflow the prompt
                                "--strict-mcp-config", "--setting-sources", "",
                                "--output-format", "text", "--system-prompt-file", f.name],
                               input=prompt,  # on stdin, so a question that starts with "--" cannot become an option
                               capture_output=True, text=True, encoding="utf-8", timeout=240, env=env, cwd=empty)
    except subprocess.TimeoutExpired:
        return {"error": "The mechanic took too long to answer (timeout)."}
    if r.returncode != 0:
        return {"error": (r.stdout or r.stderr).strip()[-800:] or f"claude exited {r.returncode}"}
    return {"answer": r.stdout.strip(), "seconds": round(time.time() - t0, 1), "eli5": eli5}


def pid_rows(car, ecu):
    rows = []
    # The list of supported readings never changes, so the one found by setup is used.
    for pid in (int(k, 16) for k in list(garage.DATA["obd"].get(ecu, {}).get("mode01", {}))):
        if pid % 0x20:
            b = car.pid(ecu, pid)
            rows.append(P.decode(pid, b) if b else {"pid": f"{pid:02X}", "name": P.PIDS.get(pid, (f"PID {pid:02X}",))[0], "unit": "", "value": None})
    return rows


class Handler(SimpleHTTPRequestHandler):
    car = None

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=os.path.join(garage.HERE, "ui"), **kw)

    def end_headers(self):
        # No other site may show this app in a frame: a hidden one could trick the owner into clicking "clear codes".
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        super().end_headers()

    def _json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _safely(self, fn):
        """This server can clear codes, so refuse other websites (rebinding, cross-site posts)."""
        if (self.headers.get("Host") or "").rsplit(":", 1)[0] not in ("localhost", "127.0.0.1"):
            return self._json({"error": "local use only"}, 403)
        # Even a read moves the adapter, so another site's page may not trigger one. Plain links to the app still work.
        if "/api/" in self.path and (self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none")
                                     or self.headers.get("Origin") not in (None, "http://" + self.headers["Host"])):
            return self._json({"error": "requests from other websites are refused"}, 403)
        try:
            return fn()
        except (BrokenPipeError, ConnectionResetError):
            return None
        except Exception as e:
            log(f"error {self.path}: {e!r}")
            return self._json({"error": str(e) or f"{type(e).__name__} while talking to the adapter"}, 503)

    def do_GET(self):
        return self._safely(self._get)

    def do_POST(self):
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            return self._json({"error": "send application/json"}, 415)
        return self._safely(self._post)

    def _get(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        car, info = self.car, garage.INFO
        if u.path == "/api/info":
            guide = {k: info[k] for k in ("codes", "symptoms", "service", "recall", "normal", "live", "rpm", "locations") if info.get(k)}
            return self._json({"car": garage.NAME, "mode": car.mode, "vehicle": info.get("vehicle", {}), "ecus": info["ecus"], "guide": guide,
                               "voltage": car.voltage(), "captured": garage.DATA.get("captured"), "adapter": info.get("adapter") or {},
                               "has_model": os.path.exists(os.path.join(garage.DIR, "car.bin"))})
        if u.path == "/car.bin":
            with open(os.path.join(garage.DIR, "car.bin"), "rb") as f:
                body = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return None
        if u.path == "/api/modules":
            return self._json(info["modules"])
        if u.path == "/api/resolutions":
            return self._json(garage.resolutions())
        ecu = q.get("ecu", [info["ecus"][0]["rx"]])[0]
        if u.path == "/api/pids":
            return self._json(pid_rows(car, ecu))
        if u.path == "/api/dtc":
            return self._json(car.dtc())
        if u.path == "/api/live":
            want = [int(x, 16) for x in q.get("pids", ["0C,0D,05,42"])[0].split(",")]
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            try:
                while True:
                    vals = [(p, car.pid(ecu, p)) for p in want]
                    rows = [P.decode(p, b) for p, b in vals if b]
                    self.wfile.write(f"data: {json.dumps({'t': time.time(), 'pids': rows})}\n\n".encode())
                    self.wfile.flush()
                    time.sleep(0.05 if car.mode == "live" else 0.5)
            except Exception as e:  # headers are already sent: just end the stream, the page reconnects
                if not isinstance(e, (BrokenPipeError, ConnectionResetError)):
                    log(f"live stream ended: {e!r}")
                return None
        return super().do_GET()

    def _post(self):
        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n) or b"{}")
        if self.path == "/api/cmd":
            return self._json({"cmd": body.get("cmd"), "reply": self.car.cmd(str(body.get("cmd", "")))})
        if self.path == "/api/ask":
            res = ask_mechanic(str(body.get("question", "")), body.get("eli5", True), body.get("context"), body.get("mode", "ask"))
            return self._json(res, 503 if "error" in res else 200)
        if self.path == "/api/resolutions":
            if not str(body.get("note", "")).strip():
                return self._json({"error": "note required"}, 400)
            return self._json(garage.add_resolution({"kind": "note", "note": str(body["note"])[:500], "code": body.get("code"), "module": body.get("module")}))
        if self.path == "/api/dtc/clear":
            if body.get("confirm") is not True:
                return self._json({"error": "confirm:true required; clearing also resets the self-tests"}, 400)
            res = self.car.clear(body.get("scope", "obd"), body.get("module"), str(body.get("reason", ""))[:300])
            return self._json(res, 409 if "error" in res else 200)
        return self._json({"error": "not found"}, 404)

    def log_message(self, *a):
        pass


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--car", help="folder name in cars/ (not needed if you have only one)")
    ap.add_argument("--replay", action="store_true", help="show the newest saved readings; no car needed")
    ap.add_argument("--demo", action="store_true", help="like --replay with moving gauges; uses the example car unless --car is given")
    ap.add_argument("--port", type=int, default=8766)
    a = ap.parse_args()
    garage.load(a.car or (garage.EXAMPLE if a.demo else None))
    if not (a.demo or a.replay) and not (garage.INFO.get("adapter") or {}).get("address"):
        raise SystemExit("This car has no adapter saved, so it can only be shown with --demo or --replay.")
    if not (a.demo or a.replay):
        bleak()  # says what to install if it is missing
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)  # bind first: fail before touching the car
    except OSError as e:
        raise SystemExit(f"Port {a.port} is not free ({e.strerror}). Close the other copy, or add --port 8800.")
    if a.demo or a.replay:
        Handler.car = Replay(demo=a.demo)
    else:
        print("Connecting to the adapter...", flush=True)
        try:
            Handler.car = Live(garage.INFO["adapter"]["address"])
        except Exception as e:
            raise SystemExit(f"Could not connect ({str(e) or type(e).__name__}). Check the adapter is plugged in, the ignition is on and phone OBD apps are closed.")
    print(garage.RISK)
    print(f"serving http://localhost:{a.port}  car={garage.NAME}  mode={Handler.car.mode}", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        main()
