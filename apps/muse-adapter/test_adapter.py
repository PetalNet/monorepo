import asyncio
import json
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import nio
from asgi_lifespan import LifespanManager
from nio.crypto import OlmDevice, OutboundGroupSession

from grants import HEADER, PROMPT_KEY, digest
from matrix_transport import MatrixTransport
from server import application
from turns import NotSent, Refused, Turns

ROUTE = {
    "room": "!p:example.test",
    "peer": "@muse:example.test",
    "user": "@adapter:example.test",
}
QUESTION = "Name  a prime.\n"
PROMPT = HEADER.format("[kabcdefghjk]") + QUESTION
ID = str(uuid.UUID(int=3))


class Wire:
    def __init__(self):
        self.sent = []
        self.offline = False
        self.lose_ack = False

    async def check(self):
        if self.offline:
            raise Refused("Offline")

    async def send(self, text, txn):
        self.sent.append((text, txn))
        if self.lose_ack:
            raise OSError
        self.echo(text, txn)
        asyncio.get_running_loop().call_soon(lambda: self.reply("17", target="$sent"))
        return "$sent"

    def echo(self, text, txn, event_id="$sent"):
        self.turns.receive(
            ROUTE["room"],
            ROUTE["user"],
            event_id,
            {"msgtype": "m.text", "body": text},
            True,
            txn,
        )

    def reply(
        self,
        body,
        *,
        room=ROUTE["room"],
        sender=ROUTE["peer"],
        target=None,
        verified=True,
        msgtype="m.text",
        event_id="$reply",
    ):
        self.turns.receive(
            room,
            sender,
            event_id,
            {
                "msgtype": msgtype,
                "body": body,
                "m.relates_to": {"m.in_reply_to": {"event_id": target}}
                if target
                else {},
            },
            verified,
        )


class AdapterTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch("turns.SETTLE_SECONDS", 0.1))
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.wire = Wire()
        self.root = Path(self.tmp.name)
        self.restricted = self.root / "restricted-markers.txt"
        self.restricted.write_text("Casefile\nProject Restricted\nReg-X\n")
        (self.root / "allowed-names.txt").write_text("Alex Smith\n")
        self.grant_file = self.root / "grants.json"
        self.config = self.root / "service.json"
        self.config.write_text(json.dumps({"state_dir": str(self.root)}))
        self.write_grants(PROMPT)
        self.open()

    def write_grants(self, *prompts, ttl=600):
        self.grant_file.write_text(
            json.dumps({digest(p): int(time.time()) + ttl for p in prompts})
        )

    def open(self):
        self.turns = self.wire.turns = Turns(
            self.root / "turns.sqlite3", ROUTE, self.grant_file, self.wire
        )
        self.addCleanup(self.turns.db.close)

    def grant_cli(self, command, *args, prompt=""):
        return subprocess.run(
            [
                sys.executable,
                str(Path(__file__).with_name("grants.py")),
                self.config,
                command,
                *args,
            ],
            input=prompt,
            text=True,
            capture_output=True,
            check=False,
        )

    async def test_grant_cli_screens_and_audits_exact_prompt_without_restart(self):
        self.write_grants()
        for prompt in (
            '"api_key": "synthetic-secret"',
            "https://example.test/?access_token=synthetic-secret",
            "--password synthetic-secret",
            "Wi-Fi password examplephrase",
            "The passcode is 000001",
            "Login synthetic-user pass example1",
            "The pin 0001",
            "Authorization: Bearer synthetic-token",
            "postgres://user:synthetic-password@example.test/",
            "https://hooks.slack.com/services/SYNTHETIC/INVALID/example",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "ghp_syntheticPlaceholder12345678",
            "Review ＣＡＳＥＦＩＬＥ",
            "Review Projéct Restricted",
            "Review R.E.G.X.",
            "Reference 000-00-0000",
            "Reference 000000000",
            "Reference 000/00/0000",
            "Alex Smith's passport A12345",
            "Born 1/2/2003",
            "Insurance policy number AB-123456",
            "Pay with 4111 1111 1111 1111",
            "Use account number ABC123",
            "I have diabetes",
            "I take examplemed 20mg",
            "I have a heart condition",
            "I'm pregnant",
            "Send it to 456 Oak St",
            "Send it to 12 Elm Crescent or PO Box 1234",
            "Reach me at +1 (555) 010-1234",
            "Reply to alex@example.test",
            "Reply to alex [at] example [dot] test",
            "Reply to alex[at]example.test",
            "My classmate Riley Smith said something upsetting",
            "Riley Smith attends Example University",
            "Summarize this private message",
            "Alex Smith's grade was B+",
            "Alex Smith's student ID 12345678",
            "a\u200bb",
            "x" * 8193,
        ):
            with self.subTest(prompt=prompt):
                result = self.grant_cli("grant", prompt=prompt)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(prompt, result.stderr)
        self.assertNotEqual(
            self.grant_cli("grant", "--ttl", "86401", prompt=PROMPT).returncode, 0
        )
        markers = self.restricted.read_text()
        self.restricted.unlink()
        self.assertIn(
            "unavailable", self.grant_cli("grant", "--keyed", prompt=QUESTION).stderr
        )
        self.restricted.write_text(markers)
        refusals = [
            json.loads(line) for line in self.grant_cli("audit").stdout.splitlines()
        ]
        self.assertTrue(
            all(
                row["event"].startswith("refused:") and row["prompt"] == ""
                for row in refusals
            )
        )
        self.assertEqual(sum(row["event"] == "refused:ssn" for row in refusals), 3)
        with self.assertRaisesRegex(Refused, "grant"):
            await self.turns.ask(PROMPT, ID)
        result = self.grant_cli("grant", "--keyed", "--ttl", "86400", prompt=QUESTION)
        self.assertEqual(result.returncode, 0, result.stderr)
        wire_prompt = result.stdout
        self.assertEqual(PROMPT_KEY.sub("", wire_prompt, count=1), QUESTION)
        with self.assertRaisesRegex(Refused, "grant"):
            await self.turns.ask(wire_prompt.rstrip(), ID)
        with (
            patch("grants.time.time", return_value=time.time() + 86401),
            self.assertRaisesRegex(Refused, "grant"),
        ):
            await self.turns.ask(wire_prompt, ID)
        reply = await self.turns.ask(wire_prompt, ID)
        self.assertEqual(reply["text"], "17")
        self.assertFalse(reply["key_echoed"])
        self.assertEqual(await self.turns.ask(wire_prompt, ID), reply)
        self.assertEqual([text for text, _ in self.wire.sent], [wire_prompt])
        audit = self.grant_cli("audit")
        self.assertEqual(audit.returncode, 0, audit.stderr)
        entries = [json.loads(line) for line in audit.stdout.splitlines()][
            len(refusals) :
        ]
        self.assertEqual(
            [row["event"] for row in entries], ["granted", "awaiting_reply", "text"]
        )
        self.assertEqual([row["prompt"] for row in entries], [wire_prompt] * 3)
        self.assertEqual(entries[0]["expires"] - entries[0]["at"], 86400)
        self.assertEqual(entries[1]["grant_seq"], entries[0]["seq"])
        self.assertEqual(entries[-1]["request_id"], ID)
        self.assertNotIn("reply", entries[-1])
        (self.root / "private-markers.txt").write_text(
            "Alex Smith\nExample University\n"
        )
        for allowed in (
            "Alex Smith attends Example University and builds Raspberry Pi rovers.",
            "Tell me, what is a prime number?",
            "Write a function named foo, which returns 1.",
            "Please format the text in bold, then center it.",
            "Explain how an API key is rotated.",
            "Find 2 more place settings and 3 items along the way.",
        ):
            with self.subTest(allowed=allowed):
                grant = self.grant_cli("grant", "--keyed", prompt=allowed)
                self.assertEqual(grant.returncode, 0, grant.stderr)
                self.assertEqual(PROMPT_KEY.sub("", grant.stdout, count=1), allowed)

    async def test_conversation_tools_keep_history_and_use_fresh_reply_keys(self):
        self.write_grants()
        token = "a" * 40
        app = application(self.turns, token)
        second = str(uuid.UUID(int=4))
        other = str(uuid.UUID(int=5))
        delivered = []

        async def send(text, txn):
            n = len(delivered) + 1
            key = PROMPT_KEY.match(text)[1]
            self.wire.echo(text, txn, f"$sent{n}")
            if delivered:
                self.wire.reply(delivered[0][0] + " stale", event_id="$stale")
            self.wire.reply(key + f" answer {n}", event_id=f"$reply{n}")
            delivered.append((key, text))
            return f"$sent{n}"

        async with (
            LifespanManager(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://localhost:8080"
            ) as client,
        ):

            async def call(tool, **args):
                response = await client.post(
                    "/mcp",
                    json={
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {"name": tool, "arguments": args},
                    },
                )
                self.assertEqual(response.status_code, 200)
                return json.loads(response.json()["result"]["content"][0]["text"])

            self.assertEqual(
                (
                    await client.post(
                        "/mcp",
                        json={"method": "tools/call", "params": {"name": "list"}},
                    )
                ).status_code,
                401,
            )
            client.headers.update(
                {
                    "Authorization": "Bearer " + token,
                    "Accept": "application/json, text/event-stream",
                }
            )
            first_prompt = "Draft an intro for Alex Smith about his engineering projects at Example University."
            next_prompt = "Make it shorter."
            with patch.object(self.wire, "send", send):
                self.assertIn(
                    "credential",
                    (
                        await call(
                            "start", prompt="password: synthetic-secret", request_id=ID
                        )
                    )["error"],
                )
                self.assertIn(
                    "Unknown",
                    (
                        await call(
                            "continue",
                            conversation_id=ID,
                            prompt=next_prompt,
                            request_id=second,
                        )
                    )["error"],
                )
                initial = await call("start", prompt=first_prompt, request_id=ID)
                self.assertEqual(
                    (initial["conversation_id"], initial["text"]), (ID, "answer 1")
                )
                self.assertEqual(
                    await call("start", prompt=first_prompt, request_id=ID), initial
                )
                self.assertIn(
                    "per minute",
                    (
                        await call(
                            "continue",
                            conversation_id=ID,
                            prompt=next_prompt,
                            request_id=second,
                        )
                    )["error"],
                )
                self.assertIn(
                    "must differ",
                    (
                        await call(
                            "continue",
                            conversation_id=other,
                            prompt=next_prompt,
                            request_id=other,
                        )
                    )["error"],
                )
                with self.turns.db:
                    self.turns.db.execute("UPDATE turns SET created=unixepoch()-86401")
                self.assertIn(
                    "restricted",
                    (
                        await call(
                            "continue",
                            conversation_id=ID,
                            prompt="Research R.E.G.X.",
                            request_id=second,
                        )
                    )["error"],
                )
                self.assertIn(
                    "Social Security",
                    (
                        await call(
                            "continue",
                            conversation_id=ID,
                            prompt="Use 000000000.",
                            request_id=second,
                        )
                    )["error"],
                )
                continuation = await call(
                    "continue",
                    conversation_id=ID,
                    prompt=next_prompt,
                    request_id=second,
                )
                self.assertEqual(continuation["text"], "answer 2")
                self.assertNotEqual(delivered[0][0], delivered[1][0])
                tag = digest(ID)[:20]
                self.assertIn(
                    f"Start a new task with conversation tag {tag}.", delivered[0][1]
                )
                self.assertIn(
                    f"Continue the existing task with conversation tag {tag}.",
                    delivered[1][1],
                )
                self.assertNotIn(ID, delivered[1][1])
                self.assertNotIn("answer 1", delivered[1][1])
                self.assertEqual(
                    await call(
                        "continue",
                        conversation_id=ID,
                        prompt=next_prompt,
                        request_id=second,
                    ),
                    continuation,
                )
                page = await call("status", conversation_id=ID, limit=1)
                self.assertEqual((page["request_id"], page["status"]), (second, "text"))
                self.assertEqual(page["items"][0]["message"], first_prompt)
                self.assertEqual(page["next_offset"], 1)
                tail = await call(
                    "status", conversation_id=ID, offset=page["next_offset"]
                )
                self.assertEqual(tail["items"][0]["reply"]["text"], "answer 2")
                listing = await call("list")
                self.assertEqual(
                    [item["request_id"] for item in listing["items"]], [second]
                )
                self.assertNotIn("message", listing["items"][0])
                self.assertIn(
                    "different",
                    (
                        await call(
                            "continue",
                            conversation_id=other,
                            prompt=next_prompt,
                            request_id=second,
                        )
                    )["error"],
                )
                self.assertEqual(len(delivered), 2)
        self.open()
        self.assertEqual(
            [row["request_id"] for row in self.turns.history(ID)["items"]], [ID, second]
        )
        events = self.turns.db.execute(
            "SELECT event,prompt FROM public_audit ORDER BY seq"
        ).fetchall()
        self.assertEqual(
            [row[0] for row in events],
            [
                "refused:credential",
                "granted",
                "awaiting_reply",
                "text",
                "refused:restricted_material",
                "refused:ssn",
                "granted",
                "awaiting_reply",
                "unmatched_reply",
                "text",
            ],
        )
        self.assertTrue(
            all(row[1] == "" for row in events if row[0].startswith("refused:"))
        )

    async def test_conversation_not_sent_and_uncertain_retry(self):
        attempt = AsyncMock(side_effect=NotSent("Not sent"))
        with patch.object(self.wire, "send", attempt), self.assertRaises(NotSent):
            await self.turns.ask(QUESTION, ID, conversation_id=ID)
        with self.assertRaisesRegex(Refused, "Unknown conversation"):
            self.turns.history(ID)
        wire_text = attempt.await_args.args[0]
        with self.assertRaisesRegex(Refused, "grant"):
            await self.turns.ask(wire_text, ID)

        self.wire.lose_ack = True
        with self.assertRaisesRegex(Refused, "uncertain"):
            await self.turns.ask(QUESTION, ID, conversation_id=ID)
        self.open()
        with self.assertRaisesRegex(Refused, "expired or interrupted"):
            await self.turns.ask(QUESTION, ID, conversation_id=ID)
        self.assertEqual(self.turns.history(ID)["status"], "unresolved")
        with self.assertRaisesRegex(Refused, "outstanding"):
            await self.turns.ask("Follow up", str(uuid.uuid4()), conversation_id=ID)
        self.assertEqual(len(self.wire.sent), 1)

    async def test_operator_grant_is_reread_and_rechecked_after_preflight(self):
        for invalid in (
            "[]",
            "{",
            json.dumps({digest(PROMPT): int(time.time()) + 90000}),
        ):
            self.grant_file.write_text(invalid)
            with self.assertRaisesRegex(Refused, "grant"):
                await self.turns.ask(PROMPT, ID)
        self.write_grants(PROMPT, ttl=-1)
        with self.assertRaisesRegex(Refused, "grant"):
            await self.turns.ask(PROMPT, ID)
        self.write_grants(PROMPT)

        async def revoke():
            self.write_grants()

        with (
            patch.object(self.wire, "check", revoke),
            self.assertRaisesRegex(Refused, "preflight"),
        ):
            await self.turns.ask(PROMPT, ID)
        self.assertEqual(self.wire.sent, [])
        self.write_grants(PROMPT)
        self.assertEqual((await self.turns.ask(PROMPT, ID))["text"], "17")

    async def test_lost_ack_restart_and_duplicates(self):
        self.wire.lose_ack = True
        with self.assertRaisesRegex(Refused, "uncertain"):
            await self.turns.ask(PROMPT, ID)
        self.turns.stop_timer(ID)
        self.turns.db.close()
        self.open()
        [(sent, txn)] = self.wire.sent
        self.assertEqual(sent, PROMPT)
        self.turns.receive(
            ROUTE["room"],
            ROUTE["user"],
            "$sent",
            {"msgtype": "m.text", "body": sent},
            True,
            txn,
        )
        for invalid in [
            {"room": "!other:test"},
            {"sender": "@other:test"},
            {"target": "$another"},
            {"verified": False},
        ]:
            self.wire.reply("unrelated", **invalid)
        with self.assertRaisesRegex(Refused, "interrupted"):
            await self.turns.ask(PROMPT, ID, timeout=0)
        self.wire.reply("17\n")
        self.wire.reply("late duplicate")
        with self.assertRaisesRegex(Refused, "already submitted"):
            await self.turns.ask(PROMPT, str(uuid.uuid4()))
        self.write_grants()
        with self.assertRaisesRegex(Refused, "interrupted"):
            await self.turns.ask(PROMPT, ID)
        self.assertEqual(len(self.wire.sent), 1)

    async def test_stray_before_echo_and_edit_chain(self):
        self.wire.reply("idle")
        with self.assertRaisesRegex(Refused, "not quiet"):
            await self.turns.ask(PROMPT, ID)
        await asyncio.sleep(0.11)

        async def send(text, txn):
            self.wire.reply("backlog")
            self.wire.echo(text, txn)
            self.wire.reply("draft", target="$sent")

            def edit(event_id, target, body):
                self.turns.receive(
                    ROUTE["room"],
                    ROUTE["peer"],
                    event_id,
                    {
                        "m.relates_to": {"rel_type": "m.replace", "event_id": target},
                        "m.new_content": {"msgtype": "m.text", "body": body},
                    },
                    True,
                )

            loop = asyncio.get_running_loop()
            loop.call_later(0.08, edit, "$revision", "$reply", "intermediate")
            loop.call_later(0.14, edit, "$final", "$reply", "final")
            loop.call_later(0.16, edit, "$other", "$unrelated", "wrong")
            return "$sent"

        with patch.object(self.wire, "send", send):
            result = await self.turns.ask(PROMPT, ID)
        self.assertEqual(result["text"], "final")
        self.assertEqual(result["event_id"], "$reply")
        self.assertEqual(
            self.turns.db.execute("SELECT uncorrelated FROM peer_activity").fetchone()[
                0
            ],
            3,
        )

    async def test_late_reply_never_closes_timeout(self):
        async def send(text, txn):
            self.wire.echo(text, txn)
            return "$sent"

        with (
            patch.object(self.wire, "send", send),
            self.assertRaisesRegex(Refused, "expired"),
        ):
            await self.turns.ask(PROMPT, ID, timeout=0.02)
        self.wire.reply("late")
        with self.assertRaisesRegex(Refused, "expired"):
            await self.turns.ask(PROMPT, ID)
        new = HEADER.format("[kzzzzzzzzzz]") + "new"
        self.write_grants(PROMPT, new)
        with self.assertRaisesRegex(Refused, "unresolved"):
            await self.turns.ask(new, str(uuid.uuid4()))
        self.assertEqual(
            self.turns.db.execute("SELECT uncorrelated FROM peer_activity").fetchone()[
                0
            ],
            1,
        )
        audit = [
            json.loads(line) for line in self.grant_cli("audit").stdout.splitlines()
        ]
        self.assertEqual(
            [row["event"] for row in audit], ["awaiting_reply", "unresolved"]
        )
        self.assertEqual([row["request_id"] for row in audit], [ID, ID])

    async def test_unverified_root_interrupts_and_settlement_cannot_extend_deadline(
        self,
    ):
        async def send(text, txn):
            self.wire.echo(text, txn)
            self.wire.reply("unknown", verified=False)
            self.wire.reply("later")
            return "$sent"

        with (
            patch.object(self.wire, "send", send),
            self.assertRaisesRegex(Refused, "interrupted"),
        ):
            await self.turns.ask(PROMPT, ID)

    async def test_candidate_must_settle_before_timeout(self):
        with self.assertRaisesRegex(Refused, "expired"):
            await self.turns.ask(PROMPT, ID, timeout=0.03)

    async def test_failed_settlement_write_leaves_turn_unresolved(self):
        self.turns.db.executescript("""
            CREATE TRIGGER fail_settlement BEFORE UPDATE OF result ON turns BEGIN
                SELECT RAISE(ABORT,'synthetic write failure');
            END;
        """)
        with self.assertRaisesRegex(Refused, "interrupted"):
            await asyncio.wait_for(self.turns.ask(PROMPT, ID), 1)
        self.assertIsNone(
            self.turns.db.execute(
                "SELECT result FROM turns WHERE id=?", (ID,)
            ).fetchone()[0]
        )

    async def test_local_send_refusal_does_not_block_next_attempt(self):
        with (
            patch.object(
                self.wire, "send", AsyncMock(side_effect=NotSent("Unverified"))
            ),
            self.assertRaises(NotSent),
        ):
            await self.turns.ask(PROMPT, ID)
        self.assertEqual((await self.turns.ask(PROMPT, ID))["text"], "17")

    async def test_ghost_reply_requires_verified_bridge_session(self):
        pin = {
            "user": "@bot:example.test",
            "device": "BRIDGE",
            "ed25519": "sign",
            "curve25519": "curve",
        }
        route = dict(
            ROUTE,
            bridge_device=pin,
            members=[ROUTE["user"], ROUTE["peer"], pin["user"]],
            homeserver="https://example.test",
            device="TEST",
        )
        transport = MatrixTransport(route, self.tmp.name, "synthetic")
        self.addAsyncCleanup(transport.client.close)
        self.addCleanup(transport.client.store.database.close)
        room = nio.MatrixRoom(route["room"], route["user"], encrypted=True)
        bot = OlmDevice(
            pin["user"], pin["device"], {k: pin[k] for k in ("ed25519", "curve25519")}
        )
        olm = transport.client.olm
        olm.device_store.add(bot)
        transport.client.store.save_device_keys({bot.user_id: {bot.id: bot}})
        outbound = OutboundGroupSession()
        outbound.mark_as_shared()
        olm.create_group_session(
            pin["curve25519"],
            pin["ed25519"],
            room.room_id,
            outbound.id,
            outbound.session_key,
        )
        payload = {
            "room_id": room.room_id,
            "type": "m.room.message",
            "content": {
                "msgtype": "m.text",
                "body": "19",
                "m.relates_to": {"m.in_reply_to": {"event_id": "$sent"}},
            },
        }
        event = olm.decrypt_megolm_event(
            nio.MegolmEvent.from_dict(
                {
                    "type": "m.room.encrypted",
                    "event_id": "$ghost",
                    "sender": route["peer"],
                    "origin_server_ts": 1000,
                    "room_id": room.room_id,
                    "content": {
                        "algorithm": "m.megolm.v1.aes-sha2",
                        "ciphertext": outbound.encrypt(json.dumps(payload)),
                        "sender_key": pin["curve25519"],
                        "device_id": pin["device"],
                        "session_id": outbound.id,
                    },
                }
            )
        )
        self.assertFalse(event.verified)
        self.wire.lose_ack = True
        with self.assertRaises(Refused):
            await self.turns.ask(PROMPT, ID)
        transport.on_message(self.turns, room, event)
        self.assertIsNone(self.turns.active[ID].candidate)
        self.wire.echo(*self.wire.sent[0])
        transport.client.verify_device(bot)
        transport.on_message(self.turns, room, event)
        self.assertEqual((await self.turns.ask(PROMPT, ID, timeout=0))["text"], "19")

    async def test_offline_or_unsuitable_input_cannot_send(self):
        self.wire.offline = True
        with self.assertRaisesRegex(Refused, "Offline"):
            await self.turns.ask(PROMPT, ID)
        self.wire.offline = False
        with self.assertRaisesRegex(Refused, "grant"):
            await self.turns.ask(PROMPT + "private context", ID)
        self.assertFalse(self.wire.sent)
        self.assertEqual((await self.turns.ask(PROMPT, ID))["text"], "17")

    async def test_attachment_never_becomes_automatic_answer(self):
        self.wire.lose_ack = True
        with self.assertRaises(Refused):
            await self.turns.ask(PROMPT, ID)
        self.wire.echo(*self.wire.sent[0])
        self.wire.reply("example.txt", msgtype="m.file", target="$sent")
        self.assertEqual((await self.turns.ask(PROMPT, ID))["kind"], "owner_action")

    async def test_overlapping_turns_match_out_of_order_and_never_guess(self):
        keys = [f"[k{letter * 10}]" for letter in "abcd"]
        prompts = [
            HEADER.format(key) + f"Find prime {i}." for i, key in enumerate(keys)
        ]
        ids = [str(uuid.uuid4()) for _ in keys]
        self.write_grants(*prompts, QUESTION)
        with self.assertRaisesRegex(Refused, "keyed prompt"):
            await self.turns.ask(QUESTION, ids[0])
        sent = asyncio.Queue()

        async def send(text, txn):
            event_id = f"$sent-{prompts.index(text)}"
            self.wire.echo(text, txn, event_id)
            sent.put_nowait(event_id)
            return event_id

        tasks = []
        with patch.object(self.wire, "send", send):
            for i in range(3):
                if i:
                    if i == 1:
                        with self.assertRaisesRegex(Refused, "per minute"):
                            await self.turns.ask(prompts[i], ids[i])
                    # Simulate 60 seconds passing without waiting in the fixture.
                    with self.turns.db:
                        self.turns.db.execute("UPDATE turns SET created=created-60")
                task = asyncio.create_task(self.turns.ask(prompts[i], ids[i]))
                tasks.append(task)
                self.assertEqual(await asyncio.wait_for(sent.get(), 1), f"$sent-{i}")
            with self.assertRaisesRegex(Refused, "three turns"):
                await self.turns.ask(prompts[3], ids[3])
            self.wire.reply("ambiguous body", target="$sent-0", event_id="$ambiguous")
            self.wire.reply(keys[3] + " unused key", event_id="$unknown")
            self.wire.reply(
                keys[0] + " wrong quote", target="$sent-1", event_id="$quote"
            )
            self.wire.reply(keys[2] + " 11", event_id="$three")
            self.wire.reply("Muse: " + keys[1], event_id="$two")
            self.assertEqual((await asyncio.wait_for(tasks[2], 1))["text"], "11")
            self.turns.receive(
                ROUTE["room"],
                ROUTE["peer"],
                "$edit-two",
                {
                    "m.relates_to": {"rel_type": "m.replace", "event_id": "$two"},
                    "m.new_content": {"msgtype": "m.text", "body": "7"},
                },
                True,
            )
            second = await asyncio.wait_for(tasks[1], 1)
            self.assertEqual(
                second,
                {"kind": "text", "text": "7", "event_id": "$two", "key_echoed": True},
            )
            self.wire.reply("late unkeyed body", event_id="$late")
            self.wire.reply(keys[0] + " 5", event_id="$one")
            self.assertEqual((await asyncio.wait_for(tasks[0], 1))["text"], "5")
            with self.turns.db:
                self.turns.db.execute("UPDATE turns SET created=created-60")
                self.turns.db.execute("UPDATE peer_activity SET last_seen=0")
            later = asyncio.create_task(self.turns.ask(prompts[3], ids[3]))
            self.assertEqual(await asyncio.wait_for(sent.get(), 1), "$sent-3")
            self.wire.reply("previous turn's late tail", event_id="$stale")
            self.wire.reply("13", target="$sent-3", event_id="$four")
            result = await asyncio.wait_for(later, 1)
            self.assertEqual(result["text"], "13")
            self.assertFalse(result["key_echoed"])
        audit = [
            json.loads(line) for line in self.grant_cli("audit").stdout.splitlines()
        ]
        unmatched = [row for row in audit if row["event"] == "unmatched_reply"]
        self.assertEqual(len(unmatched), 5)
        self.assertTrue(
            all(not row["prompt"] and not row["request_id"] for row in unmatched)
        )
        with self.turns.db:
            self.turns.db.execute("UPDATE turns SET created=unixepoch()-86401")
        with self.assertRaisesRegex(Refused, "key already used"):
            await self.turns.ask(prompts[0], str(uuid.uuid4()))

    async def test_http_protocols_share_one_turn(self):
        token = "a" * 40
        app = application(self.turns, token)
        async with (
            LifespanManager(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://localhost:8080"
            ) as client,
        ):
            body = {
                "model": "muse-chat",
                "messages": [{"role": "user", "content": PROMPT}],
            }
            url = "/v1/chat/completions"
            self.assertEqual((await client.post(url, json=body)).status_code, 401)
            self.assertEqual((await client.post("/mcp", json={})).status_code, 401)
            client.headers.update(
                {"Authorization": "Bearer " + token, "Idempotency-Key": ID}
            )
            for invalid in [
                dict(body, stream=True),
                dict(body, messages=body["messages"] * 2),
                dict(body, tools=[]),
            ]:
                self.assertEqual(
                    (await client.post(url, json=invalid)).status_code, 400
                )
            self.assertEqual(
                (await client.post(url, json=body)).json()["choices"][0]["message"][
                    "content"
                ],
                "17",
            )
            response = await client.post(
                "/mcp",
                headers={"Accept": "application/json, text/event-stream"},
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "ask_public",
                        "arguments": {"prompt": PROMPT, "request_id": ID},
                    },
                },
            )
            self.assertEqual(
                json.loads(response.json()["result"]["content"][0]["text"])["text"],
                "17",
            )
            self.assertEqual(len(self.wire.sent), 1)
