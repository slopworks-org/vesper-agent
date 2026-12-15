# Roadmap

This document tracks the planned path for `vesper-agent` from the current MVP foundation through closed testing, open beta, and sunsetting the legacy `AnyTalkerBot`.

## Shipped Foundation

- [x] Group-chat and forum-topic Telegram bot with automatic privacy/group settings configuration
- [x] Append-only SQLite thread history with prompt-cache-friendly formatting and hierarchical semantic compaction
- [x] Multimodal image support (photos, spoiler photos, image documents, static sticker replies, replied photos, and media-group albums)
- [x] Owner-only Telegram Mini App admin panel with live runtime settings and thread controls
- [x] Automated unit test suite, CI checks, and live Telegram + OpenRouter E2E test harness

---

## Phase 1: Closed Testing

Milestone: [Closed Testing](https://github.com/slopworks-org/vesper-agent/milestone/1)

1. [ ] **Combined chat and user allowlists** ([#8](https://github.com/slopworks-org/vesper-agent/issues/8))
       Expand access control beyond chat-only allowlists to support combined chat and user allowlists, manageable live from the admin panel.
2. [ ] **Production deployment and infrastructure** ([#9](https://github.com/slopworks-org/vesper-agent/issues/9))
       Containerized deployment, persistent SQLite storage and backups, HTTPS ingress for the admin Mini App, webhook vs. polling support, health checks, and structured logging.
3. [ ] **Closed testing in private groups** ([#10](https://github.com/slopworks-org/vesper-agent/issues/10))
       Deploy to allowlisted private groups, validate real-world group behavior, compaction, media handling, and operational stability, and triage feedback.

---

## Phase 2: Open Beta & Legacy Migration

Milestone: [Open Beta](https://github.com/slopworks-org/vesper-agent/milestone/2)

4. [ ] **Rich text message formatting** ([#11](https://github.com/slopworks-org/vesper-agent/issues/11))
       Convert model Markdown responses into native Telegram formatting with safe escaping, fallback handling, and formatting-aware message splitting.
5. [ ] **Response streaming and continuous typing indicator** ([#12](https://github.com/slopworks-org/vesper-agent/issues/12))
       Keep the `typing` indicator active throughout compaction and generation, and stream responses progressively into Telegram within rate limits.
6. [ ] **Cost control, usage tracking, and rate limiting** ([#13](https://github.com/slopworks-org/vesper-agent/issues/13))
       Track token usage, prompt-cache hit rates, and spend in the admin panel, and enforce configurable per-user and per-chat rate limits or caps.
7. [ ] **Additional media support** ([#14](https://github.com/slopworks-org/vesper-agent/issues/14))
       Add support for voice messages, audio, video/video notes, common documents (PDF, text/code files), and forwarded-message provenance.
8. [ ] **Agentic capabilities and tool use** ([#15](https://github.com/slopworks-org/vesper-agent/issues/15))
       Add web search, URL fetching, reminders/scheduled tasks, and extensible tool/MCP integrations with group-safe controls.
9. [ ] **User karma system and toxicity mitigation** ([#27](https://github.com/slopworks-org/vesper-agent/issues/27))
       Track per-user karma to curb systematic toxic behavior toward the bot with graduated cooldowns or restrictions, gradual recovery, and admin controls.
10. [ ] **Open beta and sunsetting legacy AnyTalkerBot** ([#16](https://github.com/slopworks-org/vesper-agent/issues/16))
        Open public beta access, migrate existing `AnyTalkerBot` users and groups, and retire the legacy bot.
