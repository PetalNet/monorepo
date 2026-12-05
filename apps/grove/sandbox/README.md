# Grove sandbox image

Each thread on a `claude` engine account runs in its own container from this image, started by
Grove on the host's Docker daemon (Docker-outside-of-Docker). The container gets:

- `/workspace`: the thread's own volume (`grove-ws-<thread>`), cloned from the thread's repository
  on first start;
- `/home/node/.claude`: the thread's own claude config volume (`grove-cfg-<thread>`): settings,
  history and the session it resumes;
- `/grove-account`, read-only: the account's volume (`GROVE_ENGINE_ACCOUNTS[].configVolume`), which
  holds only the long-lived token `claude setup-token` made. The entrypoint passes it to `claude` as
  `CLAUDE_CODE_OAUTH_TOKEN`.

A thread can therefore read the token it runs on, but cannot change the account's login or settings,
or read another thread's sessions. Grove never reads the token, and it never enters the image.

Build it on the sandbox host and point `GROVE_SANDBOX_IMAGE` at the tag (bump the suffix whenever
this directory changes):

```sh
docker build -t grove-sandbox:2.1.337-2 apps/grove/sandbox
```

## Network egress

Engine containers join the internal Docker network `grove-sandbox`, whose only way out is the
`grove-egress` proxy container (`egress.mjs`, started by Grove from this image the first time it is
needed, and restarted when the image or the allowlist changes). The proxy tunnels HTTPS to the hosts
in `GROVE_EGRESS_ALLOW` (default: Claude's API and sign-in, GitHub, npm) and refuses everything
else; `docker logs grove-egress` shows each `allow` and `deny`. The fake engine runs with no network.

## Connecting an account

Grove does not sign `claude` in. The account's subscriber connects it once from Grove's
Settings → Engine accounts → Connect: Grove runs the unmodified `claude setup-token`
(`connect.sh`) with the account's volume, shows its claude.ai sign-in URL, and passes back the code
claude.ai shows. The token lasts a year; Disconnect deletes it.

Without Grove's UI, the same works on the sandbox host:

```sh
docker run --rm -it -v grove-claude-max:/grove-account grove-sandbox:2.1.337-2 grove-connect
```

A thread on that account then reports `apiKeySource: "none"` in its first engine frame; a plan
thread that reports anything else fails closed.
