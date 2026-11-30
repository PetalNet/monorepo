# Map

## Deploy

Production runs on .14, which never builds images. From a checkout of the monorepo on 202, with
`<sha>` a commit on `main`:

```sh
apps/collegemap/build-image.sh <sha>                                  # podman build on 202, docker load on .14
ssh docker@10.10.10.14 bash -s <sha> < apps/collegemap/deploy.sh      # back up, recreate, roll back on failure
```

`deploy.sh` stops if the image is missing. It reads `runtime.env` and `compose.prod.yaml` from
`/home/docker/releases/collegemap` on .14. The app listens on port 4718.

`SESSION_SECRET` signs session cookies and is required: the server refuses to start without it. Generate one with `openssl rand -base64 48`. Changing it signs everyone out.

Data is persisted in a Docker volume (`map-data`). It survives container restarts and rebuilds.

## Stop

```sh
docker compose down
```

## Development

```sh
pnpm install
cp .env.example .env
pnpm db:push
pnpm dev
```
