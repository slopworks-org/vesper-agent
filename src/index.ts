import { createAgent } from "./agent.ts";
import { createBot, ensureGroupBotSettings } from "./bot.ts";
import { loadConfig } from "./config.ts";
import { ChatThreadStore } from "./thread-store.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const agent = createAgent({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
    compactionModel: config.openRouterCompactionModel,
  });
  const store = new ChatThreadStore(config.databasePath, {
    maxContextChars: config.maxContextChars,
  });
  const bot = createBot(config.telegramBotToken, agent, store);

  let shuttingDown = false;
  let stopPromise: Promise<void> | undefined;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    stopPromise = bot.stop().catch((error: unknown) => {
      console.error("Failed to stop bot:", error);
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    const settings = await ensureGroupBotSettings(bot);
    if (settings.updated) {
      console.log(
        "Configured bot group settings via setMySettings (can_join_groups=true, can_read_all_group_messages=true). Note: existing groups joined before Privacy Mode was disabled require removing and re-adding the bot or granting it admin rights.",
      );
    }

    await bot.start({
      onStart: (botInfo) => {
        const label = botInfo.username
          ? `@${botInfo.username}`
          : botInfo.first_name;
        console.log(`Bot ${label} is running`);

        if (!botInfo.can_read_all_group_messages) {
          console.warn(
            "Warning: BotFather Privacy Mode is enabled (can_read_all_group_messages=false). Passive group messages will not be delivered unless Privacy Mode is disabled or the bot is made a group admin (existing groups need remove + re-add after disabling).",
          );
        }
      },
    });
  } finally {
    if (stopPromise) {
      await stopPromise;
    }
    try {
      await bot.stop();
    } catch (error) {
      console.error("Failed to stop bot:", error);
    }
    store.close();
  }
}

if (import.meta.main) {
  await main();
}
