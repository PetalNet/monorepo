import json
import os
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal

State = Literal["open", "ending", "merged", "archived"]
TIERS = ("personal", "room", "guest")
LEAST_PRIVILEGED = "guest"


@dataclass
class Exchange:
    n: int
    heard: str
    said: str
    asks: list[str] = field(default_factory=list)
    commitments: list[str] = field(default_factory=list)
    heard_before_cutoff: str | None = None
    soft: str = "none"
    # A relay that came after the cut-off starts a new soft merge of the exchange, under a new key.
    soft_round: int = 0


@dataclass
class Conversation:
    id: str
    channel: str
    tier: str
    client_ref: str | None
    opened_at: float
    lab_access: bool = False
    # Main's Amp thread when the call opened, and the head's own thread.
    parent_session: str | None = None
    session_id: str | None = None
    state: State = "open"
    end_reason: str | None = None
    ended_at: float | None = None
    summary: str | None = None
    delivery: str | None = None
    delivered: bool = False
    # The hard merge in flight ("full", or "stub" after matrix-channel refused the full text for good), and that refusal.
    hard: str | None = None
    hard_refusal: str | None = None
    exchanges: list[Exchange] = field(default_factory=list)

    def exchange(self, n: int) -> Exchange | None:
        return next((x for x in self.exchanges if x.n == n), None)


def apply(conv: Conversation | None, record: dict) -> Conversation:
    kind = record["kind"]
    if kind == "opened":
        return Conversation(id=record["id"], channel=record["channel"], tier=record["tier"],
                            client_ref=record.get("client_ref"), opened_at=record["at"],
                            parent_session=record.get("parent_session"), lab_access=record.get("lab_access", False))
    assert conv is not None, "a journal starts with its opened record"
    if kind == "session":
        conv.session_id = record["session_id"]
    elif kind == "exchange":
        conv.exchanges.append(Exchange(n=record["n"], heard=record["heard"], said=record["said"],
                                       asks=record.get("asks", []), commitments=record.get("commitments", [])))
    elif kind == "late_relay":
        if (exchange := conv.exchange(record["n"])) is not None:
            exchange.asks += record.get("asks", [])
            exchange.commitments += record.get("commitments", [])
            if exchange.soft in ("sending", "merged"):
                exchange.soft, exchange.soft_round = "none", exchange.soft_round + 1
    elif kind == "interrupted":
        if (exchange := conv.exchange(record["n"])) is not None:
            exchange.heard_before_cutoff = record["heard_text"]
    elif kind in ("soft_sending", "soft_merged", "soft_refused"):
        if (exchange := conv.exchange(record["n"])) is not None and record.get("round", 0) == exchange.soft_round:
            exchange.soft = kind.removeprefix("soft_")
    elif kind == "ending":
        conv.state, conv.end_reason, conv.ended_at = "ending", record["reason"], record["at"]
    elif kind == "hard_sending":
        conv.hard = "stub" if record.get("stub") else "full"
    elif kind == "hard_refused":
        conv.hard_refusal = record["error"]
    elif kind == "summary":
        conv.summary = record["text"]
    elif kind == "merged":
        conv.state, conv.delivery, conv.delivered = "merged", record["delivery"], True
    elif kind == "undeliverable":
        conv.state, conv.delivery, conv.delivered = "archived", record["delivery"], False
    elif kind == "archived":
        conv.state = "archived"
    return conv


class Journal:
    def __init__(self, path: Path):
        self.path = path

    def append(self, conv: Conversation | None, **record) -> Conversation:
        line = json.dumps(record, ensure_ascii=False, default=asdict) + "\n"
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, line.encode())
            os.fsync(fd)
        finally:
            os.close(fd)
        return apply(conv, json.loads(line))

    def load(self) -> Conversation | None:
        conv, good = None, 0
        with open(self.path, "rb") as lines:
            for line in lines:
                try:
                    record = json.loads(line)
                except ValueError:
                    break
                conv, good = apply(conv, record), good + len(line)
        self._drop_torn_last_line(good)
        return conv

    def _drop_torn_last_line(self, complete_bytes: int) -> None:
        """A crash mid-write leaves half a line; the next record has to start on a line of its own."""
        if complete_bytes < self.path.stat().st_size:
            os.truncate(self.path, complete_bytes)
