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
        recent_context: Sequence[server.KarmaContextItem] = (),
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

    def test_long_assistant_reply_preserves_all_five_turns_and_headers(self) -> None:
        long_reply = "word " * 450  # 2,250 chars
        _, ctx = server.format_karma_pair(
            trigger_message="@vesper_bot follow up",
            recent_context=[
                {"role": "user", "senderName": "Alice", "text": "turn one"},
                {"role": "assistant", "text": long_reply},
                {"role": "user", "senderName": "Bob", "text": "turn three"},
                {"role": "user", "senderName": "Alice", "text": "turn four"},
                {"role": "assistant", "text": "turn five"},
            ],
            sender_name="Alice",
            bot_username="vesper_bot",
            max_ctx=5,
        )
        lines = ctx.split("\n")
        self.assertEqual(len(lines), 5)
        self.assertLessEqual(len(ctx), server.MAX_CONTEXT_CHARS)
        self.assertEqual(lines[0], "[-5] SENDER: turn one")
        self.assertTrue(lines[1].startswith("[-4] BOT: "))
        self.assertTrue(lines[1].endswith("…"))
        self.assertLessEqual(
            len(lines[1]) - len("[-4] BOT: "),
            server.MAX_CTX_TURN_CHARS + 1,
        )
        self.assertEqual(lines[2], "[-3] U1: turn three")
        self.assertEqual(lines[3], "[-2] SENDER: turn four")
        self.assertEqual(lines[4], "[-1] BOT: turn five")

    def test_overall_context_cap_drops_oldest_whole_turns(self) -> None:
        turns = [
            {"role": "user", "senderName": f"User{i}", "text": ("x" * 260) + f" #{i}"}
            for i in range(1, 9)
        ]
        _, ctx = server.format_karma_pair(
            trigger_message="ping",
            recent_context=turns,
            sender_name="Sender",
            bot_username="vesper_bot",
            max_ctx=8,
        )
        self.assertLessEqual(len(ctx), server.MAX_CONTEXT_CHARS)
        lines = ctx.split("\n")
        self.assertEqual(len(lines), 5)
        for idx, line in enumerate(lines):
            expected_rel = -(len(lines) - idx)
            self.assertRegex(line, rf"^\[{expected_rel}\] U\d+: ")
        # Oldest 3 turns (User1..User3) were dropped cleanly before hitting cap
        self.assertEqual(lines[-1][:9], "[-1] U8: ")
        self.assertTrue(all("x" * 219 in line for line in lines))

    def test_display_names_with_colons_structured_and_plain(self) -> None:
        # Structured items
        _, ctx_struct = server.format_karma_pair(
            trigger_message="question",
            recent_context=[
                {"role": "user", "senderName": "Alice :D", "text": "hey there"},
                {"role": "user", "senderName": "Bob :)", "text": "hi Alice"},
                {"role": "user", "senderName": "Carol (dev)", "text": "checking in"},
                {"role": "assistant", "text": "hello all"},
            ],
            sender_name="Alice :D",
            bot_username="vesper_bot",
        )
        self.assertEqual(
            ctx_struct.split("\n"),
            [
                "[-4] SENDER: hey there",
                "[-3] U1: hi Alice",
                "[-2] U2: checking in",
                "[-1] BOT: hello all",
            ],
        )

        # Plain-string items
        _, ctx_plain = server.format_karma_pair(
            trigger_message="question",
            recent_context=[
                "Alice :D: hey there",
                "Bob :): hi Alice",
                "@vesper_bot: hello all",
            ],
            sender_name="Alice :D",
            bot_username="vesper_bot",
        )
        self.assertEqual(
            ctx_plain.split("\n"),
            [
                "[-3] SENDER: hey there",
                "[-2] U1: hi Alice",
                "[-1] BOT: hello all",
            ],
        )

    def test_reply_header_plain_strings_strip_headers_cleanly(self) -> None:
        _, ctx = server.format_karma_pair(
            trigger_message="ok",
            recent_context=[
                'Alice (reply to @vesper_bot: "hello: world"): thanks',
                'Alice :D (edited; reply to Bob: "a): b"): ok',
                'Bob (external reply to News: "quote"): look',
                'Carol (reply to Name (forwarded from Channel, 2026-01-01): "q\\"x"): nested\nsecond line',
                "https://example.com/path",
                "12:30 standup",
            ],
            sender_name="Alice :D",
            bot_username="vesper_bot",
            max_ctx=10,
        )
        lines = ctx.split("\n")
        self.assertEqual(lines[0], "[-6] U1: thanks")
        self.assertEqual(lines[1], "[-5] SENDER: ok")
        self.assertEqual(lines[2], "[-4] U2: look")
        self.assertEqual(lines[3], "[-3] U3: nested")
        self.assertEqual(lines[4], "second line")
        self.assertEqual(lines[5], "[-2] [url: example.com]")
        self.assertEqual(lines[6], "[-1] 12:30 standup")
        self.assertNotIn("hello: world", ctx)
        self.assertNotIn("a): b", ctx)
        self.assertNotIn("external reply to", ctx)
        self.assertNotIn("forwarded from Channel", ctx)

    def test_emoticon_parens_bare_quotes_empty_annotations_and_colon_prefix(self) -> None:
        cases = [
            ('Alice (reply to Bob :): "hi"): thanks', "Alice", "[-1] SENDER: thanks"),
            ("Alice (reply to Bob :)): thanks", "Alice", "[-1] SENDER: thanks"),
            ('Alice (reply to Bob :(: "hi"): thanks', "Alice", "[-1] SENDER: thanks"),
            (
                'Dan (forwarded from Grace :), 2026-01-02; reply to Eve: "local quote"): final text',
                "Dan",
                "[-1] SENDER: final text",
            ),
            (
                'Cara "C (reply to Bob "Boss: "quoted text"): hello',
                'Cara "C',
                "[-1] SENDER: hello",
            ),
            ('Alice (reply to Bob: "hi")', "Alice", ""),
            ("Alice:D: hey", "Alice", "[-1] U1: hey"),
            ('Bob (reply to Eve :): "hi"): ok', "Alice", "[-1] U1: ok"),
        ]
        for line, sender_name, expected in cases:
            with self.subTest(line=line, sender_name=sender_name):
                _, ctx = server.format_karma_pair(
                    trigger_message="ping",
                    recent_context=[line],
                    sender_name=sender_name,
                    bot_username="vesper_bot",
                )
                self.assertEqual(ctx, expected)

    def test_structured_and_plain_backwards_compat_and_empty_filtering(self) -> None:
        _, ctx = server.format_karma_pair(
            trigger_message="ping",
            recent_context=[
                {"role": "user", "senderName": "Dropped", "text": "   "},
                {"role": "user", "senderName": "Older", "text": "too old"},
                "   ",
                {"role": "user", "senderName": None, "text": "Bob: fallback plain"},
                "Alice: plain string",
                {"role": "assistant", "text": "bot answer"},
            ],
            sender_name="Alice",
            bot_username="vesper_bot",
            max_ctx=3,
        )
        self.assertEqual(
            ctx.split("\n"),
            [
                "[-3] U1: fallback plain",
                "[-2] SENDER: plain string",
                "[-1] BOT: bot answer",
            ],
        )

    def test_parse_evaluate_payload_structured_validation(self) -> None:
        msg, ctx, sender, bot, th = server.parse_evaluate_payload(
            {
                "triggerMessage": "hello",
                "recentContext": [
                    {"role": "user", "senderName": "Alice :D", "text": "hi"},
                    {"role": "user", "text": "no sender"},
                    {"role": "assistant", "senderName": None, "text": "reply"},
                    "Bob: legacy",
                ],
                "senderName": "Alice :D",
                "botUsername": "demo_bot",
                "confidenceThreshold": 0.75,
            }
        )
        self.assertEqual(msg, "hello")
        self.assertEqual(sender, "Alice :D")
        self.assertEqual(bot, "demo_bot")
        self.assertEqual(th, 0.75)
        self.assertEqual(
            ctx,
            [
                {"role": "user", "senderName": "Alice :D", "text": "hi"},
                {"role": "user", "senderName": None, "text": "no sender"},
                {"role": "assistant", "senderName": None, "text": "reply"},
                "Bob: legacy",
            ],
        )

        # Invalid role
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {
                    "triggerMessage": "hi",
                    "recentContext": [{"role": "system", "text": "nope"}],
                }
            )
        # Missing or non-str text
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {"triggerMessage": "hi", "recentContext": [{"role": "user"}]}
            )
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {
                    "triggerMessage": "hi",
                    "recentContext": [{"role": "user", "text": 42}],
                }
            )
        # Non-str senderName
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {
                    "triggerMessage": "hi",
                    "recentContext": [
                        {"role": "user", "senderName": 123, "text": "x"}
                    ],
                }
            )
        # Exceeds 32 entries
        with self.assertRaises(ValueError):
            server.parse_evaluate_payload(
                {"triggerMessage": "hi", "recentContext": ["a"] * 33}
            )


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

    def test_evaluate_accepts_structured_recent_context(self) -> None:
        engine = _FakeKarmaEngine(
            server.KarmaEvaluation(False, 0.12, None, None, {}, {})
        )
        self.state.set_ready(engine)

        structured_ctx = [
            {"role": "user", "senderName": "Alice :D", "text": "hello"},
            {"role": "assistant", "senderName": "@demo_bot", "text": "hi"},
            "Bob: legacy line",
        ]
        payload = json.dumps(
            {
                "botUsername": "demo_bot",
                "senderName": "Alice :D",
                "triggerMessage": "@demo_bot ping",
                "recentContext": structured_ctx,
            }
        ).encode("utf-8")
        code, data = self._request("POST", "/evaluate", body=payload)
        self.assertEqual(code, 200)
        self.assertFalse(data["toxic"])
        self.assertEqual(engine.last_call["recent_context"], structured_ctx)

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
