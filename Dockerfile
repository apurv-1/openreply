# Web, worker and migrations share this image. See compose.production.yml.
FROM node:24.18.1-trixie-slim AS deps
WORKDIR /app
# Prisma's schema engine needs OpenSSL at runtime.
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY . .
# Placeholders that let `prisma generate` and `next build` run without a database, the same values CI uses
# (.github/workflows/ci.yml). The real values come from .env at runtime.
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build \
    REDIS_URL=redis://localhost:6379 \
    NEXTAUTH_URL=http://localhost:3000 \
    NEXTAUTH_SECRET=build-time-placeholder-secret \
    ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000 \
    NEXT_TELEMETRY_DISABLED=1
RUN npm run build
# Drop the build and test tooling. prisma (for `migrate deploy`) and tsx (for the worker) are runtime dependencies.
RUN npm prune --omit=dev

FROM node:24.18.1-trixie-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 NPM_CONFIG_UPDATE_NOTIFIER=false
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 3000
CMD ["./node_modules/.bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
