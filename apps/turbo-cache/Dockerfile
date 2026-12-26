FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /app
COPY package.json ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @petalnet/turbo-cache...
RUN pnpm --filter @petalnet/turbo-cache build
RUN pnpm --filter @petalnet/turbo-cache deploy --prod --config.inject-workspace-packages=true /out

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
WORKDIR /app
COPY --from=build --chown=node:node /out ./
RUN mkdir -m 1777 /state
USER node
EXPOSE 3001
CMD ["node", "dist/src/main.js"]
