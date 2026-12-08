import { Bot } from "grammy";
import { loadE2eConfig } from "./env.ts";
import { startLocalBot, TelegramTestDriver } from "./telegram-driver.ts";

interface CliArgs {
  external: boolean;
  prompts: string[];
}

function parseArgs(argv: string[]): CliArgs {
  let external = false;
  const prompts: string[] = [];

  for (const arg of argv) {
    if (arg === "--external") {
      external = true;
    } else {
      prompts.push(arg);
    }
  }

  return { external, prompts };
}

async function main(): Promise<void> {
  const { external, prompts } = parseArgs(process.argv.slice(2));
  if (prompts.length === 0) {
    console.error(
      'Usage: bun run e2e:chat [--external] "<message 1>" ["<message 2>" ...]',
    );
    process.exit(1);
  }

  const config = loadE2eConfig();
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
    console.log(`Connected as ${self.name} -> @${botUsername}`);

    for (const prompt of prompts) {
      console.log(`\n>>> ${prompt}`);
      const reply = await driver.sendAndWait(prompt);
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
