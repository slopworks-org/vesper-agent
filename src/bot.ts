import { Bot, type BotConfig, type Context } from "grammy";
import type { Agent } from "./agent.ts";

export const START_MESSAGE = "Hello! Ask me anything and I'll reply.";
export const EMPTY_RESPONSE_MESSAGE =
  "I couldn't generate a response. Please try again.";
export const ERROR_MESSAGE =
  "Something went wrong while generating a response. Please try again.";

const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;

function splitMessage(text: string): string[] {
  if (text.length <= MAX_TELEGRAM_MESSAGE_LENGTH) {
    return [text];
  }

  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += MAX_TELEGRAM_MESSAGE_LENGTH) {
    chunks.push(text.slice(i, i + MAX_TELEGRAM_MESSAGE_LENGTH));
  }
  return chunks;
}

export function createBot(
  token: string,
  agent: Agent,
  config?: BotConfig<Context>,
): Bot {
  const bot = config ? new Bot(token, config) : new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(START_MESSAGE);
  });

  bot.on("message:text", async (ctx) => {
    await ctx.replyWithChatAction("typing");

    let answer: string;
    try {
      answer = await agent.ask(ctx.message.text);
    } catch (error) {
      console.error("Failed to generate agent response:", error);
      await ctx.reply(ERROR_MESSAGE);
      return;
    }

    const replyText = answer || EMPTY_RESPONSE_MESSAGE;
    for (const chunk of splitMessage(replyText)) {
      await ctx.reply(chunk);
    }
  });

  bot.catch((error) => {
    console.error("Unhandled bot error:", error.error);
  });

  return bot;
}
