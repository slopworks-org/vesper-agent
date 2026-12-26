"""Unit tests for the chat-karma HTTP inference sidecar."""
from __future__ import annotations

import json
import threading
import unittest
from http.client import HTTPConnection
from typing import Sequence

import server


class _FakeKarmaEngine:
    def __init__(self, result: server.KarmaEvaluation) -> None:
        self.max_ctx_msgs = 5
        self.default_threshold = 0.52
        self.result = result
        self.last_call: dict[str, object] | None = None

    def evaluate(
        self,
        trigger_message: str,
        recent_context: Sequence[str] = (),
        sender_name: str = "U1",
        bot_username: str | None = None,
        confidence_threshold: float | None = None,
    ) -> server.KarmaEvaluation:
        self.last_call = {
            "trigger_message": trigger_message,
            "recent_context": list(recent_context),
            "sender_name": sender_name,
            "bot_username": bot_username,
            "confidence_threshold": confidence_threshold,
        }
        return self.result


class KarmaFormattingTests(unittest.TestCase):
    def test_anonymizes_speakers_bot_handle_and_pii(self) -> None:
        target, ctx = server.format_karma_pair(
            trigger_message=(
                "Hey @vesper_bot check https://www.example.com/a/b?tok=1 "
                "or ping @other_user / test@example.com / +7 (999) 123-45-67"
            ),
            recent_context=[
                "Alice: hi @vesper_bot",
                "@vesper_bot: hello there",
                "Bob: asking @someone_else",
            ],
            sender_name="Alice",
            bot_username="vesper_bot",
            max_ctx=5,
        )
        self.assertTrue(target.startswith("SENDER: "))
        self.assertIn("@BOT", target)
        self.assertIn("[url: example.com]", target)
        self.assertIn("@user", target)
        self.assertIn("[email]", target)
        self.assertIn("[phone]", target)
        self.assertNotIn("vesper_bot", target)
        self.assertNotIn("other_user", target)
        self.assertIn("[-3] SENDER: hi @BOT", ctx)
        self.assertIn("[-2] BOT: hello there", ctx)
        self.assertIn("[-1] U1: asking @user", ctx)

    def test_parse_evaluate_payload_validation(self) -> None:
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload([])
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload({"triggerMessage": 123})
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {"triggerMessage": "hi", "recentContext": [1]}
            )
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {"triggerMessage": "hi", "confidenceThreshold": 1.5}
            )
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {"triggerMessage": "hi", "confidenceThreshold": True}
            )

        msg, ctx, sender, bot, th = server.parse_evaluate_payload(
            {
                "triggerMessage": "hello",
                "recentContext": ["Alice: hi"],
                "senderName": "Alice",
                "botUsername": "demo_bot",
                "confidenceThreshold": 0.75,
            }
        )
        self.assertEqual(msg, "hello")
        self.assertEqual(ctx, ["Alice: hi"])
        self.assertEqual(sender, "Alice")
        self.assertEqual(bot, "demo_bot")
        self.assertEqual(th, 0.75)


class KarmaHttpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.state = server.ModelState(
            variant="rumodernbert-base",
            model_repo="slopworks/chat-karma",
        )
        self.httpd = server.create_server("127.0.0.1", 0, self.state)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def _request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict]:
        conn = HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            req_headers = dict(headers or {})
            if body is not None:
                req_headers.setdefault("Content-Type", "application/json")
                req_headers.setdefault("Content-Length", str(len(body)))
            conn.request(method, path, body=body, headers=req_headers)
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            return resp.status, data
        finally:
            conn.close()

    def test_health_loading_then_ready(self) -> None:
        code, data = self._request("GET", "/health")
        self.assertEqual(code, 503)
        self.assertEqual(data["status"], "loading")

        engine = _FakeKarmaEngine(
            server.KarmaEvaluation(False, 0.08, None, None, {}, {})
        )
        self.state.set_ready(engine)

        code, data = self._request("GET", "/health")
        self.assertEqual(code, 200)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["variant"], "rumodernbert-base")
        self.assertEqual(data["modelRepo"], "slopworks/chat-karma")
        self.assertEqual(data["defaultThreshold"], 0.52)

    def test_evaluate_returns_verdict_and_passes_params(self) -> None:
        engine = _FakeKarmaEngine(
            server.KarmaEvaluation(
                toxic=True,
                confidence=0.91,
                severity="moderate",
                category="insult",
                severity_probs={
                    "none": 0.04,
                    "mild": 0.12,
                    "moderate": 0.72,
                    "severe": 0.12,
                },
                category_probs={
                    "none": 0.05,
                    "insult": 0.80,
                    "harassment": 0.10,
                    "provocation": 0.05,
                },
            )
        )
        self.state.set_ready(engine)

        payload = json.dumps(
            {
                "botUsername": "demo_bot",
                "senderName": "Bob",
                "triggerMessage": "@demo_bot you are useless",
                "recentContext": ["@demo_bot: How can I help?"],
                "confidenceThreshold": 0.75,
            }
        ).encode("utf-8")
        code, data = self._request("POST", "/evaluate", body=payload)
        self.assertEqual(code, 200)
        self.assertTrue(data["toxic"])
        self.assertEqual(data["confidence"], 0.91)
        self.assertEqual(data["severity"], "moderate")
        self.assertEqual(data["category"], "insult")
        self.assertEqual(data["variant"], "rumodernbert-base")
        self.assertEqual(engine.last_call["confidence_threshold"], 0.75)

    def test_evaluate_rejects_bad_requests_and_returns_503_when_loading(self) -> None:
        code, _ = self._request(
            "POST",
            "/evaluate",
            body=json.dumps({"triggerMessage": "hello"}).encode("utf-8"),
        )
        self.assertEqual(code, 503)

        engine = _FakeKarmaEngine(
            server.KarmaEvaluation(False, 0.05, None, None, {}, {})
        )
        self.state.set_ready(engine)

        code, _ = self._request("POST", "/evaluate", body=b"{not-json")
        self.assertEqual(code, 400)
        code, _ = self._request("GET", "/unknown")
        self.assertEqual(code, 404)


if __name__ == "__main__":
    unittest.main()
