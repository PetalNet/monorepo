# Build from the monorepo root:
# docker build -f apps/github-inbox/Dockerfile -t github-inbox .
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build

RUN npm install -g pnpm@12.26.0
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter=@petalnet/github-inbox... --ignore-scripts
WORKDIR /repo/apps/github-inbox
RUN pnpm exec svelte-kit sync && pnpm build
WORKDIR /repo
RUN CI=true pnpm --filter @petalnet/github-inbox deploy --prod /prod --ignore-scripts

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
# Works out interdiffs.
RUN apk add --no-cache git
WORKDIR /app
# The build bundles devDependencies; runtime dependencies stay external in node_modules.
COPY --from=build /prod/node_modules ./node_modules
COPY --from=build /repo/apps/github-inbox/package.json ./package.json
COPY --from=build /repo/apps/github-inbox/build ./build
ENV NODE_ENV=production
USER node
EXPOSE 3000
CMD ["node", "build"]
