ARG PRELOAD_MODEL_PACKS=""
ARG PRELOAD_MODEL_REPO="TelegramMessenger/TinyASR"

FROM rust:1.92-bookworm AS builder

WORKDIR /build

RUN apt-get update && \
    apt-get install -y --no-install-recommends git ca-certificates && \
    rm -rf /var/lib/apt/lists/*

COPY fetch-tinyasr.sh ./
RUN chmod +x fetch-tinyasr.sh && ./fetch-tinyasr.sh

COPY Cargo.toml Cargo.lock ./
COPY src ./src

RUN cargo build --release --locked

FROM debian:bookworm-slim AS model-fetcher

ARG PRELOAD_MODEL_PACKS
ARG PRELOAD_MODEL_REPO
ENV PRELOAD_MODEL_DIR=/opt/voice-asr-models

RUN set -eu; \
    mkdir -p "$PRELOAD_MODEL_DIR"; \
    if [ -n "$PRELOAD_MODEL_PACKS" ]; then \
      case "$PRELOAD_MODEL_REPO" in \
        */*/*|/*|*/|"") echo "invalid PRELOAD_MODEL_REPO: $PRELOAD_MODEL_REPO" >&2; exit 1 ;; \
        */*) \
          repo_owner="${PRELOAD_MODEL_REPO%%/*}"; \
          repo_name="${PRELOAD_MODEL_REPO#*/}"; \
          case "$repo_owner" in \
            ""|"."|".."|*[!a-zA-Z0-9._-]*) echo "invalid PRELOAD_MODEL_REPO: $PRELOAD_MODEL_REPO" >&2; exit 1 ;; \
          esac; \
          case "$repo_name" in \
            ""|"."|".."|*[!a-zA-Z0-9._-]*) echo "invalid PRELOAD_MODEL_REPO: $PRELOAD_MODEL_REPO" >&2; exit 1 ;; \
          esac; \
          ;; \
        *) echo "invalid PRELOAD_MODEL_REPO: $PRELOAD_MODEL_REPO" >&2; exit 1 ;; \
      esac; \
      apt-get update; \
      apt-get install -y --no-install-recommends curl gzip ca-certificates; \
      rm -rf /var/lib/apt/lists/*; \
      download_gz() { \
        filename="$1"; \
        tmp="$PRELOAD_MODEL_DIR/.${filename}.gz.tmp"; \
        dest="$PRELOAD_MODEL_DIR/${filename}"; \
        url="https://huggingface.co/${PRELOAD_MODEL_REPO}/resolve/main/models/${filename}.gz"; \
        rm -f "$tmp" "$dest"; \
        curl -fsSL "$url" -o "$tmp" && \
        gzip -dc "$tmp" > "$dest" && \
        [ -s "$dest" ] && \
        rm -f "$tmp"; \
      }; \
      OLD_IFS="$IFS"; \
      set -f; \
      IFS=,; \
      for raw_pack in $PRELOAD_MODEL_PACKS; do \
        pack=$(printf '%s' "$raw_pack" | tr -d '[:space:]'); \
        [ -z "$pack" ] && continue; \
        case "$pack" in \
          *[!a-z0-9-]*) echo "invalid pack name: $pack" >&2; exit 1 ;; \
        esac; \
        echo "Preloading ${pack}.tzf from ${PRELOAD_MODEL_REPO}..."; \
        download_gz "${pack}.tzf"; \
      done; \
      IFS="$OLD_IFS"; \
      set +f; \
      for shared in silero_vad.onnx tinylid.bin tinypar.tpar; do \
        echo "Preloading ${shared} from ${PRELOAD_MODEL_REPO}..."; \
        download_gz "$shared"; \
      done; \
      chmod -R a+rX "$PRELOAD_MODEL_DIR"; \
    fi

FROM debian:bookworm-slim AS runtime

ENV ASR_HOST=0.0.0.0 \
    ASR_PORT=8790 \
    PRELOAD_MODEL_DIR=/opt/voice-asr-models \
    ASR_CACHE_DIR=/cache/tinyasr

RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 1000 app && \
    useradd --uid 1000 --gid 1000 --create-home --shell /bin/sh app && \
    mkdir -p /app /cache/tinyasr /opt/voice-asr-models && \
    chown -R app:app /app /cache/tinyasr

WORKDIR /app

COPY --from=builder /build/target/release/voice-asr /app/voice-asr
COPY --from=model-fetcher /opt/voice-asr-models /opt/voice-asr-models

RUN chmod 755 /app/voice-asr && chmod -R a+rX /opt/voice-asr-models

USER app

EXPOSE 8790/tcp

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["/app/voice-asr", "--healthcheck"]

CMD ["/app/voice-asr"]
