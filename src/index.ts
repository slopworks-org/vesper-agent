import { createAgent } from "./agent.ts";
import { createBot } from "./bot.ts";
import { loadConfig } from "./config.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const agent = createAgent({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
  });
  const bot = createBot(config.telegramBotToken, agent);

  const shutdown = (): void => {
    void bot.stop();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await bot.start({
    onStart: (botInfo) => {
      const label = botInfo.username
        ? `@${botInfo.username}`
        : botInfo.first_name;
      console.log(`Bot ${label} is running`);
    },
  });
}

if (import.meta.main) {
  await main();
}
