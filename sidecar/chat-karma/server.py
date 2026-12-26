#!/usr/bin/env python3
"""
CPU-only HTTP inference sidecar for bot-directed toxicity & karma classification.

Preprocessing, formatting, and ONNX quantized inference logic adapted from
slopworks/chat-karma (https://huggingface.co/slopworks/chat-karma),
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

SEVERITY_CLASSES = ("none", "mild", "moderate", "severe")
CATEGORY_CLASSES = ("none", "insult", "harassment", "provocation")

MAX_BODY_BYTES = 256 * 1024
REQUEST_TIMEOUT_SEC = 10
DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8789
DEFAULT_MODEL_REPO = "slopworks/chat-karma"
DEFAULT_MODEL_VARIANT = "rumodernbert-base"
DEFAULT_CPU_THREADS = 2
DEFAULT_HF_HOME = "/cache/hf"
DEFAULT_PRELOAD_DIR = "/opt/chat-karma-models"

VARIANT_PATTERN = re.compile(r"^[a-zA-Z0-9._-]+$")

logger = logging.getLogger("chat-karma")


@dataclass
class KarmaEvaluation:
    toxic: bool
    confidence: float
    severity: str | None
    category: str | None
    severity_probs: dict[str, float]
    category_probs: dict[str, float]


class KarmaEngine(Protocol):
    max_ctx_msgs: int
    default_threshold: float

    def evaluate(
        self,
        trigger_message: str,
        recent_context: Sequence[str] = (),
        sender_name: str = "U1",
        bot_username: str | None = None,
        confidence_threshold: float | None = None,
    ) -> KarmaEvaluation: ...


def _clean_utf8(s: str) -> str:
    return s.replace("\x00", "").encode("utf-8", "ignore").decode("utf-8")


def _url_domain(url: str) -> str:
    cleaned = re.sub(r"[.,;:!?)]+$", "", url)
    try:
        host = (urlparse(cleaned).hostname or "").lower()
        host = re.sub(r"^www\.", "", host)
        return f"[url: {host}]" if host else "[url]"
    except Exception:
        return "[url]"


def sanitize_text(raw: str) -> str:
    s = _clean_utf8((raw or "").strip())
    if not s:
        return ""
    s = re.sub(
        r"https?://[^\s<>()]+",
        lambda m: _url_domain(m.group(0)),
        s,
        flags=re.IGNORECASE,
    )
    s = re.sub(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}", "[email]", s)
    s = re.sub(
        r"(?:\+?\d[\s\-()]*){10,13}\d",
        lambda m: "[phone]" if 10 <= len(re.sub(r"\D", "", m.group(0))) <= 13 else m.group(0),
        s,
    )
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s


def format_karma_pair(
    trigger_message: str,
    recent_context: Sequence[str] = (),
    sender_name: str = "U1",
    bot_username: str | None = None,
    max_ctx: int = 5,
) -> tuple[str, str]:
    """
    Convert an incoming bot-triggering message + recent thread turns into an
    anonymized (target_str, context_str) pair matching slopworks/chat-karma.
    """
    bot_bare = _clean_utf8((bot_username or "").strip()).lstrip("@")
    sender_raw = _clean_utf8((sender_name or "U1").strip())
    ctx_raw = [_clean_utf8(str(x).strip()) for x in recent_context if str(x).strip()]
    if max_ctx > 0 and len(ctx_raw) > max_ctx:
        ctx_raw = ctx_raw[-max_ctx:]

    def norm_bot_mentions(text: str) -> str:
        text = sanitize_text(text)
        if bot_bare and bot_bare.upper() != "BOT":
            text = re.sub(rf"@{re.escape(bot_bare)}\b", "@BOT", text, flags=re.IGNORECASE)
        text = re.sub(
            r"(^|[\s(\[{\"'\u00ab])@(?!BOT\b)[a-zA-Z0-9_]{3,32}\b",
            r"\1@user",
            text,
        )
        return text

    other_map: dict[str, str] = {}

    def map_speaker(sp: str) -> str:
        s = sp.strip()
        sl = s.lower()
        if sl in ("@bot", "bot") or (
            bot_bare and sl in (bot_bare.lower(), f"@{bot_bare.lower()}")
        ):
            return "BOT"
        if s == sender_raw:
            return "SENDER"
        if s not in other_map:
            other_map[s] = f"U{len(other_map) + 1}"
        return other_map[s]

    ctx_lines: list[str] = []
    n_ctx = len(ctx_raw)
    for i, line in enumerate(ctx_raw):
        rel = -(n_ctx - i)
        if ":" in line:
            sp_part, body = line.split(":", 1)
            if len(sp_part.strip()) <= 40:
                sp = map_speaker(sp_part)
                ctx_lines.append(f"[{rel}] {sp}: {norm_bot_mentions(body)}")
                continue
        ctx_lines.append(f"[{rel}] {norm_bot_mentions(line)}")

    trig_clean = norm_bot_mentions(trigger_message)
    if len(trig_clean) > 550:
        trig_clean = trig_clean[:550].rstrip() + "…"
    target_str = f"SENDER: {trig_clean}"

    context_str = "\n".join(ctx_lines)
    if len(context_str) > 1200:
        context_str = context_str[-1200:]
    return target_str, context_str


def _resolve_sep_token_id(tok_obj: Any, tok_dir: Path) -> int:
    tok_cfg_path = tok_dir / "tokenizer_config.json"
    if tok_cfg_path.exists():
        tok_cfg = json.loads(tok_cfg_path.read_text(encoding="utf-8"))
        for key in ("sep_token", "eos_token"):
            tok = tok_cfg.get(key)
            if isinstance(tok, dict):
                tok = tok.get("content")
            if isinstance(tok, str):
                sid = tok_obj.token_to_id(tok)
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
        raise ValueError(f"Invalid KARMA_MODEL_VARIANT: {variant!r}")

    if explicit_model_dir:
        candidate = Path(explicit_model_dir)
        if candidate.is_dir():
            logger.info("Loading model from KARMA_MODEL_DIR=%s", candidate)
            return candidate
        logger.warning(
            "KARMA_MODEL_DIR=%s does not exist; falling back to download",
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


class OnnxKarmaClassifier:
    """CPU-only ONNX quantized classifier for bot-directed toxicity & karma."""

    def __init__(
        self,
        model_dir: str | Path,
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
        self.max_ctx_msgs: int = int(self.config.get("eval_max_ctx_msgs", 5))
        self.temperature: float = float(self.config.get("temperature", 1.0))
        self.default_threshold: float = float(self.config.get("tuned_threshold", 0.52))

        tok_dir = self.model_dir / "tokenizer"
        self._encode_pair, self.sep_id = _load_pair_tokenizer(tok_dir, self.max_length)

        onnx_path = self.model_dir / "model_int8.onnx"
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = cpu_threads
        opts.inter_op_num_threads = 1
        self.session = ort.InferenceSession(
            str(onnx_path),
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
        cpu_threads: int = DEFAULT_CPU_THREADS,
    ) -> "OnnxKarmaClassifier":
        model_dir = resolve_model_dir(
            model_repo=model_repo,
            variant=variant,
            explicit_model_dir=explicit_model_dir,
            preload_dir=preload_dir,
        )
        return cls(model_dir, cpu_threads=cpu_threads)

    def evaluate(
        self,
        trigger_message: str,
        recent_context: Sequence[str] = (),
        sender_name: str = "U1",
        bot_username: str | None = None,
        confidence_threshold: float | None = None,
    ) -> KarmaEvaluation:
        if not (trigger_message or "").strip():
            return KarmaEvaluation(False, 0.0, None, None, {}, {})

        np = self._np
        t_str, c_str = format_karma_pair(
            trigger_message=trigger_message,
            recent_context=recent_context,
            sender_name=sender_name,
            bot_username=bot_username,
            max_ctx=self.max_ctx_msgs,
        )
        enc = self._encode_pair(t_str, c_str)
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

        p_dir = float(
            1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, float(logits[0]) / self.temperature))))
        )

        def _softmax(v: Any) -> Any:
            z = v - np.max(v)
            e = np.exp(z)
            return e / np.sum(e)

        p_sev = _softmax(logits[1:5])
        p_cat = _softmax(logits[5:9])

        sev_dict = {k: round(float(p_sev[i]), 4) for i, k in enumerate(SEVERITY_CLASSES)}
        cat_dict = {k: round(float(p_cat[i]), 4) for i, k in enumerate(CATEGORY_CLASSES)}

        sev_choice = SEVERITY_CLASSES[int(np.argmax(p_sev))]
        cat_choice = CATEGORY_CLASSES[int(np.argmax(p_cat))]

        conf_th = (
            self.default_threshold
            if confidence_threshold is None
            else float(confidence_threshold)
        )
        p_any_sev = float(1.0 - float(p_sev[0]))
        toxic = bool(p_dir >= conf_th and p_any_sev >= 0.50)
        if toxic and sev_choice == "none":
            sev_choice = SEVERITY_CLASSES[1 + int(np.argmax(p_sev[1:]))]
        if toxic and cat_choice == "none":
            cat_choice = CATEGORY_CLASSES[1 + int(np.argmax(p_cat[1:]))]

        return KarmaEvaluation(
            toxic=toxic,
            confidence=round(p_dir, 4),
            severity=sev_choice if toxic else None,
            category=cat_choice if toxic else None,
            severity_probs=sev_dict,
            category_probs=cat_dict,
        )


class ModelState:
    def __init__(self, variant: str, model_repo: str):
        self._lock = threading.Lock()
        self.variant = variant
        self.model_repo = model_repo
        self._status = "loading"
        self._engine: KarmaEngine | None = None
        self._error: str | None = None

    def set_ready(self, engine: KarmaEngine) -> None:
        with self._lock:
            self._engine = engine
            self._status = "ok"
            self._error = None

    def set_error(self, error: str) -> None:
        with self._lock:
            self._engine = None
            self._status = "error"
            self._error = error

    def snapshot(self) -> tuple[str, KarmaEngine | None, str | None]:
        with self._lock:
            return self._status, self._engine, self._error


def parse_evaluate_payload(
    payload: Any,
) -> tuple[str, list[str], str, str | None, float | None]:
    if not isinstance(payload, dict):
        raise ValueError("Request body must be a JSON object")

    raw_trigger = payload.get("triggerMessage")
    if not isinstance(raw_trigger, str):
        raise ValueError("triggerMessage must be a string")

    raw_sender = payload.get("senderName", "U1")
    if not isinstance(raw_sender, str):
        raise ValueError("senderName must be a string")

    raw_bot = payload.get("botUsername")
    if raw_bot is not None and not isinstance(raw_bot, str):
        raise ValueError("botUsername must be a string or null")

    raw_ctx = payload.get("recentContext", [])
    if not isinstance(raw_ctx, list) or not all(isinstance(x, str) for x in raw_ctx):
        raise ValueError("recentContext must be a list of strings")
    if len(raw_ctx) > 32:
        raise ValueError("recentContext exceeds maximum of 32 entries")

    raw_th = payload.get("confidenceThreshold")
    threshold: float | None = None
    if raw_th is not None:
        if isinstance(raw_th, bool) or not isinstance(raw_th, (int, float)):
            raise ValueError("confidenceThreshold must be a number in [0, 1]")
        val = float(raw_th)
        if not math.isfinite(val) or val < 0.0 or val > 1.0:
            raise ValueError("confidenceThreshold must be a finite number in [0, 1]")
        threshold = val

    return raw_trigger, list(raw_ctx), raw_sender, raw_bot, threshold


def make_handler(state: ModelState):
    class KarmaHTTPRequestHandler(BaseHTTPRequestHandler):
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
                        "defaultThreshold": engine.default_threshold,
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
            if path != "/evaluate":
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
                trigger_msg, recent_ctx, sender_name, bot_username, threshold = (
                    parse_evaluate_payload(payload)
                )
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
            try:
                result = engine.evaluate(
                    trigger_message=trigger_msg,
                    recent_context=recent_ctx,
                    sender_name=sender_name,
                    bot_username=bot_username,
                    confidence_threshold=threshold,
                )
            except Exception as exc:
                logger.exception("Inference failed")
                self._send_json(500, {"error": f"Inference failed: {exc}"})
                return

            latency_ms = int(round((time.perf_counter() - t0) * 1000))
            self._send_json(
                200,
                {
                    "toxic": result.toxic,
                    "confidence": result.confidence,
                    "severity": result.severity,
                    "category": result.category,
                    "severityProbs": result.severity_probs,
                    "categoryProbs": result.category_probs,
                    "latencyMs": latency_ms,
                    "variant": state.variant,
                },
            )

    return KarmaHTTPRequestHandler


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

    host = os.environ.get("KARMA_HOST", DEFAULT_HOST)
    port = int(os.environ.get("KARMA_PORT", str(DEFAULT_PORT)))
    model_repo = os.environ.get("KARMA_MODEL_REPO", DEFAULT_MODEL_REPO)
    variant = os.environ.get("KARMA_MODEL_VARIANT", DEFAULT_MODEL_VARIANT)
    explicit_model_dir = os.environ.get("KARMA_MODEL_DIR") or None
    preload_dir = os.environ.get("PRELOAD_MODEL_DIR", DEFAULT_PRELOAD_DIR) or None
    cpu_threads = int(os.environ.get("KARMA_CPU_THREADS", str(DEFAULT_CPU_THREADS)))

    state = ModelState(variant=variant, model_repo=model_repo)
    server = create_server(host, port, state)

    def _load_model() -> None:
        t0 = time.perf_counter()
        try:
            engine = OnnxKarmaClassifier.from_env_or_hub(
                model_repo=model_repo,
                variant=variant,
                explicit_model_dir=explicit_model_dir,
                preload_dir=preload_dir,
                cpu_threads=cpu_threads,
            )
            state.set_ready(engine)
            elapsed = int(round((time.perf_counter() - t0) * 1000))
            logger.info(
                "Model ready: repo=%s variant=%s maxCtxMsgs=%d defaultThreshold=%.2f loadMs=%d",
                model_repo,
                variant,
                engine.max_ctx_msgs,
                engine.default_threshold,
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
