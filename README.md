# vesper-agent

Telegram bot built with [grammY](https://grammy.dev/) and [Bun](https://bun.sh/).

## Setup

1. Install dependencies:

```bash
bun install
```

2. Create a `.env` file from the example and set your token from [@BotFather](https://t.me/BotFather):

```bash
cp .env.example .env
```

3. Start the bot:

```bash
bun run dev
```

## Scripts

- `bun run start` — run the bot
- `bun run dev` — run the bot in watch mode
- `bun run check` — run typecheck, lint, format check, unused-code check, and tests

## License

[AGPL-3.0-or-later](LICENSE)
