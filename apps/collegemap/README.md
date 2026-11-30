# Map

## Deploy

Requires Docker and Docker Compose.

```sh
docker compose up --build -d
```

The app will be available at `http://localhost:4718`.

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
