# Build from the monorepo root:
# docker build -f apps/chaos/Dockerfile --build-arg MONOREPO_SHA="$SHA" -t "chaos:$SHA" .
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS build

RUN npm install -g pnpm@12.21.0
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter=@petalnet/chaos... --ignore-scripts
WORKDIR /repo/apps/chaos
RUN pnpm exec svelte-kit sync && pnpm build

# adapter-node bundles every dependency, so the runtime image needs no node_modules.
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb
ARG MONOREPO_SHA=unknown
LABEL org.opencontainers.image.source=https://github.com/PetalNet/monorepo
LABEL org.opencontainers.image.revision=$MONOREPO_SHA
WORKDIR /app
COPY --from=build /repo/apps/chaos/build ./build
RUN echo '{"type":"module"}' > package.json && mkdir data && chown node:node data
ENV NODE_ENV=production CHAOS_DATA_DIR=/app/data
USER node
EXPOSE 3000
CMD ["node", "build"]
