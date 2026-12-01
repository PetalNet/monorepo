# kuma-sync

Gives every Authentik app on the lab an Uptime Kuma monitor, and keeps the monitors in step with Authentik
(PetalNet/petalnet-infra#145, step 1 of the lab observability plan).

```sh
node src/main.ts                 # print the plan, change nothing
node src/main.ts --apply         # create, update, resume and pause monitors to match
node src/main.ts --apply --force # also when that pauses half or more of its monitors
node src/main.ts --host user@ip  # docker host to read (default docker@10.10.10.14)
node src/main.ts --host local    # on the docker host itself: local shell, Kuma on 127.0.0.1:3001
```

One ssh call to the docker host reads Authentik's applications (with the `authentik-token` vault key, which never
leaves that host), Traefik's routers and services, `docker ps` and the listening ports. Kuma is reached through an
ssh port forward to its loopback port and driven over its Socket.IO API, which is what its own UI uses. Kuma runs
with login disabled; the tool refuses to run if Kuma asks for one.

Each monitor checks the app's backend, never its public URL: behind Authentik a dead app still answers with a
redirect to the login page. For each Authentik launch host, the backend is the Traefik route's first server,
skipping the outpost callback route and path-only routes:

- a port published by a container on the docker host: a Docker container monitor;
- a port the docker host listens on for every address (the analytics proxy, for instance): an HTTP check of
  `10.10.10.14:<port>`;
- another host: an HTTP check of that address. Any HTTP answer below 500, redirects and 401 included, is up.
- a port .14 listens on only at 127.0.0.1 (systemd --user apps and ssh tunnels): a push monitor with a 120s
  interval, fed every minute by kuma-probe on .14 (PetalNet/petalnet-infra `scripts/kuma-probe`). After each
  `--apply` it writes kuma-probe's list, `~/.config/kuma-probe/targets.json` (0600, it holds push tokens), from
  every active push monitor it owns, so an app that stops listening keeps its monitor and goes down.

Skipped, and listed in every run: hosts outside the lab's domains, demos and previews (Eli's call), hosts with no
Traefik route, Tailscale backends on a Mac that sleeps, and backends where nothing listens.

The monitors it owns carry a description starting `kuma-sync <host>`. It never edits or deletes any other monitor;
it lists hand-made monitors that look at a host it now covers, so a person can retire them. Don't change that
description or clone a managed monitor: a changed one gets a duplicate, and a clone is edited as if it were managed.
An edit only rewrites the fields kuma-sync owns (name, description, type, URL, container), so notifications, groups
and intervals set by hand stay.

A monitor is paused only when its app leaves Authentik or becomes a demo, never because the app is down or lost its
route this run; it is resumed when the app comes back, so pausing a managed monitor by hand only lasts until the next run. Any failed read fails the run, Authentik returning no apps
stops it, and pausing half or more of its monitors needs `--force`. New monitors get the "Lab feed" notification.

## Heartbeat monitors

kuma-sync also keeps one push monitor per scheduled job on the docker host, listed in
`~/.config/kuma-heartbeat/jobs.json` there (deployed from PetalNet/petalnet-infra `scripts/kuma-heartbeat`, #145
step 6). Each job's cron line runs through that directory's `kuma-heartbeat` wrapper, which pushes up or down from
the job's exit status. kuma-sync creates, retunes (name, interval, no retries), resumes and pauses the monitors whose
description starts `kuma-heartbeat <job>`, and writes the wrapper's `~/.config/kuma-heartbeat/tokens.json` (0600).
Without a jobs file it leaves them alone; a malformed one fails the run, and pausing half or more of them needs
`--force`.

## Where it runs

On .14 itself, as the docker user's `kuma-sync.timer` (hourly, `--apply --host local`), from a release of main in
`~/releases/kuma-sync/<commit>` with a `current` link. The unit, timer and deploy steps are in PetalNet/petalnet-infra
`scripts/kuma-sync`. Run it by hand from 202 or a checkout with the default `--host` for a dry run over ssh.

## Alerts

kuma-sync creates one webhook notification, "Lab feed", the first time it applies: it posts to shawn-relay on the
docker host (PetalNet/petalnet-infra `scripts/system-alerts/shawn-relay`, `/kuma`), which sends each down and up
through shawn-send with a link to the monitor (#145 step 7, the one bot feed). Kuma attaches it to every monitor that
exists then, hand-made ones included, and kuma-sync attaches it to every monitor it creates after. Its token is
shawn-relay's feed token (`~/.claude/shared/shawn-feed-token`, which opens only `/grafana` and `/kuma`), read on the docker host and never printed.
