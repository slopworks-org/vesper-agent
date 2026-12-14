# syntax=docker/dockerfile:1

ARG BUN_VERSION=1
FROM oven/bun:${BUN_VERSION}-alpine AS base
WORKDIR /usr/src/app

# Install production dependencies in a separate stage so the layer
# is cached as long as package.json / bun.lock are unchanged.
# --ignore-scripts skips the root `prepare` hook (`lefthook install`),
# which needs devDependencies and `.git` that are not present here.
FROM base AS deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

# Final runtime image: production deps + source. Bun runs TypeScript
# directly, so there is no separate build step.
FROM base AS release
ARG GIT_COMMIT=""
ENV NODE_ENV=production
ENV GIT_COMMIT=${GIT_COMMIT}
ENV DATABASE_PATH=/data/vesper.sqlite
ENV ADMIN_HOST=0.0.0.0
ENV ADMIN_PORT=8787

RUN mkdir -p /data && chown bun:bun /data
COPY --from=deps /usr/src/app/node_modules ./node_modules
COPY . .

USER bun
EXPOSE 8787/tcp
# Liveness signal for `docker run` and orchestrators.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD sh -c 'wget -q --spider "http://127.0.0.1:${ADMIN_PORT:-${PORT:-8787}}/health"' || exit 1
CMD ["bun", "run", "src/index.ts"]
