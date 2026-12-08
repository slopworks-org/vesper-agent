# vesper-agent

Group-chat-only Telegram bot built with [grammY](https://grammy.dev/), [`@openrouter/agent`](https://github.com/OpenRouterTeam/typescript-agent), and [Bun](https://bun.sh/).

## Group-Chat Behavior & Privacy Mode

`vesper-agent` only operates in Telegram **groups and supergroups** (direct messages and channel posts are ignored):

- Every group message (`text` and `caption`) and edit (`edited_message`) is appended to an append-only SQLite thread store (`chat_threads` + `chat_events`).
- Passive messages are stored silently without calling the model.
- The bot replies only when mentioned (`@bot_username`, `text_mention`, or `/cmd@bot_username`) or directly replied to in the group/topic.
- **BotFather Privacy Mode:** To receive unmentioned group messages as conversation context, disable Privacy Mode for your bot in [@BotFather](https://t.me/BotFather) (`/setprivacy` -> `Disable`) or promote the bot to group admin. On startup, the bot logs a warning if `can_read_all_group_messages` is `false`.

## Prompt-Cache Architecture

- Thread history is stored in SQLite (`WAL` mode) as immutable canonical `content` lines (`Name: text`, `Name (reply to ...): text`, `Name (edited): text`) so past prompt items stay byte-identical across turns and restarts.
- Consecutive user events are coalesced into a single `user` message alternating with `assistant` replies.
- Context growth uses batch epoch compaction rather than a sliding window: when total characters exceed the limit, `start_seq` advances in a single batch jump to the retained suffix, incrementing the epoch and rotating the `promptCacheKey` (`tg:<threadKey>:e<epoch>`), while keeping `sessionId` (`tg:<threadKey>`) sticky for provider prompt-cache hits.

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
- `DATABASE_PATH` — SQLite file path (default `./data/vesper.sqlite`)

3. Start the bot:

```bash
bun run dev
```

## Scripts

- `bun run start` — run the bot
- `bun run dev` — run the bot in watch mode
- `bun run check` — run typecheck, lint, format check, unused-code check, and unit tests
- `bun run e2e:auth` — authorize a dedicated Telegram test user and save local E2E credentials to `~/.config/vesper-agent/e2e.env`
- `bun run test:e2e` — run live end-to-end tests against real Telegram and OpenRouter (set `TELEGRAM_TEST_CHAT_ID` to a test group/supergroup chat ID to run group tests)
- `bun run e2e:chat [--external] [--chat <id>] "<message 1>" ...` — send real message(s) through Telegram to a group chat (or `TELEGRAM_TEST_CHAT_ID`) and print bot replies

## License

[AGPL-3.0-or-later](LICENSE)
