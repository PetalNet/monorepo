import http.client
import json
import os
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parent.parent
FAKE_AMP = Path(__file__).resolve().parent / "fake_amp.py"


def toml_value(value) -> str:
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{json.dumps(k)} = {toml_value(v)}" for k, v in value.items()) + " }"
    return json.dumps(value)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


KINDS = {"voice-soft": "call-ask", "voice-hard": "call-summary"}


class FakeMain:
    """matrix-channel's inject socket as the head sees it, plus main's thread id and a markdown export of main's thread."""

    def __init__(self, root: Path):
        self.socket = root / "inject.sock"
        self.token_file = root / "inject-token"
        self.token_file.write_text("inject-secret\n")
        self.thread_file = root / "amp-thread-id"
        self.thread_file.write_text("T-main-thread\n")
        # What `amp threads markdown T-main-thread` prints; the fake amp reads it.
        self.markdown = root / "main-thread.md"
        self.markdown.write_text("## User\n\nMain knows the code word is PELICAN.\n\n## Assistant\n\nNoted.\n")
        self.accepted: list[dict] = []
        self.lines: list[bytes] = []
        self.max_text = 64 * 1024
        self.refuse_retry: bool | None = None
        self.refuse_when = None
        self.attempts = 0
        self.down = False
        self.on_accept = None
        main = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                line = self.rfile.readline()
                main.lines.append(line)
                body = json.loads(line)
                main.attempts += 1
                reply = main._answer(body)
                if reply is None:
                    return
                self.wfile.write(json.dumps(reply).encode() + b"\n")

        self.server = socketserver.ThreadingUnixStreamServer(str(self.socket), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def _answer(self, body: dict) -> dict | None:
        if body.get("token") != "inject-secret":
            return {"ok": False, "error": "bad token", "retry": True}
        if self.down:
            return {"ok": False, "error": "timed out waiting for the queue", "retry": True}
        if self.refuse_retry is not None:
            return {"ok": False, "error": "refused", "retry": self.refuse_retry}
        text = body.get("body", "")
        if len(text) > self.max_text or (self.refuse_when and self.refuse_when(text)):
            return {"ok": False, "error": "body is too large", "retry": False}
        if any(m["key"] == body["key"] for m in self.accepted):
            return {"ok": True, "duplicate": True}
        self.accepted.append(body)
        if self.on_accept:
            self.on_accept()
            return None
        return {"ok": True, "duplicate": False}

    def texts(self, source: str) -> list[str]:
        return [m["body"] for m in self.accepted if m["kind"] == KINDS[source]]


class HeadCase(unittest.TestCase):
    overrides: dict = {}

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.main = FakeMain(self.root)
        self.addCleanup(self.main.server.shutdown)
        self.port = free_port()
        self.token_file = self.root / "token"
        self.amp_log = self.root / "amp.log"
        self.amp_extra: list[str] = []
        self.head = None
        self.addCleanup(self.stop_head)
        self.start_head()

    def start_head(self, **overrides) -> None:
        settings = {"soft_merge": "asks", "idle_timeout_s": 120, **self.overrides, **overrides}
        amp = [sys.executable, str(FAKE_AMP), "--fake-log", str(self.amp_log), "--fake-markdown", str(self.main.markdown), *self.amp_extra]
        config = self.root / "head.toml"
        config.write_text("\n".join([
            f'listen = ["127.0.0.1:{self.port}"]',
            f'token_file = "{self.token_file}"',
            f'state_dir = "{self.root / "state"}"',
            f"amp = {json.dumps(amp)}",
            *(f"{key} = {toml_value(value)}" for key, value in settings.items()),
            "[main]",
            f'inject_socket = "{self.main.socket}"',
            f'inject_token_file = "{self.main.token_file}"',
            f'thread_file = "{self.main.thread_file}"',
        ]))
        (self.root / "state").mkdir(exist_ok=True)
        env = {**os.environ, "HOME": str(self.root), "PYTHONPATH": str(APP), "AMP_API_KEY": "fake-amp-key"}
        with open(self.root / "head.err", "a") as errors:
            self.head = subprocess.Popen([sys.executable, "-m", "janet_voice_head.server", "--config", str(config)], env=env, stderr=errors)
        deadline = time.monotonic() + 10
        while True:
            try:
                if self.request("GET", "/health")[0] == 200:
                    break
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.05)
        self.token = self.token_file.read_text().strip()

    def stop_head(self) -> None:
        if self.head and self.head.poll() is None:
            self.head.terminate()
            self.head.wait(timeout=10)

    def kill_head(self) -> None:
        self.head.send_signal(signal.SIGKILL)
        self.head.wait(timeout=10)

    def request(self, method: str, path: str, body: dict | None = None, token: str | None = "use"):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        headers = {"content-type": "application/json"}
        if token is not None:
            headers["Authorization"] = "Bearer " + (getattr(self, "token", "") if token == "use" else token)
        try:
            connection.request(method, path, json.dumps(body) if body is not None else None, headers)
            response = connection.getresponse()
            raw = response.read()
        finally:
            connection.close()
        if response.headers.get("content-type") == "text/event-stream":
            return response.status, parse_sse(raw.decode())
        return response.status, json.loads(raw or b"{}")

    def open(self, tier: str | None = "personal", **extra) -> str:
        body = {"channel": "desk", **extra}
        if tier:
            body["tier"] = tier
        status, reply = self.request("POST", "/v1/conversations", body)
        self.assertEqual(status, 200, reply)
        return reply["id"]

    def turn(self, conv: str, text: str) -> tuple[list[str], dict]:
        status, events = self.request("POST", f"/v1/conversations/{conv}/turns", {"text": text})
        self.assertEqual(status, 200, events)
        return [data["text"] for name, data in events if name == "sentence"], next(data for name, data in events if name == "done")

    def end(self, conv: str, reason: str = "client"):
        return self.request("POST", f"/v1/conversations/{conv}/end", {"reason": reason})

    def _log(self) -> list[dict]:
        return [json.loads(line) for line in self.amp_log.read_text().splitlines()] if self.amp_log.exists() else []

    def prompts(self) -> list[str]:
        """Caller turns and summaries the model was sent, without warm-ups."""
        return [entry["prompt"] for entry in self._log() if "prompt" in entry and "[Voice head warm-up" not in entry["prompt"]]

    def warm_ups(self) -> list[str]:
        return [entry["prompt"] for entry in self._log() if "prompt" in entry and "[Voice head warm-up" in entry["prompt"]]

    def launches(self) -> list[dict]:
        return [entry for entry in self._log() if "argv" in entry]

    def wait_for(self, check, message: str, timeout: float = 10):
        deadline = time.monotonic() + timeout
        while not check():
            if time.monotonic() > deadline:
                self.fail(message)
            time.sleep(0.05)


def parse_sse(text: str) -> list[tuple[str, dict]]:
    events = []
    for block in text.strip().split("\n\n"):
        fields = dict(line.split(": ", 1) for line in block.splitlines())
        events.append((fields["event"], json.loads(fields["data"])))
    return events
