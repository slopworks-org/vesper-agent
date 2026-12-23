#!/usr/bin/env python3
"""
CPU-only HTTP inference sidecar for the proactive group-chat trigger classifier.

Preprocessing, formatting, and ONNX INT8 inference logic adapted from
slopworks/chat-trigger (https://huggingface.co/slopworks/chat-trigger),
licensed under Apache-2.0.

Uses only the Python standard library for HTTP serving and preprocessing.
ML dependencies (onnxruntime, tokenizers, numpy, huggingface_hub) are imported
lazily when loading the ONNX model.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import signal
import socket
import sys
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Protocol, Sequence
from urllib.parse import urlparse

ACTIVE_CLASSES = ("react", "reply_world", "reply_memory", "reply_social")

# Exact media tokens expected by the trained slopworks/chat-trigger model.
# Do not translate: the encoder was trained on these literal strings.
MEDIA_LABELS = {
    "photo": "фото",
    "sticker": "стикер",
    "voice_message": "голосовое",
    "animation": "гиф",
    "video_message": "кружок",
    "video_file": "видео",
    "file": "файл",
    "audio_file": "аудио",
    "poll": "опрос",
    "location": "локация",
}

MAX_BODY_BYTES = 256 * 1024
REQUEST_TIMEOUT_SEC = 10
DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8788
DEFAULT_MODEL_REPO = "slopworks/chat-trigger"
DEFAULT_MODEL_VARIANT = "rumodernbert-base"
DEFAULT_CPU_THREADS = 2
DEFAULT_HF_HOME = "/cache/hf"
DEFAULT_PRELOAD_DIR = "/opt/chat-trigger-models"

VARIANT_PATTERN = re.compile(r"^[a-zA-Z0-9._-]+$")

logger = logging.getLogger("chat-trigger")


@dataclass
class ChatMessage:
    msg_id: int
    ts: int
    sender_id: str
    text: str = ""
    is_bot: bool = False
    reply_to_id: int | None = None
    reply_to_text: str | None = None
    media: str | None = None
    sticker_emoji: str | None = None
    forwarded: bool = False


@dataclass
class TriggerDecision:
    action: str  # "silent" | "react" | "reply_world" | "reply_memory" | "reply_social"
    probabilities: dict[str, float]
    skipped_reason: str | None = None


class TriggerEngine(Protocol):
    max_ctx_msgs: int
    thresholds: dict[str, float]

    def predict(
        self,
        messages: Sequence[ChatMessage],
        thresholds: dict[str, float] | None = None,
    ) -> TriggerDecision: ...


def is_slash_command(text: str) -> bool:
    return bool(re.match(r"^/[a-zA-Z0-9_]+", (text or "").strip()))


def _url_domain(url: str) -> str:
    cleaned = re.sub(r"[.,;:!?)]+$", "", url)
    try:
        host = (urlparse(cleaned).hostname or "").lower()
        host = re.sub(r"^www\.", "", host)
        return f"[url: {host}]" if host else "[url]"
    except Exception:
        return "[url]"


def sanitize_text(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    s = re.sub(
        r"https?://[^\s<>()]+",
        lambda m: _url_domain(m.group(0)),
        s,
        flags=re.IGNORECASE,
    )
    s = re.sub(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}", "[email]", s)
    s = re.sub(r"(^|[\s(\[{\"'\u00ab])@[a-zA-Z0-9_]{3,32}\b", r"\1@user", s)
    s = re.sub(
        r"(?:\+?\d[\s\-()]*){10,13}\d",
        lambda m: "[phone]" if 10 <= len(re.sub(r"\D", "", m.group(0))) <= 13 else m.group(0),
        s,
    )
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s[:700].rstrip() + "…" if len(s) > 700 else s


def format_gap(sec: int | None) -> str:
    if sec is None or sec < 0:
        return ""
    if sec < 60:
        return f"+{sec}s"
    if sec < 3600:
        return f"+{sec // 60}m"
    if sec < 86400:
        h, m = sec // 3600, (sec % 3600) // 60
        return f"+{h}h {m}m" if m >= 10 else f"+{h}h"
    return f"+{sec // 86400}d"


def _msg_tags(m: ChatMessage) -> list[str]:
    tags: list[str] = []
    if m.forwarded:
        # Literal token matching the trained model's input vocabulary.
        tags.append("переслано")
    if m.media:
        lbl = MEDIA_LABELS.get(m.media, m.media)
        if m.media == "sticker" and m.sticker_emoji:
            tags.append(f"{lbl} {m.sticker_emoji}")
        else:
            tags.append(lbl)
    return tags


def format_window_pair(
    messages: Sequence[ChatMessage],
    max_ctx_msgs: int = 8,
) -> tuple[str, str]:
    """
    Convert chronological messages (last element is TARGET) into an anonymized
    (target_str, context_str) pair matching the slopworks/chat-trigger format.
    """
    target = messages[-1]
    ctx = list(messages[:-1])[-max_ctx_msgs:]

    speakers: dict[str, str] = {}

    def speaker_label(m: ChatMessage) -> str:
        if m.is_bot:
            return "BOT"
        if m.sender_id not in speakers:
            speakers[m.sender_id] = f"U{len(speakers) + 1}"
        return speakers[m.sender_id]

    n_ctx = len(ctx)
    id_to_rel = {m.msg_id: -(n_ctx - i) for i, m in enumerate(ctx)}

    def fmt_line(m: ChatMessage, prev_ts: int | None, rel_idx: int | None) -> str:
        meta: list[str] = []
        if rel_idx is not None:
            meta.append(str(rel_idx))
        if prev_ts is not None:
            g = format_gap(max(0, m.ts - prev_ts))
            if g:
                meta.append(g)
        if m.reply_to_id is not None:
            if m.reply_to_id in id_to_rel:
                meta.append(f"↪{id_to_rel[m.reply_to_id]}")
            elif m.reply_to_text:
                snip = sanitize_text(m.reply_to_text).replace("\n", " ")[:80]
                meta.append(f"↪«{snip}»")
            else:
                meta.append("↪earlier")

        sp = speaker_label(m)
        tags = _msg_tags(m)
        tag_str = f" [{', '.join(tags)}]" if tags else ""
        body = sanitize_text(m.text)
        if rel_idx is None and len(body) > 450:
            body = body[:450].rstrip() + "…"
        head = f"[{' '.join(meta)}] " if meta else ""
        return f"{head}{sp}{tag_str}: {body}".rstrip()

    ctx_lines: list[str] = []
    prev_ts: int | None = None
    for i, m in enumerate(ctx):
        ctx_lines.append(fmt_line(m, prev_ts, -(n_ctx - i)))
        prev_ts = m.ts

    target_str = fmt_line(target, prev_ts, None)
    context_str = "\n".join(ctx_lines)
    if len(context_str) > 1200:
        context_str = context_str[-1200:]
    return target_str, context_str


def check_prefilters(messages: Sequence[ChatMessage]) -> TriggerDecision | None:
    """Apply deterministic skip rules before invoking the ONNX model."""
    zero_probs = {c: 0.0 for c in ACTIVE_CLASSES}
    if not messages:
        return TriggerDecision("silent", zero_probs, "empty_window")
    target = messages[-1]
    if target.is_bot:
        return TriggerDecision("silent", zero_probs, "bot_sender")
    if is_slash_command(target.text):
        return TriggerDecision("silent", zero_probs, "slash_command")
    if not sanitize_text(target.text):
        return TriggerDecision("silent", zero_probs, "no_text")
    return None


def _resolve_sep_token_id(tok_obj: Any, tok_dir: Path) -> int:
    tok_cfg_path = tok_dir / "tokenizer_config.json"
    if tok_cfg_path.exists():
        tok_cfg = json.loads(tok_cfg_path.read_text(encoding="utf-8"))
        sep = tok_cfg.get("sep_token")
        if isinstance(sep, dict):
            sep = sep.get("content")
        if isinstance(sep, str):
            sid = tok_obj.token_to_id(sep)
            if sid is not None:
                return int(sid)
    for candidate in ("[SEP]", "</s>"):
        sid = tok_obj.token_to_id(candidate)
        if sid is not None:
            return int(sid)
    raise ValueError(f"Could not determine separator token ID from {tok_dir}")


def _load_pair_tokenizer(tok_dir: Path, max_length: int):
    """Compatible with both tokenizers >= 1.0 (compile API) and tokenizers 0.x."""
    import tokenizers
    from tokenizers import Tokenizer

    raw = Tokenizer.from_file(str(tok_dir / "tokenizer.json"))
    if hasattr(raw, "compile"):
        raw.padding = None
        if hasattr(tokenizers, "Truncation"):
            raw.truncation = tokenizers.Truncation(
                max_length=max_length, strategy="longest_first"
            )
        compiled = raw.compile()
        sep_id = _resolve_sep_token_id(compiled, tok_dir)
        return (lambda a, b: compiled.encode((a, b))), sep_id

    raw.no_padding()
    raw.enable_truncation(max_length=max_length, strategy="longest_first")
    sep_id = _resolve_sep_token_id(raw, tok_dir)
    return (lambda a, b: raw.encode(a, b)), sep_id


def resolve_model_dir(
    model_repo: str,
    variant: str,
    explicit_model_dir: str | None = None,
    preload_dir: str | None = None,
) -> Path:
    """Resolve model directory from disk, preloaded image layer, or HF Hub."""
    if not VARIANT_PATTERN.match(variant):
        raise ValueError(f"Invalid TRIGGER_MODEL_VARIANT: {variant!r}")

    if explicit_model_dir:
        candidate = Path(explicit_model_dir)
        if candidate.is_dir():
            logger.info("Loading model from TRIGGER_MODEL_DIR=%s", candidate)
            return candidate
        logger.warning(
            "TRIGGER_MODEL_DIR=%s does not exist; falling back to download",
            candidate,
        )

    if preload_dir:
        preloaded = Path(preload_dir) / "models" / variant
        if preloaded.is_dir() and (preloaded / "model_int8.onnx").is_file():
            logger.info("Loading preloaded model variant from %s", preloaded)
            return preloaded

    from huggingface_hub import snapshot_download

    logger.info("Downloading %s (models/%s/*) from Hugging Face Hub", model_repo, variant)
    local_root = Path(
        snapshot_download(
            repo_id=model_repo,
            allow_patterns=[f"models/{variant}/*"],
        )
    )
    return local_root / "models" / variant


class OnnxProactiveTrigger:
    """CPU-only ONNX INT8 trigger classifier with independent per-action thresholds."""

    def __init__(
        self,
        model_dir: str | Path,
        thresholds: dict[str, float] | None = None,
        cpu_threads: int = DEFAULT_CPU_THREADS,
    ):
        import numpy as np
        import onnxruntime as ort

        self._np = np
        self._lock = threading.Lock()
        self.model_dir = Path(model_dir)
        self.config = json.loads(
            (self.model_dir / "config.json").read_text(encoding="utf-8")
        )
        self.max_length: int = int(self.config.get("max_length", 320))
        self.max_ctx_msgs: int = int(self.config.get("eval_max_ctx_msgs", 8))

        default_th = self.config.get("thresholds", {})
        self.thresholds = {
            c: float((thresholds or {}).get(c, default_th.get(c, 0.5)))
            for c in ACTIVE_CLASSES
        }

        tok_dir = self.model_dir / "tokenizer"
        self._encode_pair, self.sep_id = _load_pair_tokenizer(tok_dir, self.max_length)

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, int(cpu_threads))
        opts.inter_op_num_threads = 1
        self.session = ort.InferenceSession(
            str(self.model_dir / "model_int8.onnx"),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )

    @classmethod
    def from_env_or_hub(
        cls,
        model_repo: str = DEFAULT_MODEL_REPO,
        variant: str = DEFAULT_MODEL_VARIANT,
        explicit_model_dir: str | None = None,
        preload_dir: str | None = DEFAULT_PRELOAD_DIR,
        thresholds: dict[str, float] | None = None,
        cpu_threads: int = DEFAULT_CPU_THREADS,
    ) -> "OnnxProactiveTrigger":
        model_dir = resolve_model_dir(
            model_repo=model_repo,
            variant=variant,
            explicit_model_dir=explicit_model_dir,
            preload_dir=preload_dir,
        )
        return cls(model_dir, thresholds=thresholds, cpu_threads=cpu_threads)

    def predict(
        self,
        messages: Sequence[ChatMessage],
        thresholds: dict[str, float] | None = None,
    ) -> TriggerDecision:
        skipped = check_prefilters(messages)
        if skipped is not None:
            return skipped

        np = self._np
        target_str, context_str = format_window_pair(messages, self.max_ctx_msgs)
        enc = self._encode_pair(target_str, context_str)

        input_ids = np.array([enc.ids], dtype=np.int64)
        attention_mask = np.array([enc.attention_mask], dtype=np.int64)

        seps = np.where(input_ids[0] == self.sep_id)[0]
        end = int(seps[0]) if len(seps) > 0 else input_ids.shape[1]
        target_mask = np.zeros_like(input_ids, dtype=np.float32)
        if end > 1:
            target_mask[0, 1:end] = 1.0
        else:
            target_mask[0, 0] = 1.0

        with self._lock:
            logits = self.session.run(
                None,
                {
                    "input_ids": input_ids,
                    "attention_mask": attention_mask,
                    "target_mask": target_mask,
                },
            )[0][0]

        clipped = np.clip(logits, -60.0, 60.0)
        probs_arr = 1.0 / (1.0 + np.exp(-clipped))
        probs = {c: round(float(probs_arr[i]), 4) for i, c in enumerate(ACTIVE_CLASSES)}

        th = {**self.thresholds, **(thresholds or {})}
        best_action = "silent"
        best_margin = 0.0
        for c in ACTIVE_CLASSES:
            margin = probs[c] - th[c]
            if margin >= best_margin:
                best_margin = margin
                best_action = c

        return TriggerDecision(action=best_action, probabilities=probs)


class ModelState:
    """Thread-safe container tracking async model load lifecycle."""

    def __init__(self, variant: str, model_repo: str, engine: TriggerEngine | None = None):
        self._lock = threading.Lock()
        self.variant = variant
        self.model_repo = model_repo
        self._engine: TriggerEngine | None = engine
        self._status: str = "ok" if engine is not None else "loading"
        self._error: str | None = None

    def set_ready(self, engine: TriggerEngine) -> None:
        with self._lock:
            self._engine = engine
            self._status = "ok"
            self._error = None

    def set_error(self, error: str) -> None:
        with self._lock:
            self._engine = None
            self._status = "error"
            self._error = error

    def snapshot(self) -> tuple[str, TriggerEngine | None, str | None]:
        with self._lock:
            return self._status, self._engine, self._error


def _get_field(obj: dict[str, Any], camel: str, snake: str, default: Any = None) -> Any:
    if camel in obj:
        return obj[camel]
    if snake in obj:
        return obj[snake]
    return default


def _parse_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"Field '{field}' must be a number")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"Field '{field}' must be finite")
    return int(value)


def _parse_optional_int(value: Any, field: str) -> int | None:
    if value is None:
        return None
    return _parse_int(value, field)


def _parse_optional_str(value: Any, field: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"Field '{field}' must be a string or null")
    return value


def _parse_bool(value: Any, field: str, default: bool = False) -> bool:
    if value is None:
        return default
    if not isinstance(value, bool):
        raise ValueError(f"Field '{field}' must be a boolean")
    return value


def parse_predict_payload(data: Any) -> tuple[list[ChatMessage], dict[str, float] | None]:
    if not isinstance(data, dict):
        raise ValueError("Request body must be a JSON object")

    raw_messages = data.get("messages")
    if not isinstance(raw_messages, list) or len(raw_messages) == 0:
        raise ValueError("Field 'messages' must be a non-empty array")

    messages: list[ChatMessage] = []
    for idx, item in enumerate(raw_messages):
        if not isinstance(item, dict):
            raise ValueError(f"messages[{idx}] must be an object")

        raw_msg_id = _get_field(item, "msgId", "msg_id")
        if raw_msg_id is None:
            raise ValueError(f"messages[{idx}].msgId is required")
        msg_id = _parse_int(raw_msg_id, f"messages[{idx}].msgId")

        raw_ts = item.get("ts")
        if raw_ts is None:
            raise ValueError(f"messages[{idx}].ts is required")
        ts = _parse_int(raw_ts, f"messages[{idx}].ts")

        raw_sender = _get_field(item, "senderId", "sender_id")
        if raw_sender is None:
            raise ValueError(f"messages[{idx}].senderId is required")
        sender_id = str(raw_sender)

        raw_text = item.get("text", "")
        if raw_text is None:
            text = ""
        elif isinstance(raw_text, str):
            text = raw_text
        else:
            raise ValueError(f"messages[{idx}].text must be a string")

        messages.append(
            ChatMessage(
                msg_id=msg_id,
                ts=ts,
                sender_id=sender_id,
                text=text,
                is_bot=_parse_bool(
                    _get_field(item, "isBot", "is_bot"),
                    f"messages[{idx}].isBot",
                ),
                reply_to_id=_parse_optional_int(
                    _get_field(item, "replyToId", "reply_to_id"),
                    f"messages[{idx}].replyToId",
                ),
                reply_to_text=_parse_optional_str(
                    _get_field(item, "replyToText", "reply_to_text"),
                    f"messages[{idx}].replyToText",
                ),
                media=_parse_optional_str(item.get("media"), f"messages[{idx}].media"),
                sticker_emoji=_parse_optional_str(
                    _get_field(item, "stickerEmoji", "sticker_emoji"),
                    f"messages[{idx}].stickerEmoji",
                ),
                forwarded=_parse_bool(
                    item.get("forwarded"), f"messages[{idx}].forwarded"
                ),
            )
        )

    thresholds: dict[str, float] | None = None
    raw_thresholds = data.get("thresholds")
    if raw_thresholds is not None:
        if not isinstance(raw_thresholds, dict):
            raise ValueError("Field 'thresholds' must be an object")
        thresholds = {}
        for k, v in raw_thresholds.items():
            if k not in ACTIVE_CLASSES:
                raise ValueError(f"Unknown threshold class: {k!r}")
            if isinstance(v, bool) or not isinstance(v, (int, float)):
                raise ValueError(f"Threshold '{k}' must be a number")
            fv = float(v)
            if not math.isfinite(fv):
                raise ValueError(f"Threshold '{k}' must be finite")
            thresholds[k] = fv

    return messages, thresholds


def make_handler(state: ModelState):
    class TriggerHTTPRequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = REQUEST_TIMEOUT_SEC

        def handle_one_request(self) -> None:
            try:
                super().handle_one_request()
            except (TimeoutError, socket.timeout, BrokenPipeError, ConnectionResetError):
                self.close_connection = True

        def log_message(self, format: str, *args: Any) -> None:
            logger.debug("%s - %s", self.address_string(), format % args)

        def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status_code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
            except (TimeoutError, socket.timeout, BrokenPipeError, ConnectionResetError):
                self.close_connection = True

        def do_GET(self) -> None:
            path = urlparse(self.path).path
            if path != "/health":
                self._send_json(404, {"error": "Not found"})
                return

            status, engine, error = state.snapshot()
            if status == "ok" and engine is not None:
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "variant": state.variant,
                        "modelRepo": state.model_repo,
                        "maxCtxMsgs": engine.max_ctx_msgs,
                        "defaultThresholds": dict(engine.thresholds),
                    },
                )
            else:
                self._send_json(
                    503,
                    {
                        "status": status,
                        "error": error,
                    },
                )

        def do_POST(self) -> None:
            path = urlparse(self.path).path
            if path != "/predict":
                self._send_json(404, {"error": "Not found"})
                return

            raw_length = self.headers.get("Content-Length")
            if raw_length is None:
                self._send_json(400, {"error": "Missing Content-Length header"})
                return
            try:
                content_length = int(raw_length)
            except ValueError:
                self._send_json(400, {"error": "Invalid Content-Length header"})
                return
            if content_length < 0:
                self._send_json(400, {"error": "Invalid Content-Length header"})
                return
            if content_length > MAX_BODY_BYTES:
                self._send_json(
                    413, {"error": f"Request body exceeds {MAX_BODY_BYTES} bytes"}
                )
                return

            try:
                raw_body = self.rfile.read(content_length)
            except (TimeoutError, socket.timeout):
                self.close_connection = True
                self._send_json(408, {"error": "Request body read timed out"})
                return
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
                return
            try:
                payload = json.loads(raw_body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                self._send_json(400, {"error": f"Invalid JSON: {exc}"})
                return

            try:
                messages, thresholds = parse_predict_payload(payload)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return

            status, engine, error = state.snapshot()
            if status != "ok" or engine is None:
                self._send_json(
                    503,
                    {
                        "status": status,
                        "error": error or "Model is not ready yet",
                    },
                )
                return

            t0 = time.perf_counter()
            skipped = check_prefilters(messages)
            if skipped is not None:
                decision = skipped
            else:
                try:
                    decision = engine.predict(messages, thresholds=thresholds)
                except Exception as exc:
                    logger.exception("Inference failed")
                    self._send_json(500, {"error": f"Inference failed: {exc}"})
                    return

            latency_ms = int(round((time.perf_counter() - t0) * 1000))
            self._send_json(
                200,
                {
                    "action": decision.action,
                    "probabilities": decision.probabilities,
                    "skippedReason": decision.skipped_reason,
                    "latencyMs": latency_ms,
                    "variant": state.variant,
                },
            )

    return TriggerHTTPRequestHandler


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def create_server(host: str, port: int, state: ModelState) -> ReusableThreadingHTTPServer:
    return ReusableThreadingHTTPServer((host, port), make_handler(state))


def main() -> int:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stdout,
    )

    os.environ.setdefault("HF_HOME", DEFAULT_HF_HOME)

    host = os.environ.get("TRIGGER_HOST", DEFAULT_HOST)
    port = int(os.environ.get("TRIGGER_PORT", str(DEFAULT_PORT)))
    model_repo = os.environ.get("TRIGGER_MODEL_REPO", DEFAULT_MODEL_REPO)
    variant = os.environ.get("TRIGGER_MODEL_VARIANT", DEFAULT_MODEL_VARIANT)
    explicit_model_dir = os.environ.get("TRIGGER_MODEL_DIR") or None
    preload_dir = os.environ.get("PRELOAD_MODEL_DIR", DEFAULT_PRELOAD_DIR) or None
    cpu_threads = int(os.environ.get("TRIGGER_CPU_THREADS", str(DEFAULT_CPU_THREADS)))

    state = ModelState(variant=variant, model_repo=model_repo)
    server = create_server(host, port, state)

    def _load_model() -> None:
        t0 = time.perf_counter()
        try:
            engine = OnnxProactiveTrigger.from_env_or_hub(
                model_repo=model_repo,
                variant=variant,
                explicit_model_dir=explicit_model_dir,
                preload_dir=preload_dir,
                cpu_threads=cpu_threads,
            )
            state.set_ready(engine)
            elapsed = int(round((time.perf_counter() - t0) * 1000))
            logger.info(
                "Model ready: repo=%s variant=%s maxCtxMsgs=%d thresholds=%s loadMs=%d",
                model_repo,
                variant,
                engine.max_ctx_msgs,
                engine.thresholds,
                elapsed,
            )
        except Exception as exc:
            logger.exception("Failed to load model")
            state.set_error(str(exc))

    loader = threading.Thread(target=_load_model, name="model-loader", daemon=True)
    loader.start()

    shutting_down = threading.Event()

    def _handle_signal(signum: int, _frame: Any) -> None:
        if shutting_down.is_set():
            return
        shutting_down.set()
        logger.info("Received signal %d, shutting down", signum)
        # Call shutdown() from a separate thread to avoid deadlocking serve_forever().
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    logger.info("Listening on %s:%d (variant=%s)", host, port, variant)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        logger.info("Server stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
