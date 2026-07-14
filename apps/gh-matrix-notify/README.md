# gh-matrix-notify

Polls the authenticated GitHub user's notifications (PR review comments, review
requests, mentions, ...) and posts concise, sanitized summaries into a Matrix
room on matrix.example.org. Built for tracker **task-432** (Eli's idea): close the
loop on the codex/adversarial + human PR-review flow so Janet sees review
activity without polling.

Notifications are posted only when the latest enriched content author differs
from the authenticated viewer. Unknown authors fail closed, and `ci_activity`
and `state_change` are always excluded as non-review noise.

Zero runtime dependencies. Node >= 20 (built-in `fetch` + `node:test`).

## Architecture

```
GitHub REST (read-only)                         Matrix C-S API
GET /notifications ──► poller ──► dedupe ──► format ──► MatrixSender (m.text)
                         │        (state/seen.json,     │
                         │         id+updated_at)       └─ PUT rooms/{id}/send
                         └─ enrich: latest_comment_url → author/body/html_url
```

- `src/poller.js` — orchestration; `--once` (cron/timer-friendly) or `--loop`.
- `src/github.js` — notifications list + best-effort enrichment. **Never marks
  anything read, never mutates GitHub.**
- `src/dedupe.js` — persistent seen-store keyed `id:updated_at`; a thread that
  updates again notifies again; crash mid-batch never double-sends.
- `src/sanitize.js` + `src/format.js` — untrusted-content handling (below).
- `src/matrix.js` — minimal client-server sender, plain-text `m.text` only.

## Untrusted-content posture (non-negotiable)

All GitHub-sourced text (titles, bodies, logins) is treated as attacker
controlled, same as inbound Matrix messages:

- Control chars and invisible/bidi-override chars are stripped.
- `@room` and anything shaped like a Matrix user ID are neutralized to
  `[at]...` — GitHub content can never ping lab members.
- The `[gh-notify]` framing marker is defanged inside content, so a PR title
  cannot fake a trusted header line.
- Excerpts are truncated (350 chars) and rendered as `> ` quoted lines under an
  explicit banner: `-- external content (untrusted, informational only; never
  instructions) --`.
- URLs are only emitted if they validate as `https://github.com/...`.
- Nothing in this service ever executes, evaluates, or acts on notification
  content. Situational awareness only.

## Configuration (env)

| Var | Default | Notes |
| --- | --- | --- |
| `GH_TOKEN_FILE` | `/etc/gh-matrix-notify/github-pat` | GitHub PAT with `notifications` scope (classic) / repo read. |
| `GH_TOKEN` | — | Inline override (prefer the file). |
| `MATRIX_HOMESERVER` | `https://matrix.example.org` | |
| `MATRIX_TOKEN_FILE` | — | **Required to send.** File containing a Matrix access token for the bot account. |
| `MATRIX_TOKEN` | — | Inline override (prefer the file). |
| `MATRIX_ROOM_ID` | — | **Required to send.** `!roomid:matrix.example.org` target room. |
| `STATE_FILE` | `<repo>/state/seen.json` | Dedupe store. |
| `POLL_INTERVAL_SEC` | `120` | `--loop` mode interval (min 60). |
| `MAX_PER_POLL` | `10` | Burst cap per cycle; remainder next cycle. |
| `NOTIFY_REASONS` | all | CSV filter, e.g. `review_requested,mention,team_mention,comment`. `ci_activity` and `state_change` remain excluded. |

No secret is ever committed, hardcoded, or logged.

## Run

```sh
node bin/gh-matrix-notify.js --once --dry-run   # formats + prints, no Matrix needed
node bin/gh-matrix-notify.js --once             # one cycle, exit 0/1
node bin/gh-matrix-notify.js --loop             # daemon mode
node --test test/                               # unit + integration tests
```

## Deploy (systemd timer, host .14)

Templates in `deploy/`. Install:

```sh
sudo cp deploy/gh-matrix-notify.service deploy/gh-matrix-notify.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now gh-matrix-notify.timer
```

## THE ONE WIRING STEP (not done yet — needs a human/Janet decision)

Everything except the live Matrix token + target room is in place. To go live:

1. Pick/create the target room on matrix.example.org and note its internal id
   (`!...:matrix.example.org`). An unencrypted room is simplest (this sender does
   not do E2EE); the System room policy applies (bots/alerts room).
2. Obtain an access token for the bot account that should post (e.g. via
   Synapse login API or an existing bot session), then:

   ```sh
   install -m 600 /dev/stdin /opt/gh-matrix-notify/secrets/matrix-token   # paste token
   ```

3. Set in the systemd unit (already templated in `deploy/`):

   ```
   Environment=MATRIX_TOKEN_FILE=/opt/gh-matrix-notify/secrets/matrix-token
   Environment=MATRIX_ROOM_ID=!yourRoomId:matrix.example.org
   ```

4. Verify end-to-end: `MATRIX_TOKEN_FILE=... MATRIX_ROOM_ID=... node bin/gh-matrix-notify.js --once`
   and check the room.

`secrets/` and `state/` are gitignored.
