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
import unicodedata
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Mapping, Protocol, Sequence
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
MAX_BOT_ALIASES = 100
_LEADING_MEDIA_TAG_RE = re.compile(
    r"^(?:[ \t]*)(?:\[(?:(?:external )?replied |(?:(?:spoiler |unsupported )?(?:photo|image)|sticker|video(?: note)?|GIF|audio|voice message|document)(?=[\s:\]]))[^\]]*\][ \t]+)*"
)

MAX_CTX_TURN_CHARS = 220
MAX_CONTEXT_CHARS = 1200
MAX_TRIGGER_CHARS = 550

KarmaContextItem = str | Mapping[str, Any]

_FORWARD_CLAUSE_END_RE = re.compile(
    r", \d{4}-\d{2}-\d{2}(?=$|; (?:via |reply to |external reply to ))"
)
_DATE_SUFFIX_RE = re.compile(r", \d{4}-\d{2}-\d{2}$")
_VIA_USERNAME_RE = re.compile(r"^@[a-zA-Z0-9_]+$")
_VOICE_SUFFIX_RE = re.compile(r" \[(?:voice|video note) \d+:\d{2}\]$")
_FORWARDED_REPLY_TARGET_SUFFIX_RE = re.compile(
    r" \((?:forwarded from .+|linked channel post(?:, by .+)?), \d{4}-\d{2}-\d{2}\)$"
)
_ESCAPED_PROMPT_QUOTE_RE = re.compile(r'^(?:[^"\\]|\\["\\])+$')
_NEXT_VIA_CLAUSE_RE = re.compile(r"; (?:reply to |external reply to )")
_TIME_BODY_RE = re.compile(r"^\d{2}(?:\D|$)")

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
        recent_context: Sequence[KarmaContextItem] = (),
        sender_name: str = "U1",
        bot_username: str | None = None,
        confidence_threshold: float | None = None,
        bot_aliases: Sequence[str] = (),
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


def _truncate_text(text: str, max_chars: int) -> str:
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    return text[:max_chars].rstrip() + "…"


def _count_preceding_backslashes(value: str, index: int) -> int:
    count = 0
    i = index - 1
    while i >= 0 and value[i] == "\\":
        count += 1
        i -= 1
    return count


def _split_trailing_quoted_excerpt(clause: str) -> tuple[str, str] | None:
    if not clause.endswith('"'):
        return None
    close_idx = len(clause) - 1
    if _count_preceding_backslashes(clause, close_idx) % 2 != 0:
        return None
    for i in range(close_idx - 1, 1, -1):
        if clause[i] == '"' and _count_preceding_backslashes(clause, i) % 2 == 0:
            if clause[i - 2] == ":" and clause[i - 1] == " ":
                raw_quote = clause[i + 1 : close_idx]
                prefix = clause[: i - 2]
                if prefix and _ESCAPED_PROMPT_QUOTE_RE.match(raw_quote):
                    return prefix, raw_quote
            return None
    return None


def _is_valid_external_reply_clause(ext_body: str) -> bool:
    if not ext_body:
        return False
    return (
        _split_trailing_quoted_excerpt(ext_body) is not None
        or _DATE_SUFFIX_RE.search(ext_body) is not None
    )


def _split_reply_and_external_reply(reply_and_maybe_ext: str) -> tuple[str, bool]:
    marker = "; external reply to "
    search_from = len(reply_and_maybe_ext)
    while search_from >= 0:
        idx = reply_and_maybe_ext.rfind(marker, 0, search_from + 1)
        if idx < 0:
            break
        candidate_reply = reply_and_maybe_ext[:idx]
        candidate_ext = reply_and_maybe_ext[idx + len(marker) :]
        if candidate_reply and _is_valid_external_reply_clause(candidate_ext):
            return candidate_reply, True
        search_from = idx - 1
    return reply_and_maybe_ext, False


def _parse_annotations(annotations: str) -> bool | None:
    """Validate Telegram stored-event annotations; return anchored flag or None."""
    if not annotations:
        return None

    rest = annotations

    # 1. Optional "edited"
    if rest == "edited":
        return True
    if rest.startswith("edited; "):
        rest = rest[len("edited; ") :]

    # 2. Optional "forwarded from ..." or "linked channel post..."
    if rest.startswith(("forwarded from ", "linked channel post")):
        match = _FORWARD_CLAUSE_END_RE.search(rest)
        if match is None:
            return None
        clause_end = match.end()
        if clause_end == len(rest):
            return True
        rest = rest[clause_end + 2 :]

    # 3. Optional "via <bot>"
    if rest.startswith("via "):
        after_via = rest[len("via ") :]
        if not after_via:
            return None
        next_match = _NEXT_VIA_CLAUSE_RE.search(after_via)
        if next_match is None:
            return _VIA_USERNAME_RE.match(after_via) is not None
        if next_match.start() == 0:
            return None
        rest = after_via[next_match.start() + 2 :]

    # 4. Optional "reply to ..." (optionally followed by "; external reply to ...")
    if rest.startswith("reply to "):
        after_reply = rest[len("reply to ") :]
        if not after_reply:
            return None
        reply_body, has_external_reply = _split_reply_and_external_reply(after_reply)
        quoted = _split_trailing_quoted_excerpt(reply_body)
        return (
            has_external_reply
            or quoted is not None
            or _VOICE_SUFFIX_RE.search(reply_body) is not None
            or _FORWARDED_REPLY_TARGET_SUFFIX_RE.search(reply_body) is not None
        )

    # 5. Optional "external reply to ..."
    if rest.startswith("external reply to "):
        ext_body = rest[len("external reply to ") :]
        if not _is_valid_external_reply_clause(ext_body):
            return None
        return True

    return None


def _extract_body_after_paren(after_speaker: str, close_idx: int) -> str | None:
    rest = after_speaker[close_idx + 1 :]
    if rest == "" or rest == ":":
        return ""
    if rest.startswith(": "):
        return rest[2:]
    return None


def _rejoin_body(first_line_body: str, sep: str, tail: str) -> str:
    if not sep:
        return first_line_body
    if first_line_body:
        return f"{first_line_body}\n{tail}"
    return tail


def _match_annotation_header(after_speaker: str) -> str | None:
    """If after_speaker starts with a valid ' (<annotations>)(:|$)', return its body."""
    if not after_speaker.startswith(" ("):
        return None
    chosen: tuple[bool, str] | None = None
    for close_idx in range(2, len(after_speaker)):
        if after_speaker[close_idx] != ")":
            continue
        candidate_body = _extract_body_after_paren(after_speaker, close_idx)
        if candidate_body is None:
            continue
        anchored = _parse_annotations(after_speaker[2:close_idx])
        if anchored is None:
            continue
        if chosen is None or anchored:
            chosen = (anchored, candidate_body)
            if anchored:
                break
    return chosen[1] if chosen is not None else None


def _parse_plain_context_line(
    line: str,
    sender_raw: str,
    bot_bare: str,
) -> tuple[str | None, str]:
    """Parse a legacy plain-string context line into (speaker_or_None, body)."""
    first_line, sep, tail = line.partition("\n")

    # 1. Known speaker prefixes first (longer candidates checked first).
    known_candidates: list[tuple[str, bool]] = []
    seen: set[tuple[str, bool]] = set()
    for prefix, case_sensitive in (
        (sender_raw, True),
        (f"@{bot_bare}" if bot_bare else "", False),
        (bot_bare, False),
        ("@bot", False),
        ("bot", False),
    ):
        if not prefix:
            continue
        key = (prefix if case_sensitive else prefix.lower(), case_sensitive)
        if key not in seen:
            seen.add(key)
            known_candidates.append((prefix, case_sensitive))
    known_candidates.sort(key=lambda item: len(item[0]), reverse=True)

    for prefix, case_sensitive in known_candidates:
        head = first_line[: len(prefix)]
        if len(first_line) < len(prefix):
            continue
        matched = head == prefix if case_sensitive else head.lower() == prefix.lower()
        if not matched:
            continue
        rest = first_line[len(prefix) :]
        if rest.startswith(": "):
            return head, _rejoin_body(rest[2:], sep, tail)
        if rest == ":":
            return head, _rejoin_body("", sep, tail)
        ann_body = _match_annotation_header(rest)
        if ann_body is not None:
            return head, _rejoin_body(ann_body, sep, tail)
        if rest.startswith(":") and ": " not in first_line:
            return head, _rejoin_body(rest[1:], sep, tail)

    # 2. General speaker with known annotation header (e.g. "Bob (reply to ...): hi").
    search_from = 0
    while True:
        idx = first_line.find(" (", search_from)
        if idx < 0:
            break
        sp = first_line[:idx].strip()
        if sp and len(sp) <= 100 and "://" not in sp:
            ann_body = _match_annotation_header(first_line[idx:])
            if ann_body is not None:
                return sp, _rejoin_body(ann_body, sep, tail)
        search_from = idx + 2

    # 3. General plain speaker without annotations.
    # Prefer ": " before bare ":" so display names like "Alice :D" split cleanly.
    if ": " in first_line:
        sp_raw, body_first = first_line.split(": ", 1)
        sp = sp_raw.strip()
        if 1 <= len(sp) <= 100 and "://" not in sp:
            return sp, _rejoin_body(body_first, sep, tail)
    elif ":" in first_line:
        sp_raw, body_first = first_line.split(":", 1)
        sp = sp_raw.strip()
        is_url = (
            "://" in sp
            or body_first.startswith("//")
            or sp.lower() in ("http", "https")
        )
        is_time = sp.isdigit() and len(sp) <= 2 and _TIME_BODY_RE.match(body_first) is not None
        if 1 <= len(sp) <= 100 and not is_url and not is_time:
            return sp, _rejoin_body(body_first, sep, tail)

    return None, line


def _normalize_leading_alias_line(line: str, alias_set: frozenset[str]) -> str:
    prefix_match = _LEADING_MEDIA_TAG_RE.match(line)
    pos = prefix_match.end() if prefix_match else 0
    if pos >= len(line):
        return line
    if unicodedata.category(line[pos])[0] not in ("L", "N"):
        return line

    end = pos + 1
    while end < len(line) and (
        unicodedata.category(line[end])[0] in ("L", "N", "M")
        or line[end] in ("_", "-")
    ):
        end += 1

    if end < len(line):
        ch = line[end]
        if ch == ".":
            if (
                end + 1 < len(line)
                and unicodedata.category(line[end + 1])[0] in ("L", "N")
            ):
                return line
        elif not ch.isspace() and ch not in ",;:!?—–…)":
            return line

    token_norm = unicodedata.normalize("NFC", line[pos:end]).lower()
    if token_norm in alias_set:
        return f"{line[:pos]}@BOT{line[end:]}"
    return line


def format_karma_pair(
    trigger_message: str,
    recent_context: Sequence[KarmaContextItem] = (),
    sender_name: str = "U1",
    bot_username: str | None = None,
    max_ctx: int = 5,
    bot_aliases: Sequence[str] = (),
) -> tuple[str, str]:
    """
    Convert an incoming bot-triggering message + recent thread turns into an
    anonymized (target_str, context_str) pair matching slopworks/chat-karma.
    """
    bot_bare = _clean_utf8((bot_username or "").strip()).lstrip("@")
    sender_raw = _clean_utf8((sender_name or "U1").strip())
    alias_set = frozenset(
        norm
        for a in bot_aliases
        if (norm := unicodedata.normalize("NFC", _clean_utf8(str(a))).strip().lower())
    )

    def is_bot_speaker(sp: str) -> bool:
        sl = sp.strip().lower()
        return sl in ("@bot", "bot") or (
            bool(bot_bare) and sl in (bot_bare.lower(), f"@{bot_bare.lower()}")
        )

    def norm_bot_mentions(text: str, normalize_aliases: bool = True) -> str:
        text = sanitize_text(text)
        if bot_bare and bot_bare.upper() != "BOT":
            text = re.sub(rf"@{re.escape(bot_bare)}\b", "@BOT", text, flags=re.IGNORECASE)
        text = re.sub(
            r"(^|[\s(\[{\"'\u00ab])@(?!BOT\b)[a-zA-Z0-9_]{3,32}\b",
            r"\1@user",
            text,
        )
        if normalize_aliases and alias_set:
            text = "\n".join(
                _normalize_leading_alias_line(ln, alias_set) for ln in text.split("\n")
            )
        return text

    parsed_turns: list[tuple[str | None, str]] = []
    for item in recent_context:
        if isinstance(item, Mapping):
            role = str(item.get("role", "")).strip().lower()
            raw_text = _clean_utf8(str(item.get("text") or "").strip())
            if role == "assistant":
                sp_raw: str | None = "BOT"
                body_raw = raw_text
            else:
                raw_sp = item.get("senderName")
                sp_clean = (
                    _clean_utf8(raw_sp.strip()) if isinstance(raw_sp, str) else ""
                )
                if sp_clean:
                    sp_raw = sp_clean
                    body_raw = raw_text
                else:
                    sp_raw, body_raw = _parse_plain_context_line(
                        raw_text, sender_raw, bot_bare
                    )
        else:
            raw_line = _clean_utf8(str(item).strip())
            if not raw_line:
                continue
            sp_raw, body_raw = _parse_plain_context_line(
                raw_line, sender_raw, bot_bare
            )

        normalize_aliases = sp_raw is None or not is_bot_speaker(sp_raw)
        body_clean = norm_bot_mentions(body_raw, normalize_aliases=normalize_aliases)
        if not body_clean:
            continue
        parsed_turns.append((sp_raw, _truncate_text(body_clean, MAX_CTX_TURN_CHARS)))

    if max_ctx > 0 and len(parsed_turns) > max_ctx:
        parsed_turns = parsed_turns[-max_ctx:]

    other_map: dict[str, str] = {}

    def map_speaker(sp: str) -> str:
        s = sp.strip()
        if is_bot_speaker(s):
            return "BOT"
        if s == sender_raw:
            return "SENDER"
        if s not in other_map:
            other_map[s] = f"U{len(other_map) + 1}"
        return other_map[s]

    formatted_turns: list[tuple[str, str]] = []
    n_ctx = len(parsed_turns)
    for i, (sp_raw, turn_body) in enumerate(parsed_turns):
        rel = -(n_ctx - i)
        if sp_raw is not None:
            sp = map_speaker(sp_raw)
            formatted_turns.append((f"[{rel}] {sp}: ", turn_body))
        else:
            formatted_turns.append((f"[{rel}] ", turn_body))

    selected_lines: list[str] = []
    total_len = 0
    for prefix, turn_body in reversed(formatted_turns):
        line = f"{prefix}{turn_body}"
        cost = len(line) + (1 if selected_lines else 0)
        if total_len + cost <= MAX_CONTEXT_CHARS:
            selected_lines.append(line)
            total_len += cost
        elif not selected_lines:
            body_budget = MAX_CONTEXT_CHARS - len(prefix)
            if body_budget >= 2:
                clipped_body = _truncate_text(turn_body, body_budget - 1)
                if len(clipped_body) > body_budget:
                    clipped_body = clipped_body[:body_budget]
                selected_lines.append(f"{prefix}{clipped_body}")
            elif body_budget > 0:
                selected_lines.append(f"{prefix}{turn_body[:body_budget]}")
            else:
                selected_lines.append(prefix[:MAX_CONTEXT_CHARS])
            break
        else:
            break
    selected_lines.reverse()
    context_str = "\n".join(selected_lines)

    trig_clean = _truncate_text(norm_bot_mentions(trigger_message), MAX_TRIGGER_CHARS)
    target_str = f"SENDER: {trig_clean}"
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
        recent_context: Sequence[KarmaContextItem] = (),
        sender_name: str = "U1",
        bot_username: str | None = None,
        confidence_threshold: float | None = None,
        bot_aliases: Sequence[str] = (),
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
            bot_aliases=bot_aliases,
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
) -> tuple[str, list[KarmaContextItem], str, str | None, float | None, list[str]]:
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
    if not isinstance(raw_ctx, list):
        raise ValueError("recentContext must be a list")
    if len(raw_ctx) > 32:
        raise ValueError("recentContext exceeds maximum of 32 entries")

    parsed_ctx: list[KarmaContextItem] = []
    for entry in raw_ctx:
        if isinstance(entry, str):
            parsed_ctx.append(entry)
            continue
        if not isinstance(entry, dict):
            raise ValueError(
                "recentContext entries must be strings or {role, text, senderName?} objects"
            )
        role = entry.get("role")
        if not isinstance(role, str) or role not in ("user", "assistant"):
            raise ValueError(
                "recentContext item role must be 'user' or 'assistant'"
            )
        text = entry.get("text")
        if not isinstance(text, str):
            raise ValueError("recentContext item text must be a string")
        sender_item = entry.get("senderName")
        if sender_item is not None and not isinstance(sender_item, str):
            raise ValueError(
                "recentContext item senderName must be a string or null"
            )
        parsed_ctx.append(
            {"role": role, "senderName": sender_item, "text": text}
        )

    raw_th = payload.get("confidenceThreshold")
    threshold: float | None = None
    if raw_th is not None:
        if isinstance(raw_th, bool) or not isinstance(raw_th, (int, float)):
            raise ValueError("confidenceThreshold must be a number in [0, 1]")
        val = float(raw_th)
        if not math.isfinite(val) or val < 0.0 or val > 1.0:
            raise ValueError("confidenceThreshold must be a finite number in [0, 1]")
        threshold = val

    raw_aliases = payload.get("botAliases")
    if raw_aliases is None:
        bot_aliases: list[str] = []
    else:
        if not isinstance(raw_aliases, list) or not all(
            isinstance(x, str) for x in raw_aliases
        ):
            raise ValueError("botAliases must be a list of strings")
        if len(raw_aliases) > MAX_BOT_ALIASES:
            raise ValueError(f"botAliases exceeds maximum of {MAX_BOT_ALIASES} entries")
        bot_aliases = list(raw_aliases)

    return raw_trigger, parsed_ctx, raw_sender, raw_bot, threshold, bot_aliases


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
                (
                    trigger_msg,
                    recent_ctx,
                    sender_name,
                    bot_username,
                    threshold,
                    bot_aliases,
                ) = parse_evaluate_payload(payload)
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
                    bot_aliases=bot_aliases,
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
