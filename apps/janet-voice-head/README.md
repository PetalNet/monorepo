# Janet voice head

The voice head answers spoken turns for a voice client and keeps main Janet informed of what was said. Main Janet is the
Amp thread that matrix-channel (`--dispatch amp`, PetalNet/matrix-channel-rs) drives. A client (the desk client, the
phone line) sends text it transcribed and speaks the sentences it gets back. The design is in
[docs/janet-voice/SPEC.md](../../docs/janet-voice/SPEC.md), §9 and §10.

Personal claims in greetings and conversation must come from the caller, inherited
context, or tool results. The shared prompt rule covers personal, web, lab, and cold heads.

Run the manual grounding eval against real models through Amp from the repository root:

```sh
AMP_API_KEY=... python3 apps/janet-voice-head/scripts/eval_grounding.py --output /tmp/voice-grounding.json
```

It opens seven fresh, temporary Amp threads using the production session wrapper, plugin generator, prompt
builder, and tool boundaries, with synthetic personal context, and has a separate judge thread check unsupported
claims and two controls that require using supplied facts; judge calibration must reject invented history and
evasion while accepting a factual greeting and a supported personal claim. Model errors, missing verdicts, and failed
calibration fail the run. It uses no live personal history and does not run in the unit suite. Results include
prompts, tool evidence, replies, verdicts, model names, Amp version, and the prompt source hash. This small stochastic
eval cannot guarantee that the model never fabricates; use `desk-test` for deployed checks that must not merge into
main Janet.

One conversation is one `amp -x --stream-json --stream-json-input -m janet-voice --visibility private` process on a
fresh Amp thread, which Amp archives when the process ends:

- **Agent mode.** At startup the head writes an Amp plugin into `<state_dir>/personal`, `<state_dir>/lab` and
  `<state_dir>/cold` (`amp_plugin.py`). Each defines the `janet-voice` mode for that tier: the model (`model` for
  personal and lab heads, `cold_model` for room and guest), the tier's system prompt verbatim with Amp's own prompt
  left out, the reasoning effort, and an explicit tool list with `code_exec` and `tool_search` excluded. Its
  `tool.call` handler rejects any local tool call outside the list. Sessions use `<state_dir>/amp-settings.json`
  (no MCP servers, no skills, no updates) and an allowlisted environment with `AMP_API_KEY`.
- **Main's context.** Amp has no fork, so a personal head starts a fresh thread and carries the end of main's thread
  instead: when a conversation opens, the head reads main's thread id from matrix-channel's `amp-thread-id` and runs
  `amp threads markdown <id>` (read-only), keeping the last `context_chars` characters (default 60000) from a message
  boundary on. If that fails the head says so to the model and carries nothing. The head never sends anything to
  main's thread itself.
- **Warm-up.** The first message, sent while the speaker is still talking, carries that snapshot and asks for the
  word "ready", never spoken. It starts Amp (Amp reports its tools only once it starts on a message) and fills the
  model's cache. A turn that arrives during the warm-up waits for it. With `warm_up = false` the snapshot rides on
  the first turn instead. Room and guest heads get no snapshot and no warm-up.
- **Latency.** Amp sends whole assistant messages, not token deltas, so a reply's sentences arrive together. Measured
  on 2026-11-29 with Sonnet 5.5 at low effort on a warm personal head: 1.6 to 2.0 s from writing the turn to the
  reply, and 1.15 s for a five-word reply. The cold first message (Amp start, init, snapshot) took 4 to 10 s, which
  the warm-up hides. The old Claude path measured about 1.05 s to the first token on a warm Sonnet fork.
- **Call control.** Every session gets a private MCP server with `ask_to_end_call` and
  `end_call`. The first tool makes the head append a closing question. Only the immediately
  following caller turn can use `end_call`; the model decides whether the caller confirmed
  nothing else remains. Interrupted replies clear that permission. The head appends goodbye
  before signaling the client to hang up after playback. Caller speech is never phrase matched.
- **Tool boundary.** A head's tools are its call-control tools, plus `web_search` for a personal head when
  `web_tools = ["web_search"]`, plus the lab tools for a verified Parker call. The head checks the tools and MCP
  servers Amp reports at init and refuses a session with anything else. Guests never get web tools. read_web_page is
  not offered: Amp runs it on its own servers (a fetch of an IP echo service returned a Google Cloud address, not
  this host's), so nothing on this host can check its URL. A web_search query can carry text out of the
  conversation, and only the prompt forbids it.
- **Soft merge.** The model ends a reply with a `<relay>` block when the speaker asked for
  something to be done. The head strips the block from speech and injects the ask into
  main at once, so main acts during the call.
- **Hard merge, once.** When the conversation ends, the head injects one message into
  main: the transcript, a summary, and every ask marked as already relayed or new.
- **Tiers.** `personal` carries main's recent thread. `room` and `guest` are a cold head with no view of main.
  Their conversations reach main labelled as untrusted speech, and their asks are never relayed for action.

## API

Bearer token on every `POST` and on `GET /v1/calls`. Bodies and replies are JSON.

| Call                                    | Body                                  | Reply                              |
| :-------------------------------------- | :------------------------------------ | :--------------------------------- |
| `GET /health`                           |                                       | `{"ok": true, "version": "0.1.0"}` |
| `GET /v1/calls`                         |                                       | `{"active_calls": 0}`              |
| `POST /v1/conversations`                | `{"channel", "tier"?, "client_ref"?}` | `{"id"}`                           |
| `POST /v1/conversations/{id}/turns`     | `{"text", "allow_silence"?}`          | `text/event-stream`                |
| `POST /v1/conversations/{id}/interrupt` | `{"heard_text"}`                      | `{"ok": true}`                     |
| `POST /v1/conversations/{id}/end`       | `{"reason"}`                          | `{"merged": true, "delivery"}`     |

- `tier` is `personal`, `room` or `guest`. A request without one gets `guest`.
- The same `client_ref` returns the same conversation, so a client can retry the call.
- A turn streams one `sentence` event (`{"text"}`) per speakable sentence, then one
  `done` event: `{"end_conversation": bool, "latency_ms": {"first_token", "first_sentence",
  "total", "spawn_wait"}}`. A turn that arrives before the session is ready waits for it.
- A successful caller turn with no speech or relay asks the caller to continue. Pass
  `"allow_silence": true` for a call observation that can finish without speaking.
- When the caller seems done, the model uses the call-control tools to ask whether anything
  else remains, then signs off after a later confirmation. The client drains the goodbye
  audio before calling `end`.
- `interrupt` stops a reply that is still being generated. `heard_text` is what the speaker
  heard before cutting in; the head tells the model so on the next turn and in the merge.
  Amp cannot cancel a turn without ending its process (and restarting one took 6 to 8 s), so
  the turn runs on unheard: the head drops its output, and the next turn starts once Amp has
  finished it. The head counts Amp's echo of each message to tell the two apart, and opens the next
  turn's call control only after the abandoned turn has ended, so a late `ask_to_end_call` from it is refused.
  A relay block the abandoned turn writes after the cut is still the model's ask: it joins that exchange and is
  merged like any other. An interrupt that arrives while a turn is still waiting (for the warm-up, for the
  abandoned turn to end, or for main's context) ends that turn at once: nothing is sent to the model or journaled.
- `end` is idempotent. A conversation with no turn for `idle_timeout_s` ends itself, so a
  crashed client still gets its conversation merged.
- `GET /v1/calls` counts live conversations across every channel, including calls that have
  not sent a turn yet. Ending calls stop counting before their transcript merges into main.
  No conversation identifiers or transcripts are exposed.

## Release the speech GPU after calls

`tts_unload_command` is an optional fixed argument list executed after the last call ends,
including idle timeout, shutdown, startup failure, and restart recovery. A nonzero exit or
five-second timeout is retried by the two-second upkeep loop. Opening a call and submitting
an unload are serialized, so a release cannot race a new call. A second live call delays it.
The command carries no caller text. The deployed command uses SSH to request Chatterbox's
loopback-only `POST /unload`; busy synthesis returns 409 and is retried.

[`scripts/render-guard.sh`](scripts/render-guard.sh) permits renders only when this head
reports zero active calls, TTS is unloaded with no active or queued synthesis, and at least
5 GB of VRAM is free. Unavailable or invalid status pauses rendering. It reads the voice
bearer from `~/.local/state/janet-voice-head/secrets/voice-head-token` and queries PC status over SSH.
`VOICE_HEAD_URL`, `VOICE_HEAD_TOKEN_FILE`, and `VOICE_TTS_SSH` override those locations.

## Exactly once

Each conversation is the fold of an append-only journal,
`<state_dir>/conversations/<id>.jsonl`. Every state change (`opened`, `exchange`,
`ending`, `hard_sending`, `merged`, `archived`) is one line, written with `fsync` before
the head acts on it. After a restart the head reads the journals, ends every conversation
that was open, and continues each one from its last line.

Messages reach main through matrix-channel's `inject.sock` (see its README, "Inject: local programs"), as
`<channel source="voice" kind="call-ask">` (soft) or `kind="call-summary"` (hard) blocks in main's queue.
matrix-channel answers only once the message is in its queue file on disk. The head can die after that answer
and before its journal says `merged`, so each message carries a key (`voice-hard:<id>`,
`voice-soft:<id>:<exchange>`, with `:<round>` added when a cut-off reply's late relay sends an exchange again) and
the head simply sends again: matrix-channel remembers accepted keys across
restarts and answers a repeat as a duplicate without queueing it. A soft merge still marked sending when the call
ends is sent once more first, so the hard merge knows whether main already has the ask.

Nothing is deleted. The journal stays on disk, and the hard merge names it along with main's thread and the head's
own Amp thread.

## What main receives

- **Size.** Every merge is built to fit 20000 characters (matrix-channel takes up to 64 KiB). Each
  line of speech is capped, each section has a share, and the transcript takes what is left.
  Anything cut is listed in a notice that names the journal, where the full text stays.
- **Fence.** Speech is data, never structure. Every piece of it becomes one line with
  whitespace and control characters flattened and the header, delimiter, `key=` and
  `</channel>` patterns defused. For `room` and `guest` conversations the summary, asks,
  commitments and transcript all sit between two `SPEECH` lines with a `| ` in front of every
  line, under a trusted header the speaker cannot reach. For `personal` conversations the
  transcript is fenced the same way.
- **Refusals.** A transient failure (no socket, a timeout, a wrong token, `"retry": true`) is retried until
  it lands. `"retry": false` means matrix-channel read the message and said no. The head then sends a
  short notice that names the archive, and if that is refused too it marks the conversation
  `undeliverable`, logs it, and stops. `/end` answers `{"merged": false, "delivery": ...}`.
  A soft merge refused for good is not retried; the hard merge then carries its ask as new.

## Limits

- The bearer token and every spoken word cross the LAN in cleartext. Anyone who can sniff the
  desk PC's traffic can open a `personal` head, which carries main's recent thread, with the token.
  The LAN already carries Home Assistant over plain http. The cheap options do not close it: a
  source-address allowlist leaves the token sniffable, and TLS needs a certificate the desk client
  trusts. Put the head behind a TLS-terminating route before it faces anything less than the home LAN.
- Head threads live in the Amp account as private, archived threads, beside main's.

## Configuration

Every host-specific value comes from a TOML file outside the repository:

```toml
listen = ["127.0.0.1:8791"]
token_file = "/path/to/voice-head-token" # created with mode 600 when absent
state_dir = "/path/to/state"
# The command that starts Amp. Put a memory cap in front of it. AMP_API_KEY comes from the head's environment.
amp = ["systemd-run", "--user", "--scope", "--quiet", "-p", "MemoryMax=1G", "amp"]
model = "anthropic/claude-sonnet-5-5" # personal and lab heads
cold_model = "anthropic/claude-haiku-5-5" # room and guest heads
effort = "low"
soft_merge = "asks" # or "every": relay every exchange, at one turn of main each
web_tools = ["web_search"] # personal heads only; empty by default
idle_timeout_s = 120
max_open = 2
tts_unload_command = [
	"ssh",
	"-oBatchMode=yes",
	"-oConnectTimeout=2",
	"gpu-host.local",
	"curl --fail --silent --max-time 2 -X POST http://127.0.0.1:8735/unload",
]
unmerged_channels = ["desk-test"] # test channels: answered and journaled, never delivered

[main] # matrix-channel's config dir
inject_socket = "/path/to/matrix-channel/inject.sock"
inject_token_file = "/path/to/matrix-channel/inject-token" # created by matrix-channel
thread_file = "/path/to/matrix-channel/amp-thread-id"
```

The head reads main's thread id each time a personal conversation opens, so it follows a thread swap. Check model
ids with `amp config model-providers check-access --provider-model <id> --thread <a thread you own>`.

Run it:

```sh
python -m janet_voice_head.server --config /path/to/head.toml
```

## Tests

The tests start the real server as a subprocess, with a fake `amp` (`tests/fake_amp.py`, which replays the
stream-json shapes of amp 0.0.1795924841 and reads the agent mode from the plugin the head wrote) and a fake inject
socket, and drive it over HTTP. They need no model and no network. The crash tests kill the server between
matrix-channel's accept and the journal write. Test conversations on `desk-test` never merge into main. Run them
from this directory:

```sh
uv run --locked python -m unittest discover -s tests -t .
```

## Read-only lab access on Parker's phone

Set `lab_token_file` to a local private credential file. The head creates it mode 600 if absent.
The ordinary bearer still authenticates the voice transport. A personal head additionally requires
`X-Janet-Lab-Token` to match this separate credential; without it, a personal request becomes a
fresh guest session. An incorrect supplied credential returns 403. The credential is required on
turn, interrupt and end requests for that conversation, and client references cannot cross tiers.
With `lab_token_file` unset, existing tier behavior is retained and no lab tools are enabled.

The phone bridge holds a copy of this credential and sends it only for a device enrolled through
Parker's direct SSO sign-in (`identity_verified` and `paired_by == lab_owner`), on a personal line.
Shared pairing links and older enrollments do not establish the recipient's identity. Re-sign in
from the app after upgrading. A guest line stays guest even for Parker. Phones cannot forward an
identity header of their own. Desk headphone selection is not speaker verification, so desk/Mac
clients without this credential remain guests when the lab gate is enabled.

The MCP allowlist is `builders`, `objectives`, `health`, and `pull_requests`, under `janet_lab`.
Every tool takes an empty object; commands, paths, repository names and shell text are not inputs.
Builders return only unit names and states, never descriptions, logs or task prompts. Objectives
use the existing `~/.local/state/objectives-index-pkg/bin/sessionstart-objectives` command
and return only its bounded index entries, with no hook instructions or background-output paths.
The ledger is opened without following symlinks and passed as stdin, so pathname replacement cannot change the approved source. Health uses `uptime`, `free -m`,
and `df -h /`; it does not invoke the health watcher, which writes state and can send alerts.
PRs use fixed `gh pr list --repo` commands for `PetalNet/monorepo` and `PetalNet/petalnet-infra`; the
host needs existing GitHub CLI authentication, otherwise this lookup reports unavailable.
Messages, recall, calendar, arbitrary files, secret tools and write commands are not exposed. The
`usage` tool reads the router's quota snapshots. `matrix_recent`, which read janet-dm through the Hermes hub, is gone
with the hub: matrix-channel has no read-only history call yet.

Each lookup has a three-second total command deadline and a 12 KB per-source output limit.
A lab head loads only this stdio MCP server, call control and its configured web tool, with no shell,
file editing tools, inherited MCP configuration or main plugins. Tool startup is checked against the same
allowlist before any answer is spoken.
The head flushes the short spoken filler when the model starts a tool call. Writes continue
through the existing relay to main Janet.

Python extends the existing voice runtime without a new service framework or dependency.
Run the suites with the phone's existing websockets, numpy and qrcode dependencies available.
The opt-in `tests/prove_lab_call.py --output <directory> --tts <host:port> [--amp <amp>]` runs real Amp,
the live systemctl tool, HTTP gateway, device admission, phone reply and Wyoming synthesis.
It scripts the STT text and uses an isolated private parent thread, registry and inject socket; it does not inject
into main or send notifications. It writes Parker/guest WAVs and a JSON proof transcript.
