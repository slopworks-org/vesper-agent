# vesper-agent

Group-chat-only Telegram bot built with [grammY](https://grammy.dev/), [`@openrouter/agent`](https://github.com/OpenRouterTeam/typescript-agent), and [Bun](https://bun.sh/).

## Group-Chat Behavior & Privacy Mode

`vesper-agent` only operates in Telegram **groups and supergroups** (direct messages and channel posts are ignored):

- Every group message (`text` and `caption`) and edit (`edited_message`) is appended to an append-only SQLite thread store (`chat_threads` + `chat_events`).
- Passive messages are stored silently without calling the model.
- The bot replies only when mentioned (`@bot_username`, `text_mention`, or `/cmd@bot_username`) or directly replied to in the group/topic.
- **Access Control:** Optional runtime group (`allowedChatIds`) and user (`allowedUserIds`) allowlists can restrict which groups and Telegram users the bot reads or replies to. Empty lists allow all groups/users; when both are non-empty, both must match (anonymous admins and channel posts cannot match a non-empty user allowlist). Private `/admin` and `/start` access for `ADMIN_OWNER_ID` is never restricted by these allowlists.
- **Automatic Group & Privacy Configuration:** On startup, the bot checks `getMe()` and declaratively calls Telegram's `setMySettings` to set `can_join_groups: true` and `can_read_all_group_messages: true` (disabling Privacy Mode). Per Telegram's rules, groups that already contained the bot before Privacy Mode was disabled still require removing and re-adding the bot (or granting it group admin rights) to receive unmentioned messages.

## Prompt-Cache Architecture

- Thread history is stored in SQLite (`WAL` mode) as immutable canonical `content` lines (`Name: text`, `Name (reply to ...): text`, `Name (edited): text`) so past prompt items stay byte-identical across turns and restarts.
- Consecutive user events are coalesced into a single `user` message alternating with `assistant` replies.
- Context growth uses **three-resolution hierarchical semantic compaction** (`chat_compactions` + batch epoch rotation):
  - **Tier 2 — Coarse Long-Term Archive:** high-level background of distant history (enduring facts, participants, settled decisions).
  - **Tier 1 — Detailed Recent Episodes:** immutable chronological summaries of recently evicted raw batches, never re-summarized while in Tier 1.
  - **Tier 0 — Verbatim Recent Tail:** untouched raw events from `start_seq` onward.
- When prompt size exceeds `MAX_CONTEXT_CHARS`, evicted raw events are summarized into Tier 1 episodes and `start_seq` jumps in one batch; when active summaries exceed budget, oldest Tier 1 episodes (plus any existing Tier 2 archive) fold into an updated Tier 2 archive. Each commit increments the epoch and rotates `promptCacheKey` (`tg:<threadKey>:e<epoch>`), while keeping `sessionId` (`tg:<threadKey>`) sticky for provider prompt-cache hits.

## Setup

1. Install dependencies:

```bash
bun install
```

2. Create a `.env` file from the example and set your Telegram token from [@BotFather](https://t.me/BotFather) and your [OpenRouter](https://openrouter.ai/) API key:

```bash
cp .env.example .env
```

Optional environment variables:

- `OPENROUTER_MODEL` — override the default model (`deepseek/deepseek-v4.1-flash`)
- `OPENROUTER_COMPACTION_MODEL` — override the model used for semantic compaction summaries (defaults to `OPENROUTER_MODEL`)
- `DATABASE_PATH` — SQLite file path (default `./data/vesper.sqlite`)
- `MAX_CONTEXT_CHARS` — prompt character budget before compaction triggers (default `120000`)

### Telegram Mini App Admin Panel (Optional)

You can enable an owner-only web admin panel that opens inside Telegram's built-in Mini App browser:

- `ADMIN_OWNER_ID` — Telegram numeric user ID of the sole bot owner (set once via env, immutable at runtime)
- `ADMIN_WEBAPP_URL` — public `https://` URL pointing to the admin server (via reverse proxy, Cloudflare Tunnel, Tailscale Funnel, etc.)
- `ADMIN_HOST` — local bind address (default `127.0.0.1`)
- `ADMIN_PORT` — local HTTP port (default `8787`)

Both `ADMIN_OWNER_ID` and `ADMIN_WEBAPP_URL` must be set together to enable the panel. When enabled:

- The owner can open the panel from a private chat with the bot via `/admin` (or `/start`) or the owner-scoped **Admin** chat menu button.
- Every API request verifies Telegram's signed `initData` (HMAC-SHA256 with `TELEGRAM_BOT_TOKEN`) and strictly restricts access to `ADMIN_OWNER_ID`.
- Runtime overrides (model, compaction model, custom instructions, reply pause switch, combined group and user allowlists, context/compaction budgets, media & album limits) are stored in SQLite (`bot_settings`) and take effect immediately without restarting the bot.

3. Start the bot:

```bash
bun run dev
```

## Scripts

- `bun run start` — run the bot
- `bun run dev` — run the bot in watch mode
- `bun run admin:demo` — start the admin Mini App locally with seeded demo data (supports `?platform=ios|android`, `?theme=light|dark`, and `?screen=home|model|context|threads|thread-detail|...` for UI previews and screenshots)
- `bun run check` — run typecheck, lint, format check, unused-code check, and unit tests
- `bun run e2e:auth` — authorize a dedicated Telegram test user and save local E2E credentials to `~/.config/vesper-agent/e2e.env`
- `bun run test:e2e` — run live end-to-end tests against real Telegram and OpenRouter (if `TELEGRAM_TEST_CHAT_ID` is unset, automatically finds or creates a dedicated `Vesper E2E (@<bot_username>)` group with the bot and saves `TELEGRAM_TEST_CHAT_ID` to `~/.config/vesper-agent/e2e.env`)
- `bun run e2e:chat [--external] [--chat <id>] "<message 1>" ...` — send real message(s) through Telegram to a group chat (auto-provisions/reuses the E2E group when `--chat` and `TELEGRAM_TEST_CHAT_ID` are unset) and print bot replies

## Roadmap

See [ROADMAP.md](ROADMAP.md) for planned milestones and tracked GitHub issues.

## License

[AGPL-3.0-or-later](LICENSE)
