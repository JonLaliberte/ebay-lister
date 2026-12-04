# syntax=docker/dockerfile:1

# ── deps: install everything (dev dependencies are needed to build) ─────────
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Never --omit=optional: sharp's linuxmusl binaries are optional packages.
RUN npm ci --no-audit --no-fund
# Fail here, with a clear error, if npm skipped them (Task 12 Step 6 shows the
# lockfile fix).
RUN node -e "require('sharp')"

# ── build: Next.js standalone output ─────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ── runner: server.js + traced node_modules, non-root ────────────────────────
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATA_DIR=/data
# Photo files. A named volume mounted here takes this owner on first use.
RUN mkdir -p /data && chown node:node /data
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
# SQL migrations, applied by instrumentation.ts on startup (server.js runs
# from /app, so they must be at /app/drizzle).
COPY --from=build --chown=node:node /app/drizzle ./drizzle
# The traced node_modules must carry sharp's native binary and the HEIC
# fallback decoder (a server-external package); fail the build if not.
RUN node -e "require('sharp'); require('heic-convert')"
# Last, so a new commit doesn't invalidate the layers above.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -qO /dev/null http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "server.js"]
