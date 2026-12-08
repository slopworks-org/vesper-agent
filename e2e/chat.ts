import { Bot } from "grammy";
import { loadE2eConfig } from "./env.ts";
import { startLocalBot, TelegramTestDriver } from "./telegram-driver.ts";

interface CliArgs {
  external: boolean;
  chatId?: number | undefined;
  prompts: string[];
}

function parseChatId(raw: string): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid --chat value "${raw}": expected an integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value === 0) {
    throw new Error(
      `Invalid --chat value "${raw}": expected a non-zero integer.`,
    );
  }
  return value;
}

function parseArgs(argv: string[]): CliArgs {
  let external = false;
  let chatId: number | undefined;
  const prompts: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--external") {
      external = true;
    } else if (arg === "--chat") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value after --chat.");
      }
      chatId = parseChatId(next);
      i += 1;
    } else if (arg.startsWith("--chat=")) {
      chatId = parseChatId(arg.slice("--chat=".length));
    } else {
      prompts.push(arg);
    }
  }

  return { external, chatId, prompts };
}

async function main(): Promise<void> {
  const {
    external,
    chatId: argChatId,
    prompts,
  } = parseArgs(process.argv.slice(2));
  if (prompts.length === 0) {
    console.error(
      'Usage: bun run e2e:chat [--external] [--chat <group_id>] "<message 1>" ["<message 2>" ...]',
    );
    process.exit(1);
  }

  const config = loadE2eConfig();
  const targetChatId = argChatId ?? config.telegramTestChatId;
  if (targetChatId === undefined) {
    console.error(
      "Missing group chat ID: pass --chat <group_id> or set TELEGRAM_TEST_CHAT_ID (the bot ignores DMs).",
    );
    process.exit(1);
  }

  let botUsername: string;
  let stopBot: (() => Promise<void>) | null = null;

  if (external) {
    const botApi = new Bot(config.telegramBotToken);
    const me = await botApi.api.getMe();
    if (!me.username) {
      throw new Error("Bot does not have a username.");
    }
    botUsername = me.username;
  } else {
    const running = await startLocalBot(config);
    botUsername = running.username;
    stopBot = running.stop;
  }

  const driver = new TelegramTestDriver(config);

  try {
    const self = await driver.connect(botUsername);
    console.log(
      `Connected as ${self.name} -> @${botUsername} (chat ${targetChatId})`,
    );

    for (const prompt of prompts) {
      console.log(`\n>>> ${prompt}`);
      const reply = await driver.sendAndWait(prompt, { chatId: targetChatId });
      console.log(
        `<<< (${reply.elapsedMs}ms, typing: ${reply.sawTyping ? "yes" : "no"}, messages: ${reply.messages.length})`,
      );
      for (const message of reply.messages) {
        const tag = message.edited ? " [edited]" : "";
        console.log(`--- message #${message.id}${tag} ---`);
        console.log(message.text);
        if (message.entities.length > 0) {
          console.log(
            `entities: ${message.entities.map((e) => e.kind).join(", ")}`,
          );
        }
      }
    }
  } finally {
    await driver.close();
    if (stopBot) {
      await stopBot();
    }
  }
}

if (import.meta.main) {
  await main();
}
