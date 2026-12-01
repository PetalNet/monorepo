import asyncio
import contextlib
from urllib.parse import urlsplit

import nio

from turns import Refused


class MatrixTransport:
    def __init__(self, route, store, token):
        if not route["room"].startswith("!") or route["peer"] == route["user"]:
            raise ValueError("Expected a pinned room ID and distinct peer")
        if urlsplit(route["homeserver"]).scheme != "https":
            raise ValueError("Homeserver HTTPS is required")
        self.route = route
        self.client = nio.AsyncClient(
            route["homeserver"],
            route["user"],
            device_id=route["device"],
            store_path=str(store),
            config=nio.AsyncClientConfig(max_timeouts=0, max_limit_exceeded=0),
        )
        self.client.restore_login(route["user"], route["device"], token)

    @contextlib.asynccontextmanager
    async def running(self, turns):
        db = turns.db
        db.execute(
            "CREATE TABLE IF NOT EXISTS cursor(id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL)"
        )
        previous = db.execute("SELECT token FROM cursor").fetchone()

        def on_message(room, event):
            turns.receive(
                room.room_id,
                event.sender,
                event.event_id,
                event.source["content"],
                event.decrypted and event.verified,
                event.transaction_id,
            )

        def checkpoint(response):
            with db:
                db.execute(
                    "INSERT OR REPLACE INTO cursor VALUES (1,?)", (response.next_batch,)
                )

        self.client.add_event_callback(on_message, nio.RoomMessage)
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
                    sync_filter={"room": {"rooms": [self.route["room"]]}},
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
        members = await self.client.joined_members(room.room_id)
        if not isinstance(members, nio.JoinedMembersResponse) or {
            m.user_id for m in members.members
        } != set(self.route["members"]):
            raise Refused("Room membership differs from the pin")

    async def send(self, text, txn):
        result = await self.client.room_send(
            self.route["room"],
            "m.room.message",
            {"msgtype": "m.text", "body": text},
            tx_id=txn,
        )
        if not isinstance(result, nio.RoomSendResponse):
            raise OSError("No delivery acknowledgement")
        return result.event_id
