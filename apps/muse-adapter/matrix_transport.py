import asyncio
import contextlib
from functools import partial
from urllib.parse import urlsplit

import nio

from turns import NotSent, Refused


class MatrixTransport:
    def __init__(self, route, store, token):
        if not route["room"].startswith("!") or route["peer"] == route["user"]:
            raise ValueError("Expected a pinned room ID and distinct peer")
        if urlsplit(route["homeserver"]).scheme != "https":
            raise ValueError("Homeserver HTTPS is required")
        if route["bridge_device"]["user"] not in route["members"]:
            raise ValueError("Bridge bot must be a pinned member")
        self.route = route
        self.client = nio.AsyncClient(
            route["homeserver"],
            route["user"],
            device_id=route["device"],
            store_path=str(store),
            config=nio.AsyncClientConfig(max_timeouts=0, max_limit_exceeded=0),
        )
        self.client.restore_login(route["user"], route["device"], token)

    def trusted_bridge(self):
        pin = self.route["bridge_device"]
        device = self.client.device_store[pin["user"]].get(pin["device"])
        return bool(
            device
            and not device.deleted
            and device.ed25519 == pin["ed25519"]
            and device.curve25519 == pin["curve25519"]
            and self.client.olm.is_device_verified(device)
        )

    def on_message(self, turns, room, event):
        if room.room_id != self.route["room"]:
            return
        if isinstance(event, nio.RedactionEvent):
            if event.redacts in turns.seen:
                turns.active = None
            return
        verified = False
        if event.decrypted and event.sender == self.route["peer"]:
            # The Matrix sender is a ghost; the Megolm session belongs to the bridge bot.
            pin = self.route["bridge_device"]
            session = self.client.olm.inbound_group_store.get(
                room.room_id, event.sender_key, event.session_id
            )
            verified = bool(
                session
                and event.sender_key == pin["curve25519"]
                and self.trusted_bridge()
                and not session.forwarding_chain
                and session.ed25519 == pin["ed25519"]
            )
        elif event.decrypted:
            verified = event.verified
        turns.receive(
            room.room_id,
            event.sender,
            event.event_id,
            event.source["content"],
            verified,
            event.transaction_id,
        )

    @contextlib.asynccontextmanager
    async def running(self, turns):
        db = turns.db
        db.execute(
            "CREATE TABLE IF NOT EXISTS cursor(id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL)"
        )
        previous = db.execute("SELECT token FROM cursor").fetchone()

        def checkpoint(response):
            joined = response.rooms.join.get(self.route["room"])
            if joined and joined.timeline.limited:
                turns.active = None
            with db:
                db.execute(
                    "INSERT OR REPLACE INTO cursor VALUES (1,?)", (response.next_batch,)
                )

        self.client.add_event_callback(
            partial(self.on_message, turns),
            (nio.RoomMessage, nio.MegolmEvent, nio.RedactionEvent, nio.RedactedEvent),
        )
        self.client.add_response_callback(checkpoint, nio.SyncResponse)
        try:
            identity = await self.client.whoami()
            if not isinstance(identity, nio.WhoamiResponse) or (
                identity.user_id,
                identity.device_id,
            ) != (self.route["user"], self.route["device"]):
                raise Refused("Session does not match the pinned account and device")
            task = asyncio.create_task(
                self.client.sync_forever(
                    timeout=10000,
                    since=previous[0] if previous else None,
                    full_state=True,
                    sync_filter={
                        "room": {
                            "rooms": [self.route["room"]],
                            "timeline": {"limit": 100},
                        }
                    },
                    set_presence="offline",
                )
            )
            try:
                yield
            finally:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        finally:
            await self.client.close()

    async def check(self):
        room = self.client.rooms.get(self.route["room"])
        if not room or not room.encrypted:
            raise Refused("Pinned encrypted room is unavailable")
        if not self.client.olm or not self.trusted_bridge():
            raise Refused("Pinned bridge device is unavailable or unverified")
        members = await self.client.joined_members(room.room_id)
        if not isinstance(members, nio.JoinedMembersResponse) or {
            m.user_id for m in members.members
        } != set(self.route["members"]):
            raise Refused("Room membership differs from the pin")

    async def send(self, text, txn):
        try:
            result = await self.client.room_send(
                self.route["room"],
                "m.room.message",
                {"msgtype": "m.text", "body": text},
                tx_id=txn,
            )
        except nio.OlmUnverifiedDeviceError:
            raise NotSent(
                "Message not sent; verify the intended recipient devices"
            ) from None
        if not isinstance(result, nio.RoomSendResponse):
            raise OSError("No delivery acknowledgement")
        return result.event_id
