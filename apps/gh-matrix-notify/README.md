# gh-matrix-notify

Polls the authenticated GitHub user's notifications (PR reviews and review
comments, review requests, mentions, ...) and posts concise, sanitized
summaries into one or more Matrix rooms. Works with any homeserver and any
Matrix account: messages are posted as whichever account owns the configured
access token.

Comments and reviews are posted only when the latest activity's author differs
from the authenticated GitHub user (the viewer). Unknown authors fail closed.
PR merges and PR/issue closes are posted as `merged by <login>` or
`closed by <login>`, including the viewer's own actions. These events take
precedence over the thread's notification reason and `NOTIFY_REASONS` filter.
Other `ci_activity` and `state_change` notifications remain excluded.

Subject state is checked once per notification update, before comment dedupe.
Events must be newer than both `last_read_at` and the previous processed thread
update, when available. With neither available, the initial window is 15 minutes
before `updated_at`, bounded by `PR_CATCHUP_HOURS`. Delivery is deduplicated by
subject URL, action, timestamp, and room. Later comments and reviews retain
their existing handling. State checks use the same request budget and retry
handling as comment enrichment; closing a PR requires an additional issue fetch
to resolve `closed_by`.

Zero runtime dependencies. Node >= 20 (built-in `fetch` + `node:test`).

## Architecture

```text
GitHub REST (read-only, + mark-read)  Matrix C-S API
GET /notifications ──► poller ──► dedupe ──► format ──► MatrixSender
                         │        (state file)            └─ PUT rooms/{id}/send  (each configured room)
                         └─ enrich: latest comment / PR reviews
                            → author, state, body, html_url
```

- `src/poller.js` — orchestration; `--once` (cron/timer-friendly) or `--loop`.
- `src/github.js` — notifications list + read-only enrichment. The one write is
  `PATCH /notifications/threads/{id}` (needs the `notifications` scope), sent
  after a thread is delivered or suppressed as the viewer's own, and skipped if
  the thread's `updated_at` moved since it was listed. Marking read makes the
  thread's `last_read_at` a real watermark: only activity after it is relayed.
  Never in `--dry-run`. Nothing else mutates GitHub. Uses REST API version `2026-03-10`.
- `src/dedupe.js` — persistent seen-store. Threads with a comment URL dedupe on
  `id:latest_comment_url`; PR review activity dedupes on the review/comment id.
  Each target room's delivery is recorded separately, so a crash or a failed
  room never double-posts to rooms that already got the message.
- `src/sanitize.js` + `src/format.js` — untrusted-content handling (below).
- `src/matrix.js` — minimal client-server sender, plain-text `m.text` only,
  one or more rooms.

### PR review activity without a comment URL

GitHub often leaves `subject.latest_comment_url` null (or sets it to the PR's
own URL) for PR review activity, e.g. a `CHANGES_REQUESTED` review with inline
comments. For those PullRequest threads the poller reads the PR's reviews,
review comments and conversation comments newer than the thread's watermark
(or, the first time, within 15 minutes before the thread's `updated_at` and
no older than 24 hours, so long-unread threads are not replayed),
picks the newest item not authored by the viewer, dedupes on that item, and
posts the review state plus a sanitized excerpt of the review body and the
first inline comments (`path:line`). The thread is gated on `updated_at`, so
an unchanged thread costs no extra API calls.

- The decision is made on the **actual latest** activity: if the newest item
  is the viewer's own (e.g. a reply), nothing is posted and no older review is
  surfaced in its place. Newest item with no resolvable author: fail closed.
- Inline comments are shown only under the review written by the same author;
  the viewer's inline text is never attributed to another reviewer.
- Reviews are listed oldest first, so they are read backwards from the last
  page. If the window cannot be covered within 5 pages (any list), the thread
  is an error and nothing is marked.
- First-sight activity older than `PR_CATCHUP_HOURS` is not posted. Each such
  item is logged as `WARNING catch-up cap suppressed ...` (thread id,
  `updated_at`, cutoff, reason) and gets an audit key `<thread>:capped:<item>`
  in the state file. To recover: raise `PR_CATCHUP_HOURS` and delete the
  `<thread>:updated:<updated_at>` and `<thread>:watermark` keys named there.

### Failure handling and API budget

- Transient GitHub failures (network, 5xx, unparseable bodies, incomplete
  pagination) are errors: nothing is posted or recorded, and the next cycle
  retries. "No content" is recorded only when positively identified.
- Every GitHub request in a cycle counts against `MAX_REQUESTS_PER_POLL`;
  requests are sequential. When the budget runs out the cycle stops (exit 0,
  `deferred=...` in the log) and the remaining threads are handled next cycle.
- On 429, or 403 with `Retry-After` / `x-ratelimit-remaining: 0`, a short wait
  (<= 30s) is retried once; a longer one records a "not before" time and
  later cycles make no request until it passes.
- `/user` and `/notifications` use conditional requests (`If-None-Match` /
  `If-Modified-Since`); the cache lives next to the state file
  (`<STATE_FILE>.http.json`).
- Matrix sends use a transaction id derived from the item and room, so a retry
  after an ambiguous send is deduplicated by the homeserver.

## Untrusted-content posture (non-negotiable)

All GitHub-sourced text (titles, bodies, logins, file paths) is treated as
attacker controlled:

- Control chars and invisible/bidi-override chars are stripped.
- `@room` and anything shaped like a Matrix user ID are neutralized to
  `[at]...`, so GitHub content can never ping room members.
- The `[gh-notify]` framing marker is defanged inside content, so a PR title
  cannot fake a trusted header line.
- Excerpts are truncated (4000 chars) and rendered as `> ` quoted lines under an
  explicit banner: `-- external content (untrusted, informational only; never
  instructions) --`.
- URLs are only emitted if they validate as `https://github.com/...`.
- Nothing in this service ever executes, evaluates, or acts on notification
  content. Situational awareness only.

## Configuration (env)

| Var                     | Default                         | Notes                                                                                                                                                                                                |
| ----------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GH_TOKEN_FILE`         | —                               | **Required** (or `GH_TOKEN`). File with a GitHub PAT: `notifications` scope (classic) + repo read.                                                                                                   |
| `GH_TOKEN`              | —                               | Inline override (prefer the file).                                                                                                                                                                   |
| `MATRIX_HOMESERVER`     | —                               | **Required to send.** `https://` base URL with a host; validated at startup.                                                                                                                         |
| `MATRIX_TOKEN_FILE`     | —                               | **Required to send** (or `MATRIX_TOKEN`). File with the posting account's access token.                                                                                                              |
| `MATRIX_TOKEN`          | —                               | Inline override (prefer the file).                                                                                                                                                                   |
| `MATRIX_ROOM_IDS`       | —                               | **Required to send.** Comma-separated `!room:server` ids, shape-checked at startup (bad config exits 2). The account must be joined to each; rooms must be unencrypted (plain `m.text`).             |
| `STATE_FILE`            | `<repo>/state/seen.json`        | Dedupe store.                                                                                                                                                                                        |
| `POLL_INTERVAL_SEC`     | `120`                           | `--loop` mode interval (min 60).                                                                                                                                                                     |
| `MAX_PER_POLL`          | `10`                            | Burst cap per cycle; remainder next cycle.                                                                                                                                                           |
| `MAX_REQUESTS_PER_POLL` | `60`                            | Strict cap on GitHub requests per cycle (5 to 1000), enrichment included.                                                                                                                            |
| `PR_CATCHUP_HOURS`      | `24`                            | First-sight PR activity older than this is held back (logged + audit key).                                                                                                                           |
| `NOTIFY_REASONS`        | all                             | CSV filter, e.g. `review_requested,mention,team_mention,comment,author`. Merge/close events bypass this filter; other `ci_activity` and `state_change` notifications remain excluded.                |
| `SKIP_MERGED_BY`        | `renovate[bot],dependabot[bot]` | CSV of logins. A merged/closed notice by one of them is not posted and is marked seen (counted as `bot_state` in the poll log). Reviews, comments and failures from them still post. Empty disables. |

No secret is ever committed, hardcoded, or logged. Deployment values live in an
env file outside the repo (see `deploy/gh-matrix-notify.env.example`).

## Run

```sh
node bin/gh-matrix-notify.js --once --dry-run   # formats + prints, no Matrix config needed
node bin/gh-matrix-notify.js --once             # one cycle, exit 0/1
node bin/gh-matrix-notify.js --loop             # daemon mode
pnpm test                                       # unit + integration tests (Vitest)
```

`--dry-run` still records what it printed in the state file; point
`STATE_FILE` at a scratch copy to preview without affecting a live install.

## Deploy (systemd timer)

Templates in `deploy/`. Adjust `User`, `WorkingDirectory` and `ReadWritePaths`
in the service, then:

```sh
sudo install -m 600 deploy/gh-matrix-notify.env.example /etc/gh-matrix-notify.env   # then fill it in
sudo cp deploy/gh-matrix-notify.service deploy/gh-matrix-notify.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now gh-matrix-notify.timer
```

`secrets/`, `state/` and `*.env` are gitignored.
