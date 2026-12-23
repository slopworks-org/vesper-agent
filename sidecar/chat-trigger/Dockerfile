FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/cache/hf \
    PRELOAD_MODEL_DIR=/opt/chat-trigger-models \
    TRIGGER_HOST=0.0.0.0 \
    TRIGGER_PORT=8788

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

ARG PRELOAD_MODEL_VARIANT=""
ARG PRELOAD_MODEL_REPO="slopworks/chat-trigger"
RUN if [ -n "$PRELOAD_MODEL_VARIANT" ]; then \
      mkdir -p "$PRELOAD_MODEL_DIR" && \
      PRELOAD_MODEL_REPO="$PRELOAD_MODEL_REPO" \
      PRELOAD_MODEL_VARIANT="$PRELOAD_MODEL_VARIANT" \
      python -c "import os; from huggingface_hub import snapshot_download; snapshot_download(repo_id=os.environ['PRELOAD_MODEL_REPO'], allow_patterns=[f\"models/{os.environ['PRELOAD_MODEL_VARIANT']}/*\"], local_dir=os.environ['PRELOAD_MODEL_DIR'])" && \
      rm -rf "$PRELOAD_MODEL_DIR/.cache" && \
      chmod -R a+rX "$PRELOAD_MODEL_DIR"; \
    fi

RUN groupadd --gid 1000 app && \
    useradd --uid 1000 --gid 1000 --create-home --shell /bin/sh app && \
    mkdir -p /cache/hf && \
    chown -R app:app /cache /app

COPY server.py ./server.py

USER app

EXPOSE 8788/tcp

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8788/health', timeout=3).read()"]

CMD ["python", "/app/server.py"]
