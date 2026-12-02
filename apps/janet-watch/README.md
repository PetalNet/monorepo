# janet-watch

`self-note` posts a note to Janet's Notebook room as a dedicated account, which wakes Janet without writing to
anyone else's room. The watchers here run as systemd user timers on Janet's host (PetalNet/petalnet-infra `hosts/agent`) and use it:

- `celld-watch`: Cloudflare shipping celld officially.
- `code-mode-watch`: Claude Code's Code Mode docs dropping the installed-mod limit. Fires once.
- `dessa-watch`: Block's Dessa waitlist opening. Fires once.
- `proxmox-update-watch`: the pending apt updates on a Proxmox node changing. Alerts through Shawn over ssh.

`self-note` reads `homeserver`, `room_id` and `access_token` from `SELF_NOTE_CREDS` (default
`~/.claude/shared/janet-notes-account.json`). Watcher state lives in `JANET_WATCH_STATE` (default
`~/.local/state/janet-watch`); a watcher records a firing only after its note or alert was delivered, so a failed
post retries on the next run. Hosts, nodes and vault keys come from the environment the unit sets.
