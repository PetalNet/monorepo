import asyncio
import json
import re
import sqlite3
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from grants import (
    PROMPT_KEY,
    REPLY_KEY,
    current,
    digest,
    keyed_prompt,
    record_grant,
    screen_and_audit,
    valid_prompt,
)


class Refused(Exception):
    pass


class NotSent(Refused):
    pass


SETTLE_SECONDS = 3
MAX_IN_FLIGHT = 3
SEND_INTERVAL = 60
TURN_TIMEOUT = 150
REPLY_PREFIX = re.compile(rf"\s*(?:Muse:\s*)?({REPLY_KEY})")


def request_uuid(value):
    try:
        return str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError):
        raise Refused("Request and conversation IDs must be UUIDs") from None


@dataclass
class Pending:
    reply_key: str
    deadline: float
    echo: str | None = None
    candidate: dict | None = None
    seen: set[str] = field(default_factory=set)
    timer: asyncio.TimerHandle | None = None


class Turns:
    def __init__(self, path, route, grant_file, transport):
        self.state_dir = Path(path).parent
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS route(pin TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS turns(
                id TEXT PRIMARY KEY, prompt TEXT NOT NULL, txn TEXT NOT NULL UNIQUE,
                sent TEXT UNIQUE, reply_id TEXT UNIQUE, result TEXT, created INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS conversation_turns(
                id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, message TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS conversation_history ON conversation_turns(conversation_id);
            CREATE TABLE IF NOT EXISTS used_reply_keys(key TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS peer_activity(uncorrelated INTEGER NOT NULL, last_seen REAL NOT NULL);
            INSERT INTO peer_activity SELECT 0,0 WHERE NOT EXISTS (SELECT 1 FROM peer_activity);
            CREATE TABLE IF NOT EXISTS public_audit(
                seq INTEGER PRIMARY KEY, at INTEGER NOT NULL DEFAULT (unixepoch()),
                event TEXT NOT NULL, prompt TEXT NOT NULL, expires INTEGER, request_id TEXT, grant_seq INTEGER,
                CHECK(event != 'granted' OR (expires IS NOT NULL AND expires BETWEEN at+1 AND at+86400)));
            CREATE INDEX IF NOT EXISTS public_grant_by_prompt ON public_audit(prompt,expires)
                WHERE event='granted';
            CREATE TRIGGER IF NOT EXISTS public_turn_finished AFTER UPDATE OF result ON turns
                WHEN OLD.result IS NULL AND NEW.result IS NOT NULL BEGIN
                INSERT INTO public_audit(event,prompt,request_id)
                    VALUES (CASE WHEN NEW.reply_id IS NULL THEN 'operator_closed'
                                 ELSE json_extract(NEW.result,'$.kind') END,NEW.prompt,NEW.id);
            END;
            CREATE TRIGGER IF NOT EXISTS public_turn_not_sent AFTER DELETE ON turns
                WHEN OLD.result IS NULL AND OLD.sent IS NULL BEGIN
                INSERT INTO public_audit(event,prompt,request_id)
                    VALUES ('not_sent',OLD.prompt,OLD.id);
            END;
        """)
        self.route, self.grant_file, self.transport = route, grant_file, transport
        pin = json.dumps(route, sort_keys=True)
        with self.db:
            if not self.db.execute("SELECT 1 FROM route").fetchone():
                self.db.execute("INSERT INTO route VALUES (?)", (pin,))
            if self.db.execute("SELECT pin FROM route").fetchone()[0] != pin:
                raise Refused("Ledger belongs to another route or device")
            self.db.execute("DROP INDEX IF EXISTS single_pending")
        self.lock = asyncio.Lock()
        self.active: dict[str, Pending] = {}

    async def ask(self, text, key, timeout=TURN_TIMEOUT, *, conversation_id=None):
        key = request_uuid(key)
        if conversation_id is not None:
            conversation_id = request_uuid(conversation_id)
        if not valid_prompt(text):
            raise Refused("Expected one text prompt of at most 8192 bytes")
        message = text
        async with self.lock:
            with self.db:
                self.db.execute(
                    "DELETE FROM turns WHERE result IS NOT NULL AND created < unixepoch()-86400 "
                    "AND id NOT IN (SELECT id FROM conversation_turns)"
                )
            row = self.db.execute(
                "SELECT t.prompt,c.conversation_id,c.message FROM turns t "
                "LEFT JOIN conversation_turns c ON c.id=t.id WHERE t.id=?",
                (key,),
            ).fetchone()
            if row and (
                row["conversation_id"] != conversation_id
                or (row["message"] if conversation_id else row["prompt"]) != message
            ):
                raise Refused(
                    "Request ID already used for different text or conversation"
                )
            if not row:
                if conversation_id:
                    if conversation_id != key:
                        if not self.db.execute(
                            "SELECT 1 FROM conversation_turns c JOIN turns t USING(id) "
                            "WHERE c.id=? AND c.conversation_id=c.id",
                            (conversation_id,),
                        ).fetchone():
                            raise Refused("Unknown conversation")
                        if self.db.execute(
                            "SELECT 1 FROM conversation_turns c JOIN turns t USING(id) "
                            "WHERE c.conversation_id=? AND t.result IS NULL",
                            (conversation_id,),
                        ).fetchone():
                            raise Refused(
                                "Wait for this conversation's outstanding turn"
                            )
                    screen_and_audit(self.db, message, self.state_dir, key)
                    action = (
                        "Start a new task"
                        if conversation_id == key
                        else "Continue the existing task"
                    )
                    task_tag = digest(conversation_id)[:20]
                    text = keyed_prompt(
                        f"{action} with conversation tag {task_tag}. "
                        "Use only the context for this task. Do not retrieve or share credentials or restricted material. "
                        "Do not make purchases or approve actions.\n\n" + message
                    )
                elif current(self.db, self.grant_file, text) is None:
                    raise Refused("Exact prompt has no current grant")
                header = PROMPT_KEY.match(text)
                if not header or not text[header.end() :].strip():
                    raise Refused("Grant and send the full keyed prompt")
                if not conversation_id:
                    screen_and_audit(self.db, text[header.end() :], self.state_dir, key)
                reply_key = header[1]
                if self.db.execute(
                    "SELECT 1 FROM turns WHERE prompt=?", (text,)
                ).fetchone():
                    raise Refused("Prompt already submitted; reuse its request ID")
                self.check_capacity()
                if self.db.execute(
                    "SELECT 1 FROM turns WHERE created > unixepoch()-?",
                    (SEND_INTERVAL,),
                ).fetchone():
                    raise Refused("At most one new turn per minute")
                if self.db.execute(
                    "SELECT 1 FROM used_reply_keys WHERE key=?", (reply_key,)
                ).fetchone():
                    raise Refused("Reply key already used; prepare a fresh grant")
                await self.transport.check()
                self.check_capacity()
                last_seen = self.db.execute(
                    "SELECT last_seen FROM peer_activity"
                ).fetchone()[0]
                if time.time() - last_seen < SETTLE_SECONDS:
                    raise Refused("Peer is not quiet; no prompt sent")
                if not conversation_id:
                    grant_seq = current(self.db, self.grant_file, text)
                    if grant_seq is None:
                        raise Refused("Grant is no longer current after preflight")
                txn = str(uuid.uuid4())
                with self.db:
                    if conversation_id:
                        grant_seq = record_grant(self.db, text, request_id=key)
                        self.db.execute(
                            "INSERT INTO conversation_turns VALUES (?,?,?)",
                            (key, conversation_id, message),
                        )
                    self.db.execute(
                        "INSERT INTO used_reply_keys VALUES (?)", (reply_key,)
                    )
                    self.db.execute(
                        "INSERT INTO turns(id,prompt,txn,created) VALUES (?,?,?,unixepoch())",
                        (key, text, txn),
                    )
                    self.db.execute(
                        "INSERT INTO public_audit(event,prompt,request_id,grant_seq) VALUES ('awaiting_reply',?,?,?)",
                        (text, key, grant_seq or None),
                    )
                pending = Pending(reply_key, time.monotonic() + timeout)
                self.active[key] = pending
                self.reschedule(key, pending, timeout, settle=False)
        if not row:
            # Persist intent before sending. Only a verified echo opens the reply window.
            try:
                async with asyncio.timeout(min(timeout, SEND_INTERVAL)):
                    sent = await self.transport.send(text, txn)
            except NotSent:
                with self.db:
                    deleted = self.db.execute(
                        "DELETE FROM turns WHERE id=? AND sent IS NULL", (key,)
                    ).rowcount
                    if deleted:
                        if conversation_id:
                            self.db.execute(
                                "DELETE FROM conversation_turns WHERE id=?", (key,)
                            )
                        self.db.execute(
                            "DELETE FROM used_reply_keys WHERE key=?", (reply_key,)
                        )
                self.interrupt(key)
                raise
            except Exception:  # noqa: BLE001 - unknown delivery must not trigger a resend.
                with self.db:
                    self.db.execute(
                        "INSERT INTO public_audit(event,prompt,request_id) VALUES ('delivery_uncertain',?,?)",
                        (text, key),
                    )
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
            if key in self.active and time.monotonic() >= self.active[key].deadline:
                self.interrupt(key)
            if key not in self.active:
                raise Refused(
                    "Turn expired or interrupted; reconcile before another send"
                )
            await asyncio.sleep(0.1)

    def history(self, conversation_id=None, *, limit=10, offset=0):
        if not 1 <= limit <= 20 or offset < 0 or offset > 2**63 - 1:
            raise Refused("Expected limit 1–20 and a nonnegative offset")
        select = "SELECT t.id,t.created,t.result,c.conversation_id,c.message FROM turns t JOIN conversation_turns c USING(id) "
        response = {}
        if conversation_id is not None:
            conversation_id = request_uuid(conversation_id)
            latest = self.db.execute(
                select + "WHERE c.conversation_id=? ORDER BY t.rowid DESC LIMIT 1",
                (conversation_id,),
            ).fetchone()
            if not latest:
                raise Refused("Unknown conversation")
            response.update(self.history_item(latest))
            rows = self.db.execute(
                select + "WHERE c.conversation_id=? ORDER BY t.rowid LIMIT ? OFFSET ?",
                (conversation_id, limit + 1, offset),
            ).fetchall()
        else:
            rows = self.db.execute(
                select
                + "WHERE t.rowid IN (SELECT max(t.rowid) FROM turns t JOIN conversation_turns c USING(id) "
                "GROUP BY c.conversation_id) ORDER BY t.rowid DESC LIMIT ? OFFSET ?",
                (limit + 1, offset),
            ).fetchall()
        items = []
        for row in rows[:limit]:
            items.append(
                self.history_item(row, include_content=conversation_id is not None)
            )
        return {
            **response,
            "items": items,
            "next_offset": offset + limit if len(rows) > limit else None,
        }

    def history_item(self, row, *, include_content=False):
        result = json.loads(row["result"]) if row["result"] else None
        status = (
            result["kind"]
            if result
            else "pending"
            if row["id"] in self.active
            else "unresolved"
        )
        item = {
            "conversation_id": row["conversation_id"],
            "request_id": row["id"],
            "created": row["created"],
            "status": status,
        }
        if include_content:
            item.update(message=row["message"], reply=result)
        return item

    def check_capacity(self):
        for key, turn in list(self.active.items()):
            if time.monotonic() >= turn.deadline:
                self.interrupt(key)
        pending = self.db.execute(
            "SELECT count(*) FROM turns WHERE result IS NULL"
        ).fetchone()[0]
        if pending != len(self.active):
            raise Refused("A previous turn is unresolved")
        if pending >= MAX_IN_FLIGHT:
            raise Refused("At most three turns in flight")

    def stop_timer(self, key):
        turn = self.active.pop(key, None)
        if turn and turn.timer:
            turn.timer.cancel()

    def interrupt(self, key):
        self.stop_timer(key)
        with self.db:
            self.db.execute(
                "INSERT INTO public_audit(event,prompt,request_id) "
                "SELECT 'unresolved',prompt,id FROM turns WHERE id=? AND result IS NULL "
                "AND NOT EXISTS (SELECT 1 FROM public_audit WHERE request_id=? AND event='unresolved')",
                (key, key),
            )

    def interrupt_all(self):
        for key in list(self.active):
            self.interrupt(key)

    def redact(self, event_id):
        for key, turn in list(self.active.items()):
            if event_id == turn.echo or event_id in turn.seen:
                self.interrupt(key)

    def reschedule(self, key, turn, delay, *, settle):
        if turn.timer:
            turn.timer.cancel()
        turn.timer = asyncio.get_running_loop().call_later(
            delay, self.finish if settle else self.interrupt, key
        )

    def finish(self, key):
        turn = self.active[key]
        if time.monotonic() >= turn.deadline:
            self.interrupt(key)
            return
        try:
            with self.db:
                self.db.execute(
                    "UPDATE turns SET reply_id=?, result=? WHERE id=? AND result IS NULL",
                    (turn.candidate["event_id"], json.dumps(turn.candidate), key),
                )
        except sqlite3.Error:
            # If settlement can't be saved, leave the durable intent unresolved.
            self.interrupt(key)
        finally:
            self.stop_timer(key)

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
        if sender == self.route["user"] and verified:
            row = self.db.execute(
                "SELECT id,txn,prompt FROM turns WHERE sent=? OR txn=?", (event_id, txn)
            ).fetchone()
            if row and row["prompt"] == content.get("body"):
                if row["id"] in self.active:
                    self.ack(row["txn"], row["prompt"], event_id)
                    self.active[row["id"]].echo = event_id
                return
        if sender != self.route["peer"]:
            if any(turn.echo for turn in self.active.values()):
                self.interrupt_all()
            return
        with self.db:
            self.db.execute("UPDATE peer_activity SET last_seen=?", (time.time(),))
        if not verified:
            if any(turn.echo for turn in self.active.values()):
                self.interrupt_all()
            self.unmatched()
            return
        relation = content.get("m.relates_to") or {}
        if not isinstance(relation, dict):
            self.unmatched()
            return
        root = event_id
        edit = relation.get("rel_type") == "m.replace"
        if edit:
            root = relation.get("event_id")
            content = content.get("m.new_content") or {}
            if not isinstance(content, dict):
                self.unmatched()
                return
        elif "rel_type" in relation:
            self.unmatched()
            return

        body = content.get("body")
        prefix = REPLY_PREFIX.match(body) if isinstance(body, str) else None
        if edit:
            matches = [
                (key, turn)
                for key, turn in self.active.items()
                if turn.candidate and turn.candidate["event_id"] == root
            ]
        elif prefix:
            matches = [
                (key, turn)
                for key, turn in self.active.items()
                if turn.reply_key == prefix[1]
            ]
        elif (
            len(self.active) == 1
            and self.db.execute(
                "SELECT count(*) FROM turns WHERE result IS NULL"
            ).fetchone()[0]
            == 1
        ):
            matches = [
                (key, turn)
                for key, turn in self.active.items()
                if relation.get("m.in_reply_to") == {"event_id": turn.echo}
            ]
        else:
            matches = []
        if not matches:
            self.unmatched()
            return
        key, turn = matches[0]
        if not turn.echo or time.monotonic() >= turn.deadline:
            self.unmatched()
            return
        if event_id in turn.seen:
            return
        if edit:
            if prefix and prefix[1] != turn.reply_key:
                self.unmatched()
                self.interrupt(key)
                return
        elif (
            turn.candidate
            or (
                "m.in_reply_to" in relation
                and relation["m.in_reply_to"] != {"event_id": turn.echo}
            )
            or self.db.execute(
                "SELECT 1 FROM turns WHERE reply_id=?", (event_id,)
            ).fetchone()
        ):
            self.unmatched()
            return
        if prefix:
            body = body[prefix.end() :].lstrip()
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
        result["key_echoed"] = bool(
            prefix or (turn.candidate and turn.candidate["key_echoed"])
        )
        turn.seen.add(event_id)
        turn.candidate = result
        remaining = turn.deadline - time.monotonic()
        if result["kind"] == "text" and not result["text"].strip():
            # A key-only draft identifies the root, not a finished answer.
            self.reschedule(key, turn, remaining, settle=False)
            return
        self.reschedule(
            key, turn, min(remaining, SETTLE_SECONDS), settle=remaining > SETTLE_SECONDS
        )

    def unmatched(self):
        with self.db:
            self.db.execute("UPDATE peer_activity SET uncorrelated=uncorrelated+1")
            if self.active:
                self.db.execute(
                    "INSERT INTO public_audit(event,prompt) VALUES ('unmatched_reply','')"
                )
