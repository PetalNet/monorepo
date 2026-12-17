FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
WORKDIR /app
COPY package.json ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @petalnet/turbo-cache...
RUN pnpm --filter @petalnet/turbo-cache build
RUN pnpm --filter @petalnet/turbo-cache deploy --prod --config.inject-workspace-packages=true /out

FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /app
COPY --from=build --chown=node:node /out ./
RUN mkdir -m 1777 /state
USER node
EXPOSE 3001
CMD ["node", "dist/src/main.js"]
