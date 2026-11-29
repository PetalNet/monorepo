"""The way into main Janet: matrix-channel's inject socket, and main's Amp thread for a call's context snapshot.

matrix-channel (`--dispatch amp`) owns main's Amp thread. Its `inject.sock` takes one JSON line per message and answers
once the message is in its queue file on disk, so a message it accepted reaches main even across a restart. A key it has
accepted before is answered as a duplicate and not queued again, which makes a retry after any failure safe.
"""

import json
import socket
import subprocess
from pathlib import Path

SOURCE = "voice"
_REPLY_MAX = 64 * 1024


class MainError(Exception):
    """Main is unreachable for now; the same message may land later."""


class MainRefused(MainError):
    """matrix-channel read the message and said no, and saying it again will not change that."""


def marker(key: str) -> str:
    return f"key={key}]"


class Main:
    def __init__(self, inject_socket: Path, inject_token_file: Path, thread_file: Path, amp: list[str], env: dict[str, str] | None = None):
        self.inject_socket, self.inject_token_file, self.thread_file = inject_socket, inject_token_file, thread_file
        self.amp, self.env = amp, env

    def inject(self, kind: str, text: str, key: str, meta: dict[str, str] | None = None) -> str:
        try:
            token = self.inject_token_file.read_text(encoding="utf-8").strip()
        except OSError as error:
            raise MainError(f"inject token: {error}") from error
        request = {"token": token, "source": SOURCE, "kind": kind, "key": key, "meta": meta or {}, "body": text}
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(15)
                client.connect(str(self.inject_socket))
                client.sendall(json.dumps(request, ensure_ascii=False).encode() + b"\n")
                with client.makefile("rb") as replies:
                    reply = json.loads(replies.readline(_REPLY_MAX) or b"{}")
        except (OSError, ValueError) as error:
            raise MainError(f"inject: {error}") from error
        if reply.get("ok") is True:
            return "duplicate" if reply.get("duplicate") else "queued"
        error = str(reply.get("error", "no answer"))
        raise (MainError if reply.get("retry", True) else MainRefused)(f"inject refused: {error}")

    def thread(self) -> str:
        """Main's current Amp thread id, read each time so a call follows a thread swap."""
        try:
            thread = self.thread_file.read_text(encoding="utf-8").strip()
        except OSError as error:
            raise MainError(f"main thread: {error}") from error
        if not thread.startswith("T-"):
            raise MainError("main has no Amp thread yet")
        return thread

    def context(self, max_chars: int, timeout: float) -> str:
        """The tail of main's thread as markdown, cut at a message boundary. Read-only: `amp threads markdown`."""
        thread = self.thread()
        try:
            run = subprocess.run([*self.amp, "threads", "markdown", thread], capture_output=True, timeout=timeout,
                                 env=self.env, stdin=subprocess.DEVNULL, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise MainError(f"main thread markdown: {error}") from error
        if run.returncode:
            raise MainError(f"main thread markdown exited {run.returncode}")
        text = run.stdout.decode("utf-8", "replace")
        if len(text) <= max_chars:
            return text
        tail = text[-max_chars:]
        # Start on a message heading, not halfway through one.
        cut = tail.find("\n## ")
        return tail[cut + 1:] if cut >= 0 else tail
