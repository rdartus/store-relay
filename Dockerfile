ARG RUNTIME_IMAGE=ghcr.io/rdartus/patchright-gpu-runtime:latest

# ---------- Build ----------
FROM --platform=$BUILDPLATFORM node:22-bookworm AS builder
WORKDIR /app
COPY package*.json ./
COPY packages/patchright-kit/package.json ./packages/patchright-kit/package.json
RUN npm ci
COPY tsconfig.json ./
COPY packages/patchright-kit ./packages/patchright-kit
COPY src ./src
RUN npm run build

# ---------- Runtime ----------
FROM ${RUNTIME_IMAGE}
WORKDIR /app

ENV APP_ENTRY=dist/index.js
ENV PROFILE_DIR=/app/profile
ENV ARTIFACTS_DIR=/app/artifacts
ENV SESSION_COOKIES_FILE=/app/secrets/cookies.json

COPY package*.json ./
COPY packages/patchright-kit/package.json ./packages/patchright-kit/package.json
RUN npm ci --omit=dev

COPY --from=builder /app/packages/patchright-kit/dist ./packages/patchright-kit/dist
COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/profile /app/artifacts /app/secrets
