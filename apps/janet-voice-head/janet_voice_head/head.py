import json
import logging
import subprocess
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from . import amp_plugin, call_tools, lab_tools, prompts
from .conversation import Conversation, Journal
from .merge import Main, MainError, MainRefused
from .render import fallback_summary, hard_text, soft_text, stub_text
from .session import AmpSession, SessionError, UnspokenText, session_env
from .speech import Relay, SpeechStream

log = logging.getLogger("janet-voice-head")
NO_ANSWER = "Sorry, I could not answer that."
RELAYED = "Okay, I will pass that to main Janet."
ASK_TO_CONTINUE = "Could you say a little more?"
IDLE_TIMEOUT = "idle_timeout"
Emit = Callable[[str, dict], None]


class _CutBeforeSent(Exception):
    """The speaker cut in while a turn was still waiting to be sent: like an early cut, nothing is asked or journaled."""


def _wait_unless_cut(live: "Live", wait: Callable[[float], bool], timeout: float) -> bool:
    """`wait(timeout)`, given up as soon as the speaker cuts in, so the turn ends at once and the next one is not refused."""
    deadline = time.monotonic() + timeout
    while not wait(min(0.05, max(0.0, deadline - time.monotonic()))):
        if live.cut_off is not None:
            raise _CutBeforeSent
        if time.monotonic() >= deadline:
            return False
    return True


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


@dataclass
class Config:
    state_dir: Path
    main: Main
    # The command that starts Amp. Put a memory cap in front of it.
    amp: list[str] = field(default_factory=lambda: ["amp"])
    model: str = "anthropic/claude-sonnet-5-5"
    cold_model: str = "anthropic/claude-haiku-5-5"
    effort: str = "low"
    soft_merge: str = "asks"
    idle_timeout_s: float = 120
    ready_timeout_s: float = 30
    turn_timeout_s: float = 60
    max_open: int = 2
    warm_up: bool = True
    # A first turn that has to wait for a cold head says one short line after this many seconds. 0 turns it off.
    bridge_after_s: float = 1.0
    bridge_phrases: list[str] = field(default_factory=lambda: ["Mm, one sec.", "Let me think.", "Hang on a sec."])
    # How much of the end of main's thread (markdown characters) a personal head carries, and how long reading it may take.
    context_chars: int = 60000
    context_timeout_s: float = 20
    unmerged_channels: list[str] = field(default_factory=list)
    # Public web tools from amp_plugin.WEB_TOOLS. Guests never get them; the lab MCP server is gated separately.
    web_tools: list[str] = field(default_factory=list)
    lab_token_file: str = ""
    tts_unload_command: list[str] = field(default_factory=list)


def _set_event() -> threading.Event:
    event = threading.Event()
    event.set()
    return event


@dataclass
class Live:
    conv: Conversation
    journal: Journal
    session: AmpSession | None = None
    # Main's recent thread for a personal head: set once read (None if it could not be), sent with the head's first message.
    context: str | None = None
    context_ready: threading.Event = field(default_factory=lambda: _set_event())
    context_sent: bool = False
    last_activity: float = field(default_factory=time.monotonic)
    in_turn: bool = False
    cut_off: str | None = None
    lock: threading.RLock = field(default_factory=threading.RLock)
    turn_lock: threading.Lock = field(default_factory=threading.Lock)
    end_lock: threading.Lock = field(default_factory=threading.Lock)
    merge_lock: threading.RLock = field(default_factory=threading.RLock)
    # Clear while a personal head's warm-up call is running; the speaker's first turn waits for it.
    warm: threading.Event = field(default_factory=lambda: _set_event())
    # True once the head has answered anything, the warm-up included. Until then its first word is slow.
    answered: bool = False
    # A turn has arrived and is waiting for the warm-up or running; a second one is refused at once.
    turn_pending: bool = False
    timing_turn: int = 0
    # A barge-in that arrived while that turn was still waiting.
    early_cut: str | None = None
    # Relays a cut-off turn wrote after the cut, by exchange number, until that exchange is journaled.
    late_relays: dict[int, Relay] = field(default_factory=dict)
    ending: threading.Event = field(default_factory=threading.Event)

    def record(self, **fields) -> None:
        with self.lock:
            self.conv = self.journal.append(self.conv, at=time.time(), **fields)


class Head:
    def __init__(self, config: Config, session_factory=AmpSession):
        self.config, self._session_factory = config, session_factory
        self._lives: dict[str, Live] = {}
        self._by_ref: dict[str, str] = {}
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._tts_release_pending = False
        self._journals = config.state_dir / "conversations"
        self._journals.mkdir(parents=True, exist_ok=True)
        self._settings = self._write_settings()
        self._install_modes()
        self._recover()
        threading.Thread(target=self._upkeep_loop, daemon=True).start()

    def open(self, channel: str, tier: str, client_ref: str | None, lab_access: bool = False) -> str:
        with self._lock:
            if client_ref and client_ref in self._by_ref:
                previous = self._lives[self._by_ref[client_ref]].conv
                if (previous.lab_access, previous.tier, previous.channel) != (lab_access, tier, channel):
                    raise ApiError(403, "client_ref belongs to another caller class")
                return previous.id
            if sum(live.conv.state == "open" for live in self._lives.values()) >= self.config.max_open:
                raise ApiError(429, "too many open conversations")
            if lab_access and tier != "personal":
                raise ApiError(400, "lab access requires a personal head")
            conv_id = uuid.uuid4().hex[:12]
            journal = Journal(self._journals / f"{conv_id}.jsonl")
            personal = tier == "personal"
            try:
                parent = self.config.main.thread() if personal else None
            except MainError as error:
                raise ApiError(503, f"cannot find main's thread: {error}") from error
            conv = journal.append(None, kind="opened", at=time.time(), id=conv_id, channel=channel, tier=tier,
                                  client_ref=client_ref, parent_session=parent, lab_access=lab_access)
            live = Live(conv, journal)
            try:
                live.session = self._session_factory(self.config.amp, str(self._mode_dir(conv)), session_env(settings_file=str(self._settings)),
                                                     self._web_tools(conv), **({"lab": True} if lab_access else {}))
            except (OSError, ValueError) as error:
                live.record(kind="ending", reason="session_failed_to_start")
                raise ApiError(503, f"the head session did not start: {error}") from error
            else:
                live.session.abandoned_observer = lambda n, text: self._late_relay(live, n, text)
            finally:
                self._lives[conv_id] = live
                if live.conv.state != "open":
                    self._tts_release_pending = True
            if client_ref:
                self._by_ref[client_ref] = conv_id
        if personal:
            live.context_ready.clear()
            threading.Thread(target=self._read_context, args=(live,), daemon=True).start()
        if personal and self.config.warm_up:
            live.warm.clear()
            threading.Thread(target=self._warm_up, args=(live,), daemon=True).start()
        return conv_id

    def turn(self, conv_id: str, text: str, emit: Emit, *, allow_silence: bool = False) -> None:
        live = self._open_live(conv_id)
        arrived = time.monotonic()
        arrived_at = time.time()
        spoken, emit_lock, bridge_ms = threading.Event(), threading.Lock(), []
        # A cold head takes seconds to its first word. Until then one short line keeps the speaker from sitting in silence.
        # Never on a turn that starts warm, and at most once, and never after the real reply has begun.
        cold = (self.config.bridge_after_s > 0 and self.config.bridge_phrases and live.conv.tier == "personal"
                and not live.answered and not live.conv.exchanges)

        def bridge() -> None:
            with emit_lock:
                if spoken.is_set():
                    return
                phrase = self.config.bridge_phrases[int.from_bytes(live.conv.id.encode()[:2], "big") % len(self.config.bridge_phrases)]
                try:
                    emit("sentence", {"text": phrase, "bridge": True, "conversation_id": conv_id, "turn": turn_number})
                    bridge_ms.append(_ms(arrived))
                except OSError:
                    pass

        with live.lock:
            if live.turn_pending:
                raise ApiError(409, "a turn is already in flight; interrupt it first")
            live.turn_pending, live.early_cut = True, None
            live.timing_turn += 1
            turn_number = live.timing_turn
        timer = threading.Timer(self.config.bridge_after_s, bridge)
        timer.daemon = True
        if cold and not allow_silence:
            timer.start()
        try:
            live.warm.wait(self.config.ready_timeout_s + self.config.turn_timeout_s)
            if not live.turn_lock.acquire(blocking=False):
                raise ApiError(409, "a turn is already in flight; interrupt it first")
            if live.conv.state != "open":
                live.turn_lock.release()
                raise ApiError(409, "the conversation has ended")
        except ApiError:
            timer.cancel()
            live.turn_pending = False
            raise
        started = time.monotonic()
        session = live.session

        usage = {}

        def observe(event: str, fields: dict, stamp: float | None = None, at: float | None = None) -> None:
            if event == "model_first_token":
                latency["first_token"] = round(((time.monotonic() if stamp is None else stamp) - started) * 1000)
            if event == "model_usage":
                usage.clear()
                usage.update(fields["usage"])
            log.info("%s", json.dumps({"event": event, "conversation_id": conv_id, "turn": turn_number,
                                     "at": time.time() if at is None else at,
                                     "elapsed_ms": round(((time.monotonic() if stamp is None else stamp) - arrived) * 1000),
                                     **fields}))

        session.timing_observer = observe
        session.call_control.timing_observer = observe
        observe("head_request", {}, arrived, arrived_at)
        latency: dict[str, int | None] = {"first_token": None, "first_sentence": None, "total": None}
        client_connected = True
        said: list[str] = []

        def say(sentence: str) -> None:
            nonlocal client_connected
            said.append(sentence)
            with emit_lock:
                spoken.set()
                if latency["first_sentence"] is None:
                    latency["first_sentence"] = _ms(started)
                    observe("head_first_sentence", {})
                if client_connected:
                    try:
                        emit("sentence", {"text": sentence, "conversation_id": conv_id, "turn": turn_number})
                    except OSError:
                        client_connected = False
                        live.session.call_control.interrupt()
                        live.session.interrupt()

        try:
            with live.lock:
                live.in_turn, live.cut_off, live.last_activity = True, None, time.monotonic()
                number = len(live.conv.exchanges) + 1
                previous_cut = live.conv.exchanges[-1].heard_before_cutoff if live.conv.exchanges else None
            stream, end, hangup, session = SpeechStream(), False, False, live.session
            cut_before_sent = False
            if live.early_cut is not None:
                pass  # the speaker cut in while this turn was still waiting: nothing is asked of the model
            else:
                pending_speech: list[str] = []
                try:
                    session.wait_ready(self.config.ready_timeout_s)
                    if not _wait_unless_cut(live, session.wait_idle, self.config.turn_timeout_s):
                        raise SessionError("an interrupted turn never ended")
                    closing_answer = session.call_control.begin_turn()
                    # Hold a closing answer until the model decides whether to end: only the tool's goodbye is spoken then.
                    speak = pending_speech.append if closing_answer else say
                    latency["spawn_wait"] = _ms(started)
                    personal = live.conv.tier == "personal"
                    stream = SpeechStream()
                    speaking = True
                    prompt = prompts.turn_prompt(text, personal=personal, cut_off=previous_cut)
                    carries_context = personal and not live.context_sent
                    if carries_context:
                        # No warm-up carried main's context: this first turn does.
                        _wait_unless_cut(live, live.context_ready.wait, self.config.context_timeout_s + 1)
                        prompt = prompts.context_note(live.context) + "\n" + prompt
                    # A barge-in during either wait above found nothing to cut off yet, so it is honoured here. Checked under
                    # the lock, so a later interrupt finds the turn sent and cuts it.
                    with live.lock:
                        if live.cut_off is not None:
                            raise _CutBeforeSent
                        deltas = session.turn(prompt, self.config.turn_timeout_s, number)
                    live.context_sent = live.context_sent or carries_context
                    for delta in deltas:
                        speaking = not isinstance(delta, UnspokenText)
                        for sentence in stream.feed(delta.text if isinstance(delta, UnspokenText) else delta):
                            if speaking:
                                speak(sentence)
                    for sentence in stream.finish():
                        if speaking:
                            speak(sentence)
                    live.answered = True
                except _CutBeforeSent:
                    cut_before_sent = True
                    session.call_control.finish_turn(False)
                except SessionError as error:
                    log.warning("conversation %s: %s", conv_id, error)
                    end = True
            if live.early_cut is None and not cut_before_sent:
                with live.lock:
                    late = live.late_relays.pop(number, Relay())
                    relay = Relay(stream.relay.asks + late.asks, stream.relay.commitments + late.commitments)
                    question, hangup = session.call_control.finish_turn(
                        not end and client_connected and live.cut_off is None and not live.ending.is_set())
                    if not hangup and live.cut_off is None:
                        for sentence in pending_speech:
                            say(sentence)
                    if question or hangup:
                        closing = call_tools.QUESTION if question else call_tools.GOODBYE
                        say(closing)
                        end = hangup and client_connected and live.cut_off is None
                    if latency["first_sentence"] is None and live.cut_off is None and not live.ending.is_set():
                        if end:
                            say(NO_ANSWER)
                        elif relay:
                            say(RELAYED)
                        elif not allow_silence:
                            say(ASK_TO_CONTINUE)
                    live.record(kind="exchange", n=number, heard=text, said=" ".join(said), asks=relay.asks, commitments=relay.commitments)
                    if live.cut_off is not None:
                        live.record(kind="interrupted", n=number, heard_text=live.cut_off)
                    live.in_turn = False
                self._note_session(live)
                if self._merges(live) and live.conv.tier == "personal" and (relay or self.config.soft_merge == "every"):
                    threading.Thread(target=self._soft_merge, args=(live, number), daemon=True).start()
            with live.lock:
                live.in_turn, live.last_activity = False, time.monotonic()
            latency["total"] = _ms(started)
            timer.cancel()
            with live.lock, emit_lock:
                spoken.set()
                if bridge_ms:
                    latency["bridge"] = bridge_ms[0]
                if client_connected:
                    try:
                        end = end and (not hangup or session.call_control.end_requested)
                        emit("done", {"end_conversation": end, "latency_ms": latency, "conversation_id": conv_id, "turn": turn_number})
                        observe("head_done_sent", {"end_conversation": end})
                    except OSError:
                        pass
        finally:
            timing = {"latency_ms": latency, "request_total_ms": _ms(arrived), "usage": usage}
            observe("head_turn_finished", timing)
            session.timing_observer = None
            session.call_control.timing_observer = None
            if live.in_turn:
                live.session.call_control.interrupt()
            timer.cancel()
            live.turn_pending = False
            live.in_turn = False
            live.turn_lock.release()

    def interrupt(self, conv_id: str, heard_text: str) -> None:
        live = self._open_live(conv_id)
        with live.lock:
            live.session.call_control.interrupt()
            if live.in_turn:
                live.cut_off = heard_text
                live.session.interrupt()
            elif live.turn_pending:
                live.early_cut = heard_text
            elif live.conv.exchanges:
                live.record(kind="interrupted", n=live.conv.exchanges[-1].n, heard_text=heard_text)
            live.last_activity = time.monotonic()

    def end(self, conv_id: str, reason: str) -> dict:
        live = self._live(conv_id)
        with live.end_lock:
            if live.conv.state == "open":
                live.ending.set()
                self._tts_release_pending = True
                self._release_tts()
                if live.session is not None:
                    live.session.interrupt()
                with live.turn_lock:
                    live.record(kind="ending", reason=reason)
                    self._summarize(live, reason)
                    if live.session is not None:
                        self._note_session(live)
                        live.session.close()
            try:
                self._merge(live)
            except MainError as error:
                log.warning("conversation %s: hard merge waits: %s", conv_id, error)
                raise ApiError(503, "main is unreachable; the merge is retried until it lands") from error
        return {"merged": live.conv.delivered, "delivery": live.conv.delivery}

    def close(self) -> None:
        self._stop.set()
        for live in list(self._lives.values()):
            live.ending.set()
            if live.session is not None:
                live.session.close()
        self._tts_release_pending = True
        self._release_tts()

    def call_status(self) -> dict:
        with self._lock:
            return {"active_calls": sum(live.conv.state == "open" and not live.ending.is_set()
                                        for live in self._lives.values())}

    def _release_tts(self) -> None:
        if not self._tts_release_pending or not self.config.tts_unload_command:
            return
        # Opening a call and releasing its GPU must not race. Busy TTS is retried by upkeep.
        with self._lock:
            if any(live.conv.state == "open" and not live.ending.is_set() for live in self._lives.values()):
                return
            try:
                result = subprocess.run(self.config.tts_unload_command, timeout=5,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if result.returncode == 0:
                    self._tts_release_pending = False
                    log.info("last call ended; TTS unloaded")
            except (OSError, subprocess.TimeoutExpired):
                log.warning("TTS unload unavailable; will retry")

    def _live(self, conv_id: str) -> Live:
        live = self._lives.get(conv_id)
        if live is None:
            raise ApiError(404, "no such conversation")
        return live

    def _open_live(self, conv_id: str) -> Live:
        live = self._live(conv_id)
        if live.conv.state != "open":
            raise ApiError(409, "the conversation has ended")
        return live

    def _merges(self, live: Live) -> bool:
        return live.conv.channel not in self.config.unmerged_channels

    def _mode_dir(self, conv: Conversation) -> Path:
        """The directory a session runs in; its .amp/plugins defines the tier's agent mode."""
        if conv.tier != "personal":
            return self.config.state_dir / "cold"
        return self.config.state_dir / ("lab" if conv.lab_access else "personal")

    def _web_tools(self, conv: Conversation) -> tuple[str, ...]:
        return tuple(self.config.web_tools) if conv.tier == "personal" else ()

    def _write_settings(self) -> Path:
        """Amp settings for head sessions only: no updates, no MCP servers or skills beyond what a session passes."""
        path = self.config.state_dir / "amp-settings.json"
        path.write_text(json.dumps({"amp.updates.mode": "disabled", "amp.mcpServers": {},
                                    "amp.skills.disableClaudeCodeSkills": True, "amp.skills.disableGlobalAgentsSkills": True}))
        return path

    def _install_modes(self) -> None:
        web = tuple(self.config.web_tools)
        call = call_tools.NAMES
        modes = {
            "cold": {"model": self.config.cold_model, "instructions": prompts.COLD_PROFILE, "tools": call},
            "personal": {"model": self.config.model, "instructions": prompts.personal_profile(web), "tools": (*call, *web)},
            "lab": {"model": self.config.model, "instructions": prompts.lab_profile(web), "tools": (*call, *lab_tools.NAMES, *web)},
        }
        for name, mode in modes.items():
            amp_plugin.install(self.config.state_dir / name, effort=self.config.effort, **mode)

    def _read_context(self, live: Live) -> None:
        try:
            live.context = self.config.main.context(self.config.context_chars, self.config.context_timeout_s)
        except MainError as error:
            log.warning("conversation %s: no context snapshot: %s", live.conv.id, error)
        finally:
            live.context_ready.set()

    def _warm_up(self, live: Live) -> None:
        """A personal head's first call carries main's context and starts Amp, and takes seconds. Making it while the speaker is still talking hides that wait."""
        try:
            live.session.wait_ready(self.config.ready_timeout_s)
            live.context_ready.wait(self.config.context_timeout_s + 1)
            with live.turn_lock:
                if live.conv.state != "open" or live.ending.is_set():
                    return
                live.context_sent = True
                for _ in live.session.turn(prompts.warm_up(live.context), self.config.turn_timeout_s):
                    pass
                live.answered = True
        except SessionError as error:
            log.warning("conversation %s: warm-up: %s", live.conv.id, error)
        finally:
            live.warm.set()

    def _note_session(self, live: Live) -> None:
        """Records the head's Amp thread id once Amp has reported it, at its first turn."""
        session = live.session
        with live.lock:
            if session.session_id and live.conv.session_id is None:
                live.record(kind="session", session_id=session.session_id)

    def _summarize(self, live: Live, reason: str) -> None:
        if reason == IDLE_TIMEOUT or len(live.conv.exchanges) < 2 or live.session is None or live.session.failure:
            return
        stream = SpeechStream()
        try:
            for delta in live.session.turn(prompts.SUMMARY, self.config.turn_timeout_s):
                stream.feed(delta.text if isinstance(delta, UnspokenText) else delta)
        except SessionError as error:
            log.warning("conversation %s: no summary: %s", live.conv.id, error)
            return
        if stream.spoken:
            live.record(kind="summary", text=stream.spoken)

    def _late_relay(self, live: Live, number: int, text: str) -> None:
        """A cut-off turn went on to write a relay block. Its ask is the model's, and the model remembers making it, so it
        joins that exchange and reaches main like any other."""
        stream = SpeechStream()
        stream.feed(text)
        stream.finish()
        relay = stream.relay
        if not relay:
            return
        with live.lock:
            if live.conv.exchange(number) is None:
                # The turn has not journaled its exchange yet; it takes these along when it does.
                stash = live.late_relays.setdefault(number, Relay())
                stash.asks += relay.asks
                stash.commitments += relay.commitments
                return
            if live.conv.state not in ("open", "ending"):
                log.warning("conversation %s: a relay from cut-off exchange %d came after the hard merge", live.conv.id, number)
                return
            live.record(kind="late_relay", n=number, asks=relay.asks, commitments=relay.commitments)
        if self._merges(live) and live.conv.tier == "personal" and live.conv.state == "open":
            threading.Thread(target=self._soft_merge, args=(live, number), daemon=True).start()

    def _deliver(self, kind: str, key: str, text: str, conv: Conversation) -> str:
        """matrix-channel drops a key it accepted before, so sending again after any failure delivers at most once."""
        return "injected: " + self.config.main.inject(kind, text, key, {"conversation": conv.id, "tier": conv.tier})

    def _soft_merge(self, live: Live, number: int, settling: bool = False) -> None:
        with live.merge_lock:
            exchange = live.conv.exchange(number)
            if exchange is None or exchange.soft == "merged" or (live.conv.state != "open" and not settling):
                return
            soft_round = exchange.soft_round
            key = f"voice-soft:{live.conv.id}:{number}" + (f":{soft_round}" if soft_round else "")
            if exchange.soft != "sending":
                live.record(kind="soft_sending", n=number, round=soft_round)
            try:
                delivery = self._deliver("call-ask", key, soft_text(live.conv, exchange, key, live.journal.path), live.conv)
            except MainRefused as error:
                log.error("conversation %s: matrix-channel refused soft merge %d for good: %s", live.conv.id, number, error)
                live.record(kind="soft_refused", n=number, round=soft_round, error=str(error))
                return
            except MainError as error:
                log.warning("conversation %s: soft merge %d waits: %s", live.conv.id, number, error)
                return
            live.record(kind="soft_merged", n=number, round=soft_round, delivery=delivery)

    def _merge(self, live: Live) -> None:
        with live.merge_lock:
            if live.conv.state == "ending":
                if not live.conv.exchanges:
                    live.record(kind="merged", delivery="nothing to deliver")
                elif not self._merges(live):
                    live.record(kind="merged", delivery="channel is not merged")
                else:
                    # A soft merge left at sending may have landed: send it once more (its key stops a second copy) so the
                    # hard merge can say whether main already has the ask. One that still cannot land goes as new.
                    for exchange in live.conv.exchanges:
                        if exchange.soft == "sending":
                            self._soft_merge(live, exchange.n, settling=True)
                    key = f"voice-hard:{live.conv.id}"
                    if live.conv.summary is None:
                        live.record(kind="summary", text=fallback_summary(live.conv))
                    self._send_hard(live, key)
            if live.conv.state == "merged":
                live.record(kind="archived")

    def _send_hard(self, live: Live, key: str) -> None:
        """Upkeep calls this every 2 s while main is unreachable, so each text is journaled as sending once, not per try."""
        path = live.journal.path
        if live.conv.hard_refusal is None:
            if live.conv.hard != "full":
                live.record(kind="hard_sending", key=key)
            try:
                delivery = self._deliver("call-summary", key, hard_text(live.conv, key, path), live.conv)
            except MainRefused as error:
                log.error("conversation %s: matrix-channel refused the hard merge for good: %s", live.conv.id, error)
                live.record(kind="hard_refused", error=str(error))
            else:
                live.record(kind="merged", delivery=delivery)
                return
        if live.conv.hard != "stub":
            live.record(kind="hard_sending", key=key, stub=True)
        try:
            delivery = self._deliver("call-summary", key, stub_text(live.conv, key, path, live.conv.hard_refusal), live.conv)
        except MainRefused as error:
            log.error("conversation %s: matrix-channel refused the hard merge notice for good: %s", live.conv.id, error)
            live.record(kind="undeliverable", delivery=f"undeliverable: {error}; the full text stays in {path}")
            return
        live.record(kind="merged", delivery=delivery)

    def _recover(self) -> None:
        for path in sorted(self._journals.glob("*.jsonl")):
            journal = Journal(path)
            conv = journal.load()
            if conv is None:
                continue
            live = self._lives[conv.id] = Live(conv, journal)
            if conv.client_ref:
                self._by_ref[conv.client_ref] = conv.id
            if conv.state == "open":
                live.record(kind="ending", reason="head_restart")
                self._tts_release_pending = True

    def _upkeep_loop(self) -> None:
        while True:
            for live in list(self._lives.values()):
                try:
                    self._finish_or_expire(live)
                except (ApiError, MainError) as error:
                    log.warning("conversation %s: %s", live.conv.id, error)
                except Exception:
                    log.exception("conversation %s: upkeep failed", live.conv.id)
            self._release_tts()
            if self._stop.wait(2):
                return

    def _finish_or_expire(self, live: Live) -> None:
        if live.conv.state == "open":
            if not live.in_turn and time.monotonic() - live.last_activity > self.config.idle_timeout_s:
                self.end(live.conv.id, IDLE_TIMEOUT)
            for exchange in live.conv.exchanges:
                if exchange.soft == "sending":
                    self._soft_merge(live, exchange.n)
        elif live.conv.state != "archived" and live.end_lock.acquire(blocking=False):
            try:
                self._merge(live)
            finally:
                live.end_lock.release()


def _ms(started: float) -> int:
    return round((time.monotonic() - started) * 1000)
