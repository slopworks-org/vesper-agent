#!/usr/bin/env python3
"""Unit tests for the chat-trigger sidecar (pure stdlib, no ML deps required)."""
from __future__ import annotations

import contextlib
import io
import json
import math
import socket
import struct
import threading
import unittest
import urllib.error
import urllib.request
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
            "react": 0.4,
            "reply_world": 0.5,
            "reply_memory": 0.4,
            "reply_social": 0.35,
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
        best_margin = 0.0
        for c in server.ACTIVE_CLASSES:
            margin = self._probs[c] - th[c]
            if margin >= best_margin:
                best_margin = margin
                best_action = c
        return server.TriggerDecision(action=best_action, probabilities=dict(self._probs))


class PreprocessingTests(unittest.TestCase):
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

    def test_format_gap(self) -> None:
        self.assertEqual(server.format_gap(None), "")
        self.assertEqual(server.format_gap(-5), "")
        self.assertEqual(server.format_gap(12), "+12s")
        self.assertEqual(server.format_gap(120), "+2m")
        self.assertEqual(server.format_gap(3600), "+1h")
        self.assertEqual(server.format_gap(3600 + 600), "+1h 10m")
        self.assertEqual(server.format_gap(3600 + 300), "+1h")
        self.assertEqual(server.format_gap(86400 * 3), "+3d")

    def test_format_window_pair_speakers_offsets_replies_and_media(self) -> None:
        msgs = [
            server.ChatMessage(1, 1000, "alice", "hello", media="photo", forwarded=True),
            server.ChatMessage(
                2, 1015, "bot-1", "hi!", is_bot=True, reply_to_id=1
            ),
            server.ChatMessage(
                3, 1075, "bob", "nice", media="sticker", sticker_emoji="😄", reply_to_id=999, reply_to_text="old quote"
            ),
            server.ChatMessage(
                4, 1080, "alice", "follow up", reply_to_id=888
            ),
        ]
        target_str, context_str = server.format_window_pair(msgs, max_ctx_msgs=8)
        ctx_lines = context_str.split("\n")
        self.assertEqual(len(ctx_lines), 3)
        self.assertEqual(ctx_lines[0], "[-3] U1 [переслано, фото]: hello")
        self.assertEqual(ctx_lines[1], "[-2 +15s ↪-3] BOT: hi!")
        self.assertEqual(ctx_lines[2], "[-1 +1m ↪«old quote»] U2 [стикер 😄]: nice")
        self.assertEqual(target_str, "[+5s ↪earlier] U1: follow up")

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
        state = server.ModelState(variant="rumodernbert-base", model_repo="slopworks/chat-trigger")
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
            variant="rumodernbert-base",
            model_repo="slopworks/chat-trigger",
            engine=engine,
        )
        base_url = self._start_server(state)

        status, body = self._request(f"{base_url}/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["variant"], "rumodernbert-base")
        self.assertEqual(body["modelRepo"], "slopworks/chat-trigger")
        self.assertEqual(body["maxCtxMsgs"], 8)
        self.assertEqual(body["defaultThresholds"], engine.thresholds)

    def test_predict_valid_and_threshold_override(self) -> None:
        engine = FakeEngine()
        state = server.ModelState(
            variant="rumodernbert-base",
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
        self.assertEqual(body["variant"], "rumodernbert-base")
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
            variant="rumodernbert-base",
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
            variant="rumodernbert-base",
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
            variant="rumodernbert-base",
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
            variant="rumodernbert-base",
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
            variant="rumodernbert-base",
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
            variant="rumodernbert-base",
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
