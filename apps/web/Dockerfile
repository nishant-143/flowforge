# Web image: builds the React app, then serves it with Caddy, which also proxies /api to the API
# and gets HTTPS certificates automatically. Build from the repository root:
#   docker build -f apps/web/Dockerfile -t flowforge-web .
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
RUN npm ci -w @flowforge/web -w @flowforge/shared --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN npm run build -w @flowforge/web

FROM caddy:2-alpine
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv
