# syntax=docker/dockerfile:1
# Backend API and worker: one image, two commands (deploy/docker-compose.yml). Builds for the host's architecture,
# so the same file works on Oracle's Arm (aarch64) VMs and on x86.

FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# payload.config.ts validates the environment when it is imported, so the build gets throwaway placeholders. Nothing
# connects to a database during the build; the real values come from the container's environment at run time.
RUN DATABASE_URL=postgres://build:build@127.0.0.1:5432/build \
    PAYLOAD_SECRET=build-only-placeholder-not-a-real-secret \
    RAG_MASTER_SECRET=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    RAG_ENCRYPTION_KEY=v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    NODE_ENV=production \
    npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    NODE_OPTIONS=--no-deprecation \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# The whole app, not a standalone trace: the worker runs src/ through tsx and migrations run through Payload's CLI.
COPY --from=build --chown=node:node /app /app
# Chromium's headless shell, for websites that ask for JavaScript rendering (ADR-064, worker only).
RUN npx playwright-core install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*
USER node
EXPOSE 3003
CMD ["node_modules/.bin/next", "start", "-p", "3003"]
