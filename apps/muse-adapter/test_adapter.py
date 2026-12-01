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
        self.assertNotEqual(self.grant_cli("grant", prompt=PROMPT).returncode, 0)
        (self.root / "private-markers.txt").write_text(
            "Avery\nnode42\nExample University\nProjectx\n"
        )
        for prompt in (
            "send to synthetic@example.test",
            "call +1 (555) 010-1234",
            "call five five five one two three four",
            "ask avery",
            "ask avéry",
            "ask a v e r y",
            "ask AveryJones",
            "what about Alex Smith?",
            "what about ALEX SMITH?",
            "what about José García?",
            "what about McDonald Smith?",
            "ask Dr. Doe",
            "student ID AB-23",
            "student record 12345678",
            "ask example UNIVERSITY",
            "ping node42",
            "ping node.corp.test",
            "ping node[.]corp.test",
            "ping 192.0.2.5",
            "ping 2001:db8::5",
            "ask about ＰＲＯＪＥＣＴＸ",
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
        self.assertEqual(self.grant_cli("audit").stdout, "")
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
        entries = [json.loads(line) for line in audit.stdout.splitlines()]
        self.assertEqual(
            [row["event"] for row in entries], ["granted", "awaiting_reply", "text"]
        )
        self.assertEqual([row["prompt"] for row in entries], [wire_prompt] * 3)
        self.assertEqual(entries[0]["expires"] - entries[0]["at"], 86400)
        self.assertEqual(entries[1]["grant_seq"], entries[0]["seq"])
        self.assertEqual(entries[-1]["request_id"], ID)
        self.assertNotIn("reply", entries[-1])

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
