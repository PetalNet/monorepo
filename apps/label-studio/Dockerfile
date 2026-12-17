# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Build from the repository root: docker build -f apps/label-studio/Dockerfile -t label-studio .
FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& npm install -g pnpm@12.16.1
WORKDIR /workspace
COPY . .
RUN CI=true pnpm install --frozen-lockfile --filter @petalnet/label-studio \
	&& pnpm --filter @petalnet/label-studio build
# A filtered install still links the workspace root's dev tooling. Ship only the production
# dependency tree of label-studio, which adapter-node leaves external.
RUN CI=true pnpm --filter @petalnet/label-studio deploy --prod /prod

FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
ARG MONOREPO_SHA=unknown
LABEL org.opencontainers.image.source=https://github.com/PetalNet/monorepo
LABEL org.opencontainers.image.revision=$MONOREPO_SHA
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 LABEL_STUDIO_DATA_DIR=/app/data BODY_SIZE_LIMIT=8M
COPY --from=build /prod/node_modules /workspace/apps/label-studio/node_modules
COPY --from=build /workspace/apps/label-studio/package.json /workspace/apps/label-studio/package.json
COPY --from=build /workspace/apps/label-studio/build /workspace/apps/label-studio/build
WORKDIR /workspace/apps/label-studio
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["node", "build"]
