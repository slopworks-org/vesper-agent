#!/usr/bin/env python3
"""Unit tests for the chat-trigger sidecar (pure stdlib, no ML deps required)."""
from __future__ import annotations

import contextlib
import io
import json
import math
import socket
import struct
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Sequence

import server


class FakeEngine:
    def __init__(
        self,
        max_ctx_msgs: int = 8,
        thresholds: dict[str, float] | None = None,
        probs: dict[str, float] | None = None,
    ):
        self.max_ctx_msgs = max_ctx_msgs
        self.thresholds = thresholds or {
            "react": 0.29,
            "reply_world": 0.455,
            "reply_memory": 0.35,
            "reply_social": 0.45,
        }
        self._probs = probs or {
            "react": 0.1,
            "reply_world": 0.65,
            "reply_memory": 0.15,
            "reply_social": 0.05,
        }
        self.last_messages: list[server.ChatMessage] | None = None
        self.last_thresholds: dict[str, float] | None = None
        self.call_count = 0

    def predict(
        self,
        messages: Sequence[server.ChatMessage],
        thresholds: dict[str, float] | None = None,
    ) -> server.TriggerDecision:
        self.last_messages = list(messages)
        self.last_thresholds = thresholds
        self.call_count += 1
        th = {**self.thresholds, **(thresholds or {})}
        best_action = "silent"
        best_margin = -math.inf
        for c in server.ACTIVE_CLASSES:
            margin = self._probs[c] - th[c]
            if margin >= 0.0 and margin > best_margin:
                best_margin = margin
                best_action = c
        return server.TriggerDecision(action=best_action, probabilities=dict(self._probs))


class PreprocessingTests(unittest.TestCase):
    def test_default_variant_is_rubert_tiny2(self) -> None:
        self.assertEqual(server.DEFAULT_MODEL_VARIANT, "rubert-tiny2")

    def test_is_slash_command(self) -> None:
        self.assertTrue(server.is_slash_command("/start"))
        self.assertTrue(server.is_slash_command("  /help@bot arg"))
        self.assertTrue(server.is_slash_command("/cmd_2"))
        self.assertFalse(server.is_slash_command("hello /world"))
        self.assertFalse(server.is_slash_command("/"))
        self.assertFalse(server.is_slash_command(""))

    def test_sanitize_text(self) -> None:
        self.assertEqual(server.sanitize_text("   "), "")
        self.assertEqual(
            server.sanitize_text("see https://www.example.com/path?a=1!"),
            "see [url: example.com]",
        )
        self.assertEqual(
            server.sanitize_text("mail me@example.org"),
            "mail [email]",
        )
        self.assertEqual(
            server.sanitize_text("hey @alice_123 check (@bob)"),
            "hey @user check (@user)",
        )
        self.assertEqual(
            server.sanitize_text("call +1 (555) 123-4567 now"),
            "call [phone] now",
        )
        self.assertEqual(server.sanitize_text("a\n\n\n\nb"), "a\n\nb")
        long_text = "x" * 750
        sanitized = server.sanitize_text(long_text)
        self.assertEqual(len(sanitized), 701)
        self.assertTrue(sanitized.endswith("…"))

    def test_format_and_parse_gap(self) -> None:
        self.assertEqual(server.format_gap(None), "")
        self.assertEqual(server.format_gap(-5), "")
        self.assertEqual(server.format_gap(12), "+12s")
        self.assertEqual(server.format_gap(120), "+2m")
        self.assertEqual(server.format_gap(3600), "+1h")
        self.assertEqual(server.format_gap(3600 + 600), "+1h 10m")
        self.assertEqual(server.format_gap(3600 + 300), "+1h")
        self.assertEqual(server.format_gap(86400 * 3), "+3d")

        self.assertEqual(server.parse_gap_sec(""), 0)
        self.assertEqual(server.parse_gap_sec("+12s"), 12)
        self.assertEqual(server.parse_gap_sec("+2m"), 120)
        self.assertEqual(server.parse_gap_sec("+1h"), 3600)
        self.assertEqual(server.parse_gap_sec("+1h 20m"), 3600)
        self.assertEqual(server.parse_gap_sec("+2d"), 172800)

    def test_format_window_pair_v1_backward_compatibility(self) -> None:
        msgs = [
            server.ChatMessage(1, 1000, "alice", "hello", media="photo", forwarded=True),
            server.ChatMessage(
                2, 1015, "bot-1", "hi!", is_bot=True, reply_to_id=1
            ),
            server.ChatMessage(
                3,
                1075,
                "bob",
                "nice",
                media="sticker",
                sticker_emoji="😄",
                reply_to_id=999,
                reply_to_text="old quote",
            ),
            server.ChatMessage(
                4, 1080, "alice", "follow up", reply_to_id=1
            ),
        ]
        target_str, context_str = server.format_window_pair_v1(msgs, max_ctx_msgs=8)
        ctx_lines = context_str.split("\n")
        self.assertEqual(len(ctx_lines), 3)
        self.assertEqual(ctx_lines[0], "[-3] U1 [переслано, фото]: hello")
        self.assertEqual(ctx_lines[1], "[-2 +15s ↪-3] BOT: hi!")
        self.assertEqual(ctx_lines[2], "[-1 +1m ↪«old quote»] U2 [стикер 😄]: nice")
        self.assertEqual(target_str, "[+5s ↪-3] U1: follow up")

    def test_format_window_pair_v2_inline_reply_quotes_and_earlier_resolution(self) -> None:
        # In-window inline reply quote: ↪-k(Uk): «snippet»
        msgs = [
            server.ChatMessage(1, 1000, "alice", "hello", media="photo", forwarded=True),
            server.ChatMessage(2, 1015, "bot-1", "WAL mode is fast", is_bot=True, reply_to_id=1),
            server.ChatMessage(
                3,
                1075,
                "bob",
                "nice",
                media="sticker",
                sticker_emoji="😄",
                reply_to_id=999,
                reply_to_text="[photo] old «quote»",
            ),
            server.ChatMessage(4, 1080, "alice", "does it lock writers?", reply_to_id=2),
        ]
        target_str, context_str = server.format_window_pair(msgs, max_ctx_msgs=8)
        ctx_lines = context_str.split("\n")
        self.assertEqual(len(ctx_lines), 3)
        self.assertEqual(ctx_lines[0], "[-3] U1 [переслано, фото]: hello")
        self.assertEqual(ctx_lines[1], "[-2 +15s ↪-3] BOT: WAL mode is fast")
        self.assertEqual(ctx_lines[2], '[-1 +1m ↪«(photo) old "quote"»] U2 [стикер 😄]: nice')
        self.assertEqual(target_str, "[+5s ↪-2(BOT): «WAL mode is fast»] U1: does it lock writers?")

        # Outside-window reply quote with bracket sanitization: ↪earlier: «snippet»
        ext_msgs = [
            server.ChatMessage(1, 3000, "alice", "hi"),
            server.ChatMessage(
                2,
                3010,
                "bob",
                "who is that?",
                reply_to_id=500,
                reply_to_text="[photo] «secret»",
            ),
        ]
        ext_target, _ = server.format_window_pair(ext_msgs, max_ctx_msgs=8)
        self.assertEqual(ext_target, '[+10s ↪earlier: «(photo) "secret"»] U2: who is that?')
        # Ensure closing ']' appears only at the end of the metadata header.
        first_close = ext_target.find("]")
        self.assertEqual(ext_target[: first_close + 1], '[+10s ↪earlier: «(photo) "secret"»]')

        # Reply to a message outside max_ctx_msgs that is still present earlier in messages list
        long_msgs = [
            server.ChatMessage(1, 1000, "alice", "very old message"),
            server.ChatMessage(2, 1010, "bob", "recent context"),
            server.ChatMessage(3, 1020, "alice", "referring back", reply_to_id=1),
        ]
        t_earlier, c_earlier = server.format_window_pair(long_msgs, max_ctx_msgs=1)
        self.assertEqual(c_earlier, "[-1] U1: recent context")
        self.assertEqual(t_earlier, "[+10s ↪earlier: «very old message»] U2: referring back")

        # Outside-window reply with no snippet falls back to ↪earlier
        no_snip_msgs = [
            server.ChatMessage(1, 1000, "alice", "hello"),
            server.ChatMessage(2, 1005, "bob", "agreed", reply_to_id=777),
        ]
        t_no_snip, _ = server.format_window_pair(no_snip_msgs, max_ctx_msgs=8)
        self.assertEqual(t_no_snip, "[+5s ↪earlier] U2: agreed")

    def test_format_window_pair_truncation(self) -> None:
        long_ctx = [
            server.ChatMessage(i, 1000 + i, f"u{i}", "a" * 300)
            for i in range(1, 12)
        ]
        long_ctx.append(server.ChatMessage(99, 2000, "target", "b" * 500))
        target_str, context_str = server.format_window_pair(long_ctx, max_ctx_msgs=8)
        self.assertLessEqual(len(context_str), 1200)
        # Target body is capped at 450 chars + ellipsis; prefix adds offset/speaker.
        self.assertTrue(target_str.endswith("b" * 450 + "…"))
        self.assertNotIn("[-9", context_str)

    def test_compute_struct_feats_all_ten_components(self) -> None:
        # Scenario 1: reply to other human, dyad ping-pong, log gap, question mark,
        # opaque media on target & recent ctx.
        feats_1 = server.compute_struct_feats(
            ctx_speakers=["U1", "U2", "U1"],
            ctx_tags=[[], [], ["фото"]],
            target_speaker="U2",
            target_tags=["стикер 😄"],
            target_body="what is this?",
            target_gap_sec=60,
            target_reply_rel=-1,
            target_reply_outside=False,
        )
        self.assertEqual(len(feats_1), server.NUM_STRUCT_FEATS)
        self.assertEqual(feats_1[0], 1.0)  # is_reply_to_other_human
        self.assertEqual(feats_1[1], 0.0)  # is_reply_to_bot
        self.assertEqual(feats_1[2], 0.0)  # is_reply_to_self_or_outside
        self.assertAlmostEqual(feats_1[3], 1.0, places=6)  # dyad_ping_pong: U1,U2,U1,U2
        self.assertEqual(feats_1[4], 0.0)  # same_author_streak
        self.assertAlmostEqual(feats_1[5], math.log1p(60) / 11.4, places=6)  # log_gap_prev
        self.assertEqual(feats_1[6], 0.0)  # bot_recency
        self.assertEqual(feats_1[7], 1.0)  # has_qmark
        self.assertEqual(feats_1[8], 1.0)  # target_or_parent_opaque_media
        self.assertEqual(feats_1[9], 1.0)  # recent_ctx_opaque_media

        # Scenario 2: reply to BOT, author streak=2, bot_recency at -3 (1/3), no qmark, no media.
        feats_2 = server.compute_struct_feats(
            ctx_speakers=["BOT", "U1", "U1"],
            ctx_tags=[[], [], []],
            target_speaker="U1",
            target_tags=[],
            target_body="thanks",
            target_gap_sec=10,
            target_reply_rel=-3,
            target_reply_outside=False,
        )
        self.assertEqual(feats_2[0], 0.0)  # is_reply_to_other_human
        self.assertEqual(feats_2[1], 1.0)  # is_reply_to_bot
        self.assertEqual(feats_2[2], 0.0)  # is_reply_to_self_or_outside
        self.assertEqual(feats_2[3], 0.0)  # BOT present -> dyad_ping_pong == 0
        self.assertAlmostEqual(feats_2[4], 0.5, places=6)  # streak 2 / 4
        self.assertAlmostEqual(feats_2[5], math.log1p(10) / 11.4, places=6)
        self.assertAlmostEqual(feats_2[6], 1.0 / 3.0, places=6)  # BOT at offset 3
        self.assertEqual(feats_2[7], 0.0)  # no '?'
        self.assertEqual(feats_2[8], 0.0)  # no opaque media
        self.assertEqual(feats_2[9], 0.0)  # no recent ctx opaque media

        # Scenario 3: reply to self + external opaque media snippet + streak cap at 4.
        feats_3 = server.compute_struct_feats(
            ctx_speakers=["U1", "U1", "U1", "U1", "U1"],
            ctx_tags=[["фото"], [], [], [], []],
            target_speaker="U1",
            target_tags=[],
            target_body="still looking",
            target_gap_sec=999999,
            target_reply_rel=None,
            target_reply_outside=True,
            target_reply_ext_snippet="(photo) screenshot",
        )
        self.assertEqual(feats_3[0], 0.0)
        self.assertEqual(feats_3[1], 0.0)
        self.assertEqual(feats_3[2], 1.0)  # outside reply
        self.assertEqual(feats_3[3], 0.0)  # single speaker -> not a dyad
        self.assertAlmostEqual(feats_3[4], 1.0, places=6)  # capped at 4/4
        self.assertAlmostEqual(feats_3[5], math.log1p(86400) / 11.4, places=6)  # capped at 86400s
        self.assertEqual(feats_3[6], 0.0)
        self.assertEqual(feats_3[7], 0.0)
        self.assertEqual(feats_3[8], 1.0)  # external snippet has opaque media
        self.assertEqual(feats_3[9], 0.0)  # photo was more than 2 context msgs ago

        # Verify format_window_pair(..., return_features=True) wires features end-to-end.
        msgs = [
            server.ChatMessage(10, 1000, "alice", "take mine"),
            server.ChatMessage(11, 1005, "bob", "cool", media="photo"),
            server.ChatMessage(12, 1014, "alice", "which model?", reply_to_id=10),
        ]
        target_str, context_str, feats = server.format_window_pair(
            msgs, max_ctx_msgs=8, return_features=True
        )
        self.assertIn("↪-2(U1): «take mine»", target_str)
        self.assertIn("[-1 +5s] U2 [фото]: cool", context_str)
        self.assertEqual(feats[2], 1.0)  # reply to self
        self.assertAlmostEqual(feats[3], 1.0, places=6)  # dyad U1, U2, U1
        self.assertEqual(feats[7], 1.0)  # '?'
        self.assertEqual(feats[9], 1.0)  # photo in [-1]

    def test_build_target_mask_np_excludes_metadata_and_ignores_special_tokens(self) -> None:
        # Simulate rubert-tiny2 encoding:
        # [CLS]=2, '['=50, '+9s'=51, '[UNK]' (from '↪')=1, '-1'=52, ']'=53, 'U2'=54, ':'=55, 'hi'=56, [SEP]=3, ctx=57, [SEP]=3
        with tempfile.TemporaryDirectory() as tmpdir:
            tok_dir = Path(tmpdir)
            (tok_dir / "tokenizer.json").write_text(
                json.dumps(
                    {
                        "added_tokens": [
                            {"id": 0, "content": "[PAD]", "special": True},
                            {"id": 1, "content": "[UNK]", "special": True},
                            {"id": 2, "content": "[CLS]", "special": True},
                            {"id": 3, "content": "[SEP]", "special": True},
                            {"id": 4, "content": "[MASK]", "special": True},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (tok_dir / "tokenizer_config.json").write_text(
                json.dumps(
                    {
                        "unk_token": "[UNK]",
                        "cls_token": "[CLS]",
                        "sep_token": "[SEP]",
                        "pad_token": "[PAD]",
                        "mask_token": "[MASK]",
                    }
                ),
                encoding="utf-8",
            )
            special_ids, special_strs = server._collect_special_tokens(tok_dir)
            vocab = {
                "[PAD]": 0,
                "[UNK]": 1,
                "[CLS]": 2,
                "[SEP]": 3,
                "[MASK]": 4,
                "[": 50,
                "+9s": 51,
                "-1": 52,
                "]": 53,
                "U2": 54,
                ":": 55,
                "hi": 56,
                "ctx": 57,
            }
            close_ids = server._compute_close_bracket_ids(vocab, special_ids, special_strs)

        # None of [PAD]/[UNK]/[CLS]/[SEP]/[MASK] may be in close_bracket_ids even though they contain ']'.
        self.assertEqual(close_ids, {53})
        self.assertNotIn(1, close_ids)

        ids = [[2, 50, 51, 1, 52, 53, 54, 55, 56, 3, 57, 3]]
        mask_v2 = server.build_target_mask_np(
            ids, sep_id=3, has_meta_header=True, close_bracket_ids=close_ids
        )
        # Tokens 0..5 (including [UNK]=1 and ']'=53) must be 0.0; tokens 6..8 ('U2', ':', 'hi') must be 1.0; [SEP] onward 0.0.
        self.assertEqual(mask_v2, [[0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0]])

        # Without metadata header, all tokens between [CLS] and [SEP] are 1.0.
        mask_v1 = server.build_target_mask_np(
            ids, sep_id=3, has_meta_header=False, close_bracket_ids=close_ids
        )
        self.assertEqual(mask_v1, [[0.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0]])

    def test_prefilters(self) -> None:
        bot_res = server.check_prefilters(
            [server.ChatMessage(1, 100, "bot", "hi", is_bot=True)]
        )
        self.assertIsNotNone(bot_res)
        self.assertEqual(bot_res.action, "silent")
        self.assertEqual(bot_res.skipped_reason, "bot_sender")

        cmd_res = server.check_prefilters(
            [server.ChatMessage(1, 100, "alice", "/ping")]
        )
        self.assertIsNotNone(cmd_res)
        self.assertEqual(cmd_res.skipped_reason, "slash_command")

        empty_res = server.check_prefilters(
            [server.ChatMessage(1, 100, "alice", "   ")]
        )
        self.assertIsNotNone(empty_res)
        self.assertEqual(empty_res.skipped_reason, "no_text")

        self.assertIsNone(
            server.check_prefilters([server.ChatMessage(1, 100, "alice", "hello")])
        )


class HttpServerTests(unittest.TestCase):
    def _start_server(self, state: server.ModelState):
        httpd = server.create_server("127.0.0.1", 0, state)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (httpd.shutdown(), httpd.server_close(), thread.join(timeout=2)))
        return f"http://127.0.0.1:{port}"

    def _request(
        self,
        url: str,
        method: str = "GET",
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict]:
        req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            with err:
                return err.code, json.loads(err.read().decode("utf-8"))

    def test_health_loading_and_error(self) -> None:
        state = server.ModelState(variant="rubert-tiny2", model_repo="slopworks/chat-trigger")
        base_url = self._start_server(state)

        status, body = self._request(f"{base_url}/health")
        self.assertEqual(status, 503)
        self.assertEqual(body["status"], "loading")

        state.set_error("boom")
        status, body = self._request(f"{base_url}/health")
        self.assertEqual(status, 503)
        self.assertEqual(body["status"], "error")
        self.assertEqual(body["error"], "boom")

    def test_health_ok(self) -> None:
        engine = FakeEngine()
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
            engine=engine,
        )
        base_url = self._start_server(state)

        status, body = self._request(f"{base_url}/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["variant"], "rubert-tiny2")
        self.assertEqual(body["modelRepo"], "slopworks/chat-trigger")
        self.assertEqual(body["maxCtxMsgs"], 8)
        self.assertEqual(body["defaultThresholds"], engine.thresholds)

    def test_predict_valid_and_threshold_override(self) -> None:
        engine = FakeEngine()
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
            engine=engine,
        )
        base_url = self._start_server(state)

        payload = {
            "messages": [
                {"msgId": 1, "ts": 1700000000, "senderId": "42", "text": "hello"},
                {"msg_id": 2, "ts": 1700000010, "sender_id": "99", "text": "what is wal mode?"},
            ]
        }
        status, body = self._request(
            f"{base_url}/predict",
            method="POST",
            body=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["action"], "reply_world")
        self.assertIsNone(body["skippedReason"])
        self.assertEqual(body["variant"], "rubert-tiny2")
        self.assertIsInstance(body["latencyMs"], int)
        self.assertEqual(body["probabilities"]["reply_world"], 0.65)
        self.assertEqual(engine.call_count, 1)

        # Raise reply_world threshold above 0.65 -> silent
        payload["thresholds"] = {"reply_world": 0.9}
        status, body = self._request(
            f"{base_url}/predict",
            method="POST",
            body=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["action"], "silent")
        self.assertEqual(engine.last_thresholds, {"reply_world": 0.9})

    def test_predict_prefilter_skips_engine(self) -> None:
        engine = FakeEngine()
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
            engine=engine,
        )
        base_url = self._start_server(state)

        payload = {
            "messages": [
                {"msgId": 1, "ts": 1700000000, "senderId": "42", "text": "/status"}
            ]
        }
        status, body = self._request(
            f"{base_url}/predict",
            method="POST",
            body=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["action"], "silent")
        self.assertEqual(body["skippedReason"], "slash_command")
        self.assertEqual(engine.call_count, 0)

    def test_predict_validation_and_404(self) -> None:
        engine = FakeEngine()
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
            engine=engine,
        )
        base_url = self._start_server(state)

        status, _ = self._request(
            f"{base_url}/predict",
            method="POST",
            body=b"{not json",
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 400)

        status, _ = self._request(
            f"{base_url}/predict",
            method="POST",
            body=json.dumps({"messages": []}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 400)

        status, _ = self._request(f"{base_url}/unknown")
        self.assertEqual(status, 404)

        status, _ = self._request(
            f"{base_url}/predict",
            method="POST",
            body=b" " * (server.MAX_BODY_BYTES + 1),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 413)

    def test_predict_when_loading_returns_503(self) -> None:
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
        )
        base_url = self._start_server(state)
        payload = {"messages": [{"msgId": 1, "ts": 100, "senderId": "1", "text": "hi"}]}
        status, body = self._request(
            f"{base_url}/predict",
            method="POST",
            body=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 503)
        self.assertEqual(body["status"], "loading")

    def test_handler_timeout_configured(self) -> None:
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
        )
        handler_cls = server.make_handler(state)
        self.assertIsInstance(handler_cls.timeout, (int, float))
        self.assertFalse(isinstance(handler_cls.timeout, bool))
        self.assertTrue(math.isfinite(handler_cls.timeout))
        self.assertGreater(handler_cls.timeout, 0)
        self.assertEqual(handler_cls.timeout, 10)

    def test_predict_body_read_timeout_returns_408_without_server_error(self) -> None:
        engine = FakeEngine()
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
            engine=engine,
        )
        handler_cls = server.make_handler(state)

        class ShortTimeoutHandler(handler_cls):
            timeout = 0.2

        errors: list[tuple] = []

        class RecordingServer(server.ReusableThreadingHTTPServer):
            def handle_error(self, request, client_address) -> None:
                errors.append((request, client_address))

        httpd = RecordingServer(("127.0.0.1", 0), ShortTimeoutHandler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(
            lambda: (httpd.shutdown(), httpd.server_close(), thread.join(timeout=2))
        )

        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
                sock.sendall(
                    b"POST /predict HTTP/1.1\r\n"
                    b"Host: 127.0.0.1\r\n"
                    b"Content-Length: 100\r\n"
                    b"Content-Type: application/json\r\n"
                    b"\r\n"
                    b"{"
                )
                chunks: list[bytes] = []
                while True:
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    chunks.append(chunk)
                raw_response = b"".join(chunks)

        header_bytes, _, body_bytes = raw_response.partition(b"\r\n\r\n")
        status_line = header_bytes.split(b"\r\n", 1)[0].decode("ascii")
        self.assertIn("408", status_line)
        payload = json.loads(body_bytes.decode("utf-8"))
        self.assertIn("error", payload)
        self.assertEqual(errors, [])
        self.assertEqual(stderr_buf.getvalue(), "")

        status, body = self._request(f"http://127.0.0.1:{port}/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")

    def test_premature_disconnect_handled_without_server_error(self) -> None:
        engine = FakeEngine()
        state = server.ModelState(
            variant="rubert-tiny2",
            model_repo="slopworks/chat-trigger",
            engine=engine,
        )
        handler_cls = server.make_handler(state)
        errors: list[tuple] = []
        done = threading.Event()

        class TrackingHandler(handler_cls):
            def handle_one_request(self) -> None:
                try:
                    super().handle_one_request()
                finally:
                    done.set()

        class RecordingServer(server.ReusableThreadingHTTPServer):
            def handle_error(self, request, client_address) -> None:
                errors.append((request, client_address))

        httpd = RecordingServer(("127.0.0.1", 0), TrackingHandler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(
            lambda: (httpd.shutdown(), httpd.server_close(), thread.join(timeout=2))
        )

        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            sock = socket.create_connection(("127.0.0.1", port), timeout=3)
            sock.setsockopt(
                socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0)
            )
            sock.sendall(
                b"POST /predict HTTP/1.1\r\n"
                b"Host: 127.0.0.1\r\n"
                b"Content-Length: 100\r\n"
                b"Content-Type: application/json\r\n"
                b"\r\n"
                b"{"
            )
            sock.close()
            self.assertTrue(done.wait(timeout=3))

        self.assertEqual(errors, [])
        self.assertEqual(stderr_buf.getvalue(), "")

        status, body = self._request(f"http://127.0.0.1:{port}/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")


if __name__ == "__main__":
    unittest.main()
