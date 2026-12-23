# Stage 1: Build Angular 22 production bundle
FROM oven/bun:1-alpine AS web-builder

WORKDIR /build/web

COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile

COPY web/ ./
RUN bunx --bun ng build

# Stage 2: Single-container runtime (Bun + compiled SPA + bundled aria2c)
FROM oven/bun:1-alpine AS runtime

LABEL org.opencontainers.image.title="bro-watch" \
      org.opencontainers.image.description="Self-hosted single-container media catalog, request portal, and Jellyfin library organizer" \
      org.opencontainers.image.source="https://github.com/LTY526/bro-watch" \
      org.opencontainers.image.url="https://github.com/LTY526/bro-watch"

RUN apk add --no-cache \
      aria2 \
      ca-certificates \
      curl \
      shadow \
      su-exec \
      tzdata

WORKDIR /app/server

COPY server/package.json server/bun.lock ./
RUN bun install --frozen-lockfile --production

COPY server/src ./src
COPY server/tsconfig.json ./tsconfig.json
COPY --from=web-builder /build/web/dist/web/browser /app/public
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod +x /usr/local/bin/docker-entrypoint.sh && \
    mkdir -p /config /media

ENV PORT=8080 \
    CONFIG_DIR=/config \
    MEDIA_DIR=/media \
    STATIC_DIR=/app/public \
    COOKIE_SECURE=auto \
    TRUST_PROXY=true \
    PUID=99 \
    PGID=100 \
    UMASK=022 \
    TZ=UTC

EXPOSE 8080

VOLUME ["/config", "/media"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/api/ready" >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
