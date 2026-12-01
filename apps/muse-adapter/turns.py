import asyncio
import hashlib
import json
import sqlite3
import time
import uuid


class Refused(Exception):
    pass


class NotSent(Refused):
    pass


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


SETTLE_SECONDS = 3


class Turns:
    def __init__(self, path, route, grants, transport):
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS route(pin TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS turns(
                id TEXT PRIMARY KEY, prompt TEXT NOT NULL, txn TEXT NOT NULL UNIQUE,
                sent TEXT UNIQUE, reply_id TEXT UNIQUE, result TEXT, created INTEGER NOT NULL);
            CREATE UNIQUE INDEX IF NOT EXISTS single_pending ON turns((1)) WHERE result IS NULL;
            CREATE TABLE IF NOT EXISTS peer_activity(uncorrelated INTEGER NOT NULL, last_seen REAL NOT NULL);
            INSERT INTO peer_activity SELECT 0,0 WHERE NOT EXISTS (SELECT 1 FROM peer_activity);
        """)
        self.route, self.grants, self.transport = route, grants, transport
        pin = json.dumps(route, sort_keys=True)
        with self.db:
            if not self.db.execute("SELECT 1 FROM route").fetchone():
                self.db.execute("INSERT INTO route VALUES (?)", (pin,))
            if self.db.execute("SELECT pin FROM route").fetchone()[0] != pin:
                raise Refused("Ledger belongs to another route or device")
        self.lock = asyncio.Lock()
        self.active = None
        self.echo = self.candidate = None
        self.seen = set()

    async def ask(self, text, key, timeout=60):
        try:
            key = str(uuid.UUID(key))
        except (ValueError, TypeError, AttributeError):
            raise Refused("Request ID must be a UUID") from None
        if not isinstance(text, str) or not text.strip() or len(text.encode()) > 8192:
            raise Refused("Expected one public text prompt of at most 8192 bytes")
        async with self.lock:
            with self.db:
                self.db.execute(
                    "DELETE FROM turns WHERE result IS NOT NULL AND created < unixepoch()-86400"
                )
                row = self.db.execute(
                    "SELECT * FROM turns WHERE id=?", (key,)
                ).fetchone()
                if row and row["prompt"] != text:
                    raise Refused("Request ID already used for different text")
                if not row:
                    if self.grants.get(digest(text), 0) <= time.time():
                        raise Refused(
                            "Exact prompt has no current public-material grant"
                        )
                    if self.db.execute(
                        "SELECT 1 FROM turns WHERE prompt=?", (text,)
                    ).fetchone():
                        raise Refused("Prompt already submitted; reuse its request ID")
                    if self.db.execute(
                        "SELECT 1 FROM turns WHERE result IS NULL"
                    ).fetchone():
                        raise Refused("A previous turn is unresolved")
                    if self.db.execute(
                        "SELECT 1 FROM turns WHERE created > unixepoch()-60"
                    ).fetchone():
                        raise Refused("At most one new turn per minute")
                    await self.transport.check()
                    last_seen = self.db.execute(
                        "SELECT last_seen FROM peer_activity"
                    ).fetchone()[0]
                    if time.time() - last_seen < SETTLE_SECONDS:
                        raise Refused("Peer is not quiet; no prompt sent")
                    if self.grants[digest(text)] <= time.time():
                        raise Refused("Public-material grant expired during preflight")
                    txn = str(uuid.uuid4())
                    self.db.execute(
                        "INSERT INTO turns(id,prompt,txn,created) VALUES (?,?,?,unixepoch())",
                        (key, text, txn),
                    )
                    self.active = key
                    self.deadline = time.monotonic() + timeout
                    self.echo = self.candidate = None
                    self.seen.clear()
            if not row:
                # Persist intent before the network call. Only a verified echo may reconcile a lost acknowledgement.
                try:
                    async with asyncio.timeout(timeout):
                        sent = await self.transport.send(text, txn)
                except NotSent:
                    self.active = None
                    with self.db:
                        self.db.execute(
                            "DELETE FROM turns WHERE id=? AND sent IS NULL", (key,)
                        )
                    raise
                except Exception:  # noqa: BLE001 - an unknown delivery outcome must never trigger a resend.
                    raise Refused(
                        "Delivery uncertain; retry this request ID to observe, not resend"
                    ) from None
                self.ack(txn, text, sent)
        while True:
            row = self.db.execute(
                "SELECT result FROM turns WHERE id=?", (key,)
            ).fetchone()
            if row and row[0] is not None:
                return json.loads(row[0])
            if key != self.active or time.monotonic() >= self.deadline:
                if key == self.active:
                    self.active = None
                raise Refused(
                    "Turn expired or interrupted; reconcile before another send"
                )
            if self.candidate and time.monotonic() >= self.settle_at:
                with self.db:
                    self.db.execute(
                        "UPDATE turns SET reply_id=?, result=? WHERE id=? AND result IS NULL",
                        (self.candidate["event_id"], json.dumps(self.candidate), key),
                    )
                self.active = None
                return self.candidate
            await asyncio.sleep(0.1)

    def ack(self, txn, text, event):
        if not isinstance(event, str) or not event.startswith("$"):
            return
        with self.db:
            self.db.execute(
                "UPDATE turns SET sent=? WHERE txn=? AND prompt=? AND sent IS NULL",
                (event, txn, text),
            )

    def receive(self, room, sender, event_id, content, verified, txn=None):
        if (
            room != self.route["room"]
            or not isinstance(event_id, str)
            or not event_id.startswith("$")
        ):
            return
        if sender == self.route["user"] and self.active and verified:
            row = self.db.execute(
                "SELECT sent,txn,prompt FROM turns WHERE id=?", (self.active,)
            ).fetchone()
            if row["prompt"] == content.get("body") and (
                event_id == row["sent"] or txn == row["txn"]
            ):
                self.ack(row["txn"], row["prompt"], event_id)
                self.echo = event_id
                return
        if sender != self.route["peer"]:
            if self.active and self.echo:
                self.active = None
            return
        if not verified and self.echo:
            self.active = None
        outside = not self.active or not self.echo or time.monotonic() >= self.deadline
        with self.db:
            self.db.execute(
                "UPDATE peer_activity SET last_seen=?, uncorrelated=uncorrelated+?",
                (time.time(), int(bool(outside))),
            )
        if outside or not verified:
            return
        if event_id in self.seen:
            return
        relation = content.get("m.relates_to") or {}
        if not isinstance(relation, dict):
            return
        root = event_id
        if self.candidate:
            root = self.candidate["event_id"]
            if (
                relation.get("rel_type") != "m.replace"
                or relation.get("event_id") != root
            ):
                return
            content = content.get("m.new_content") or {}
            if not isinstance(content, dict):
                return
        elif "rel_type" in relation or (
            "m.in_reply_to" in relation
            and relation["m.in_reply_to"] != {"event_id": self.echo}
        ):
            return
        body = content.get("body")
        if (
            content.get("msgtype") == "m.text"
            and isinstance(body, str)
            and not any(
                "button" in k or "interactive" in k or "business_message" in k
                for k in content
            )
        ):
            result = {"kind": "text", "text": body}
        else:
            result = {
                "kind": "owner_action",
                "message": "Open the verified conversation for this attachment or action; nothing was approved.",
            }
        result["event_id"] = root
        self.seen.add(event_id)
        self.candidate = result
        self.settle_at = time.monotonic() + SETTLE_SECONDS
