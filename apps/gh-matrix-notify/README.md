# gh-matrix-notify

Polls the authenticated GitHub user's notifications (PR review comments, review
requests, mentions, ...) and posts concise, sanitized summaries into a Matrix
room on matrix.example.org. Built for tracker **task-432** (Eli's idea): close the
loop on the codex/adversarial + human PR-review flow so Janet sees review
activity without polling.

Each notification is delivered **twice**: (1) the primary `m.text` post into the
configured room (`!hms...`, read by Parker + Eli), and (2) a fail-soft re-send of
the identical text through `shawn-send` into the E2EE System/alerts room as
`@shawn`. The primary post never reaches Janet — `!hms` is not in her
matrix-channel read allowlist and it would be a self-post — so the `@shawn`
copy is what actually pings her, riding the same delivery path every other lab
alert already uses.

Notifications are posted only when the latest enriched content author differs
from the authenticated viewer. Unknown authors fail closed, and `ci_activity`
and `state_change` are always excluded as non-review noise.

Zero runtime dependencies. Node >= 20 (built-in `fetch` + `node:test`).

## Architecture

```
GitHub REST (read-only)                         Matrix C-S API
GET /notifications ──► poller ──► dedupe ──► format ─┬─► MatrixSender (m.text)
                         │        (state/seen.json,  │      └─ PUT rooms/{id}/send   (primary → !hms)
                         │         id+updated_at)     │
                         │                            └─► ShawnSender (fail-soft)
                         └─ enrich: latest_comment_url →      └─ shawn-send → system-outbox
                            author/body/html_url                → @shawn E2EE post → System room (pings Janet)
```

- `src/poller.js` — orchestration; `--once` (cron/timer-friendly) or `--loop`.
- `src/github.js` — notifications list + best-effort enrichment. **Never marks
  anything read, never mutates GitHub.**
- `src/dedupe.js` — persistent seen-store keyed `id:updated_at`; a thread that
  updates again notifies again; crash mid-batch never double-sends.
- `src/sanitize.js` + `src/format.js` — untrusted-content handling (below).
- `src/matrix.js` — minimal client-server sender, plain-text `m.text` only.
- `src/shawn.js` — secondary, **fail-soft** delivery via `shawn-send`
  (`/usr/local/bin/shawn-send`). Reaches Janet in the System room;
  a shawn-send failure only logs and never breaks the poll or dedupe.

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
- The same sanitized text is what `shawn-send` forwards (passed as an argv
  array via `execFile`, never a shell string), so the System-room copy carries
  no additional injection surface.

## Configuration (env)

| Var | Default | Notes |
| --- | --- | --- |
| `GH_TOKEN_FILE` | `/etc/gh-matrix-notify/github-pat` | GitHub PAT with `notifications` scope (classic) / repo read. |
| `GH_TOKEN` | — | Inline override (prefer the file). |
| `MATRIX_HOMESERVER` | `https://matrix.example.org` | |
| `MATRIX_TOKEN_FILE` | — | **Required to send.** File containing a Matrix access token for the bot account. |
| `MATRIX_TOKEN` | — | Inline override (prefer the file). |
| `MATRIX_ROOM_ID` | — | **Required to send.** `!roomid:matrix.example.org` target room (primary post). |
| `SHAWN_SEND` | on | Set to `0` to disable the secondary System-room (`@shawn`) delivery. |
| `SHAWN_SEND_BIN` | `/usr/local/bin/shawn-send` | Override the shawn-send binary (tests point this at a stub). |
| `STATE_FILE` | `<repo>/state/seen.json` | Dedupe store. |
| `POLL_INTERVAL_SEC` | `120` | `--loop` mode interval (min 60). |
| `MAX_PER_POLL` | `10` | Burst cap per cycle; remainder next cycle. |
| `NOTIFY_REASONS` | all | CSV filter, e.g. `review_requested,mention,team_mention,comment`. `ci_activity` and `state_change` remain excluded. |

No secret is ever committed, hardcoded, or logged.

## Run

```sh
node bin/gh-matrix-notify.js --once --dry-run   # formats + prints, no Matrix needed (shawn-send skipped too)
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

The service is hardened with `ProtectHome=read-only`, so `ReadWritePaths` must
grant `/var/lib/shawn-send/outbox` — otherwise `shawn-send`'s
enqueue silently fails and Janet stops getting the System-room copy. Both that
path and `state/` are already listed in `deploy/gh-matrix-notify.service`.

## Wiring (live)

The bot token + target room are wired in `deploy/gh-matrix-notify.service`:

```
Environment=MATRIX_TOKEN_FILE=/opt/gh-matrix-notify/secrets/matrix-token
Environment=MATRIX_ROOM_ID=!roomid:matrix.example.org
```

The secondary `@shawn` System-room delivery needs no extra config — it shells
out to the lab's canonical `shawn-send`. Verify end-to-end with
`sudo systemctl start gh-matrix-notify.service` (or run the entrypoint with the
service env) and confirm the copy lands in the System room.

`secrets/` and `state/` are gitignored.
