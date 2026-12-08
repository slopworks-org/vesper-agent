import { createAgent } from "./agent.ts";
import { createBot } from "./bot.ts";
import { loadConfig } from "./config.ts";
import { ChatThreadStore } from "./thread-store.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const agent = createAgent({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
  });
  const store = new ChatThreadStore(config.databasePath);
  const bot = createBot(config.telegramBotToken, agent, store);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void bot.stop();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    await bot.start({
      onStart: (botInfo) => {
        const label = botInfo.username
          ? `@${botInfo.username}`
          : botInfo.first_name;
        console.log(`Bot ${label} is running`);

        if (!botInfo.can_read_all_group_messages) {
          console.warn(
            "Warning: BotFather Privacy Mode is enabled (can_read_all_group_messages=false). Passive group messages will not be delivered unless Privacy Mode is disabled (/setprivacy -> Disable in @BotFather) or the bot is made a group admin.",
          );
        }
      },
    });
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  await main();
}
