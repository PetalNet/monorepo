# Grove sandbox image

Each thread on a `claude` engine account runs in its own container from this image, started by
Grove on the host's Docker daemon (Docker-outside-of-Docker). The container gets:

- `/workspace`: the thread's own volume (`grove-ws-<thread>`), cloned from the thread's repository
  on first start;
- `/home/node/.claude`: the account's config volume, which holds its Claude login. Grove never
  reads it, and the login never enters the image.

Build it on the sandbox host and point `GROVE_SANDBOX_IMAGE` at the tag:

```sh
docker build -t grove-sandbox:2.1.337 apps/grove/sandbox
```

## Signing an account in

Grove does not sign `claude` in. The account's subscriber does this once, on the sandbox host, into
the account's volume (the name in `GROVE_ENGINE_ACCOUNTS[].configVolume`):

```sh
docker volume create grove-claude-max
docker run --rm -it -v grove-claude-max:/home/node/.claude grove-sandbox:2.1.337 claude
# inside: /login, choose the Claude subscription, finish in the browser, then /exit
```

A thread on that account then reports `apiKeySource: "none"` in its first engine frame; a plan
thread that reports anything else fails closed.
