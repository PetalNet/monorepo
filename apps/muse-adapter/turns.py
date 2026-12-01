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
        """)
        self.route, self.grants, self.transport = route, grants, transport
        pin = json.dumps(route, sort_keys=True)
        with self.db:
            if not self.db.execute("SELECT 1 FROM route").fetchone():
                self.db.execute("INSERT INTO route VALUES (?)", (pin,))
            if self.db.execute("SELECT pin FROM route").fetchone()[0] != pin:
                raise Refused("Ledger belongs to another route or device")
        self.lock = asyncio.Lock()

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
                    if self.grants[digest(text)] <= time.time():
                        raise Refused("Public-material grant expired during preflight")
                    txn = str(uuid.uuid4())
                    self.db.execute(
                        "INSERT INTO turns(id,prompt,txn,created) VALUES (?,?,?,unixepoch())",
                        (key, text, txn),
                    )
            if not row:
                # Persist intent before the network call. Only a verified echo may reconcile a lost acknowledgement.
                try:
                    async with asyncio.timeout(timeout):
                        sent = await self.transport.send(text, txn)
                except NotSent:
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
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            row = self.db.execute(
                "SELECT result FROM turns WHERE id=?", (key,)
            ).fetchone()
            if row and row[0] is not None:
                return json.loads(row[0])
            if asyncio.get_running_loop().time() >= deadline:
                raise Refused("No correlated reply yet; retry the same request ID")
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
            not verified
            or room != self.route["room"]
            or not isinstance(event_id, str)
            or not event_id.startswith("$")
        ):
            return
        if sender == self.route["user"] and txn and content.get("msgtype") == "m.text":
            self.ack(txn, content.get("body"), event_id)
        if sender != self.route["peer"]:
            return
        relation = content.get("m.relates_to") or {}
        if not isinstance(relation, dict) or "rel_type" in relation:
            return
        reply = relation.get("m.in_reply_to")
        if not isinstance(reply, dict) or not isinstance(reply.get("event_id"), str):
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
        result["event_id"] = event_id
        with self.db:
            self.db.execute(
                "UPDATE turns SET reply_id=?,result=? WHERE sent=? AND result IS NULL",
                (event_id, json.dumps(result), reply["event_id"]),
            )
