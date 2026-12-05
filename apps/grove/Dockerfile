# Build from the monorepo root:
# docker build -f apps/grove/Dockerfile -t grove .
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build

RUN npm install -g pnpm@12.21.0
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter=@petalnet/grove... --ignore-scripts
WORKDIR /repo/apps/grove
RUN pnpm exec svelte-kit sync && pnpm build
WORKDIR /repo
RUN pnpm deploy --filter=@petalnet/grove --prod --config.inject-workspace-packages=true /out

FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
# Grove starts each thread's engine as a sibling container through the host's Docker socket
# (Docker-outside-of-Docker), so it needs only the CLI, not a daemon.
RUN apk add --no-cache docker-cli
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/grove/build ./build
COPY --from=build /repo/apps/grove/migrations ./migrations
ENV NODE_ENV=production
EXPOSE 3000
# Apply reviewed migrations before serving; the runner refuses changed history.
CMD ["sh", "-c", "node migrations/runner.ts up && exec node build"]
