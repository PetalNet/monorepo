"""One head session: an `amp -x --stream-json --stream-json-input` process on a fresh Amp thread.

Amp behaviour this relies on (observed with amp 0.0.1795924841):
- The init event (`system`/`init`, with the thread id, tools and MCP servers) comes when Amp starts on the first message.
- Amp emits whole assistant messages, never token deltas. A turn ends with a top-level assistant message whose
  `stop_reason` is not `tool_use`. Between turns there is no `result` event while stdin stays open.
- A message written while a turn runs waits until the turn ends. Amp echoes each message as a top-level `user` event when
  it starts on it, so the head counts echoes to tell the current turn's output from an abandoned one's.
- Amp archives the thread when the process ends (stdin closed or SIGTERM).

A turn the caller cut off keeps running unheard. Its later text is never spoken, but a relay block in it is still the
model's ask: `abandoned_observer(tag, text)` gets that text once the abandoned turn ends.
"""

import json
import os
import queue
import signal
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass

from . import amp_plugin, call_tools, lab_tools

ENV_ALLOW = (
    "HOME", "PATH", "USER", "LANG", "LC_ALL", "TZ", "NIX_LD", "NIX_LD_LIBRARY_PATH",
    "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "SSL_CERT_FILE", "NIX_SSL_CERT_FILE",
    "AMP_API_KEY",
)


class SessionError(Exception):
    pass


@dataclass(frozen=True)
class UnspokenText:
    """Text after call control still carries relays, but does not supply speech."""
    text: str


def session_env(environ=os.environ, settings_file: str | None = None) -> dict[str, str]:
    env = {key: environ[key] for key in ENV_ALLOW if key in environ}
    if settings_file:
        env["AMP_SETTINGS_FILE"] = settings_file
    return env


def argv(amp: list[str], mcp_servers: dict) -> list[str]:
    return [*amp, "-x", "--stream-json", "--stream-json-input", "-m", amp_plugin.MODE, "--visibility", "private",
            "--mcp-config", json.dumps(mcp_servers, separators=(",", ":"))]


class AmpSession:
    def __init__(self, amp: list[str], cwd: str, env: dict[str, str], tools: tuple[str, ...], lab: bool = False,
                 lab_config: dict | None = None):
        self.timing_observer = None
        # Called on the reader thread with a cut-off turn's tag and the text it wrote after the cut.
        self.abandoned_observer: Callable[[object, str], None] | None = None
        self.session_id: str | None = None
        self.failure: str | None = None
        self._verified = False
        self._tools = frozenset((*tools, *call_tools.NAMES, *(lab_tools.NAMES if lab else ())))
        self._servers = frozenset({call_tools.SERVER, *([lab_tools.SERVER] if lab else [])})
        self._events: queue.Queue = queue.Queue()
        self._active = False
        self._call_tool_started = False
        self._write_lock = threading.Lock()
        # Held while output is routed to the current turn or set aside, so an interrupt falls cleanly between two messages.
        self._route_lock = threading.Lock()
        # The tag of each message written, and the text an abandoned one wrote after its cut-off, by message number.
        self._tags: dict[int, object] = {}
        self._abandoned: dict[int, list[str]] = {}
        # Messages written and messages Amp has started on. Output belongs to the current turn only when they match.
        self._sent = 0
        self._started = 0
        # Set while Amp is not working on anything we sent, including a turn the caller cut off.
        self._idle = threading.Event()
        self._idle.set()
        self.call_control = call_tools.CallControl()
        servers = {**(lab_config or (lab_tools.mcp_config()["mcpServers"] if lab else {})), **self.call_control.mcp_config()}
        try:
            self._proc = subprocess.Popen(argv(amp, servers), cwd=cwd, env=env, stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
        except OSError:
            self.call_control.close()
            raise
        threading.Thread(target=self._read, daemon=True).start()

    def wait_ready(self, timeout: float) -> None:
        """Amp reports nothing until its first message, so ready means the process is running."""
        if self.failure:
            raise SessionError(self.failure)
        if self._proc.poll() is not None:
            self._fail("the session process exited")
            raise SessionError(self.failure)

    def turn(self, text: str, timeout: float, tag: object = None) -> Iterator[str | UnspokenText]:
        """Send the message now and return its output. Once this returns, interrupt() cuts this turn off."""
        if self.failure:
            raise SessionError(self.failure)
        self._call_tool_started = False
        deadline = time.monotonic() + timeout
        self._drain()
        if self.timing_observer:
            self.timing_observer("model_request", {})
        self._send({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": text}]}}, tag)
        return self._receive(deadline)

    def _receive(self, deadline: float) -> Iterator[str | UnspokenText]:
        first_token = False
        usage: dict[str, int] = {}
        usage_keys = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
        try:
            while True:
                try:
                    kind, value = self._events.get(timeout=max(0.0, deadline - time.monotonic()))
                except queue.Empty:
                    self._fail("the turn timed out")
                    raise SessionError(self.failure) from None
                if kind == "observation":
                    event, fields, stamp, at = value
                    if event == "model_first_token":
                        if first_token:
                            continue
                        first_token = True
                    elif event == "model_usage":
                        for key in usage_keys:
                            count = fields.get(key)
                            if isinstance(count, int) and not isinstance(count, bool) and count >= 0:
                                usage[key] = usage.get(key, 0) + count
                        fields = {"usage": dict(usage), "source": "assistant"}
                    if self.timing_observer:
                        self.timing_observer(event, fields, stamp, at)
                elif kind == "delta":
                    yield value
                elif kind == "unspoken":
                    yield UnspokenText(value)
                elif kind == "end":
                    return
                else:
                    raise SessionError(value)
        finally:
            self._active = False

    def wait_idle(self, timeout: float) -> bool:
        """Wait for an abandoned turn to end. Amp would not start the next message sooner, and until then a tool call
        (call control above all) still belongs to the old turn."""
        return self._idle.wait(timeout)

    def interrupt(self) -> None:
        """Stop the current turn for the caller. Amp cannot cancel a turn without ending the process, so the turn runs on
        unheard: its output is dropped, and the next message starts once Amp finishes it."""
        with self._route_lock:
            if self._active and not self.failure:
                self._active = False
                self._events.put(("end", None))

    def close(self) -> None:
        self.failure = self.failure or "closed"
        try:
            self._proc.stdin.close()
            self._proc.wait(timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            self._kill(signal.SIGTERM)
            try:
                self._proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._kill(signal.SIGKILL)
        self.call_control.close()

    def _kill(self, signum: int) -> None:
        try:
            os.killpg(self._proc.pid, signum)
        except ProcessLookupError:
            pass

    def _drain(self) -> None:
        """Drop what an interrupted turn left in the queue."""
        while True:
            try:
                kind, value = self._events.get_nowait()
            except queue.Empty:
                return
            if kind == "dead":
                self._events.put((kind, value))
                return

    def _send(self, message: dict, tag: object = None) -> None:
        """Write the turn's message. Counting it first means nothing still arriving from an earlier turn counts as this one's."""
        try:
            with self._write_lock:
                with self._route_lock:
                    self._sent += 1
                    self._tags[self._sent] = tag
                    self._active = True
                    self._idle.clear()
                self._proc.stdin.write(json.dumps(message) + "\n")
                self._proc.stdin.flush()
        except (OSError, ValueError):
            self._fail("the session process is gone")

    def _fail(self, reason: str) -> None:
        if not self.failure:
            self.failure = reason
            # SIGTERM lets Amp archive the thread on the way out.
            self._kill(signal.SIGTERM)
        self._idle.set()
        self._events.put(("dead", self.failure))

    def _read(self) -> None:
        for line in self._proc.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            self._on_event(event)
        self._fail("the session process exited")

    def _on_event(self, event: dict) -> None:
        kind = event.get("type")
        top_level = not event.get("parent_tool_use_id")
        message = event.get("message") or {}
        content = message.get("content") if isinstance(message.get("content"), list) else []

        def observation(name, fields):
            self._events.put(("observation", (name, fields, time.monotonic(), time.time())))

        if kind == "system" and event.get("subtype") == "init":
            reported = {server.get("name") for server in (event.get("mcp_servers") or ())}
            if not self._servers.issuperset(reported) or not self._tools.issuperset(event.get("tools") or ()):
                return self._fail("the session came up with tools or MCP servers")
            self.session_id, self._verified = event.get("session_id"), True
        elif kind == "user" and top_level:
            if any(block.get("type") == "text" for block in content if isinstance(block, dict)):
                self._started += 1
        elif kind == "assistant" and top_level:
            if not self._verified:
                return self._fail("the session answered before it reported its tools")
            ends = message.get("stop_reason") not in (None, "tool_use")
            with self._route_lock:
                if ends and self._started == self._sent:
                    self._idle.set()
                current = self._active and self._started == self._sent
                if current:
                    self._route(message, content, ends, observation)
                    return
                self._abandoned.setdefault(self._started, []).extend(
                    block["text"] for block in content if isinstance(block, dict) and block.get("type") == "text" and block.get("text"))
                tag = self._tags.pop(self._started, None) if ends else None
                late = "\n".join(self._abandoned.pop(self._started, ())) if ends else ""
            if tag is not None and late and self.abandoned_observer:
                self.abandoned_observer(tag, late)
        elif kind == "result" and event.get("is_error"):
            self._fail(f"the turn failed: {str(event.get('error', ''))[:200]}")

    def _route(self, message: dict, content: list, ends: bool, observation) -> None:
        """Queue a current turn's message for turn(). Called with the route lock held."""
        observation("model_usage", message.get("usage") or {})
        for block in content:
            if not isinstance(block, dict):
                continue
            unspoken = self._call_tool_started and self.call_control.closing_queued
            if block.get("type") == "text" and block.get("text"):
                observation("model_first_token", {})
                self._events.put(("unspoken" if unspoken else "delta", block["text"]))
            elif block.get("type") == "tool_use":
                if block.get("name") in call_tools.NAMES:
                    self._call_tool_started = True
                # A lookup begins: end the sentence before it ("one sec, checking.") so it is spoken while the tool runs.
                self._events.put(("unspoken" if unspoken else "delta", "\n"))
        if ends:
            self._tags.pop(self._started, None)
            self._events.put(("end", None))
