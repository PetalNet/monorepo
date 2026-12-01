import asyncio
import json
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

from matrix_transport import MatrixTransport
from server import application
from turns import NotSent, Refused, Turns, digest

ROUTE = {
    "room": "!p:example.test",
    "peer": "@muse:example.test",
    "user": "@adapter:example.test",
}
PROMPT = "Name  a prime.\n"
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
        asyncio.get_running_loop().call_soon(self.reply, "17")
        return "$sent"

    def reply(
        self,
        body,
        *,
        room=ROUTE["room"],
        sender=ROUTE["peer"],
        target="$sent",
        verified=True,
        msgtype="m.text",
    ):
        self.turns.receive(
            room,
            sender,
            "$reply",
            {
                "msgtype": msgtype,
                "body": body,
                "m.relates_to": {"m.in_reply_to": {"event_id": target}},
            },
            verified,
        )


class AdapterTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.wire = Wire()
        self.grants = {digest(PROMPT): int(time.time()) + 600}
        self.open()

    def open(self):
        self.turns = self.wire.turns = Turns(
            Path(self.tmp.name) / "test.db", ROUTE, self.grants, self.wire
        )
        self.addCleanup(self.turns.db.close)

    async def test_lost_ack_restart_and_duplicates(self):
        self.wire.lose_ack = True
        with self.assertRaisesRegex(Refused, "uncertain"):
            await self.turns.ask(PROMPT, ID)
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
        with self.assertRaisesRegex(Refused, "No correlated reply"):
            await self.turns.ask(PROMPT, ID, timeout=0)
        self.wire.reply("17\n")
        self.wire.reply("late duplicate")
        with self.assertRaisesRegex(Refused, "already submitted"):
            await self.turns.ask(PROMPT, str(uuid.uuid4()))
        self.grants.clear()
        self.assertEqual((await self.turns.ask(PROMPT, ID))["text"], "17\n")
        self.assertEqual(len(self.wire.sent), 1)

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
        self.turns.ack(self.wire.sent[0][1], PROMPT, "$sent")
        transport.on_message(self.turns, room, event)
        with self.assertRaisesRegex(Refused, "No correlated reply"):
            await self.turns.ask(PROMPT, ID, timeout=0)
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
        self.turns.ack(self.wire.sent[0][1], PROMPT, "$sent")
        self.wire.reply("example.txt", msgtype="m.file")
        self.assertEqual((await self.turns.ask(PROMPT, ID))["kind"], "owner_action")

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
