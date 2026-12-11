# API + worker image. Build from the repository root:
#   docker build -f apps/server/Dockerfile -t flowforge-server .
# The same image runs both processes; the command picks which one (see docker-compose.prod.yml).
FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

# Install workspace dependencies first so this layer is cached until a package.json changes.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
# tsx (a dev dependency) runs the TypeScript sources directly, so dev dependencies are kept.
# Processes start as `node --import tsx …` (not the tsx CLI) so node itself is PID 1 and gets
# SIGTERM from `docker stop`: the API and worker then shut down gracefully.
RUN npm ci -w @flowforge/server -w @flowforge/shared --include=dev --no-audit --no-fund \
 && npm cache clean --force

COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/server apps/server

WORKDIR /app/apps/server
USER node
EXPOSE 4000
CMD ["node", "--import", "tsx", "src/api.ts"]
