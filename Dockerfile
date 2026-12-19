# syntax=docker/dockerfile:1

ARG BUN_VERSION=1.5
ARG ALPINE_VERSION=3.24

# Build stage: install dependencies and compile the bot (with embedded
# Admin Mini App assets) into a standalone Bun 1.5 AOT executable.
FROM oven/bun:${BUN_VERSION}-alpine AS builder
WORKDIR /usr/src/app

# Install dependencies in a separate layer so it stays cached while
# package.json and bun.lock are unchanged. --ignore-scripts skips the
# root `prepare` hook (`lefthook install`), which requires `.git`.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN bun run build --outfile /usr/local/bin/vesper-agent

# Final runtime image: minimal Alpine with only the AOT binary and its
# runtime shared library / TLS certificate dependencies.
FROM alpine:${ALPINE_VERSION} AS release
ARG GIT_COMMIT=""
ENV NODE_ENV=production
ENV GIT_COMMIT=${GIT_COMMIT}
ENV DATABASE_PATH=/data/vesper.sqlite
ENV ADMIN_HOST=0.0.0.0
ENV ADMIN_PORT=8787

RUN apk add --no-cache ca-certificates libgcc libstdc++ \
  && addgroup -g 1000 -S bun \
  && adduser -u 1000 -S -G bun -h /home/bun bun \
  && mkdir -p /data \
  && chown bun:bun /data

COPY --from=builder /usr/local/bin/vesper-agent /usr/local/bin/vesper-agent

USER bun
EXPOSE 8787/tcp
# Liveness signal for `docker run` and orchestrators.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD sh -c 'wget -q --spider "http://127.0.0.1:${ADMIN_PORT:-${PORT:-8787}}/health"' || exit 1
CMD ["/usr/local/bin/vesper-agent"]
