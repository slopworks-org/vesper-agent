# vesper-agent

Telegram bot built with [grammY](https://grammy.dev/), [`@openrouter/agent`](https://github.com/OpenRouterTeam/typescript-agent), and [Bun](https://bun.sh/).

## Setup

1. Install dependencies:

```bash
bun install
```

2. Create a `.env` file from the example and set your Telegram token from [@BotFather](https://t.me/BotFather) and your [OpenRouter](https://openrouter.ai/) API key:

```bash
cp .env.example .env
```

Optionally set `OPENROUTER_MODEL` to override the default model (`deepseek/deepseek-v4.1-flash`).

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
