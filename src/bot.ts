import { Bot, type BotConfig, type Context } from "grammy";

export const HELLO_MESSAGE = "Hello, world!";

export function createBot(token: string, config?: BotConfig<Context>): Bot {
  const bot = config ? new Bot(token, config) : new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(HELLO_MESSAGE);
  });

  bot.on("message:text", async (ctx) => {
    await ctx.reply(HELLO_MESSAGE);
  });

  bot.catch((error) => {
    console.error("Unhandled bot error:", error.error);
  });

  return bot;
}
