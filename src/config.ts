import { DEFAULT_MODEL } from "./agent.ts";

export interface Config {
  telegramBotToken: string;
  openRouterApiKey: string;
  openRouterModel: string;
}

function readRequiredEnv(
  env: Record<string, string | undefined>,
  name: string,
): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function loadConfig(
  env: Record<string, string | undefined> = Bun.env,
): Config {
  const telegramBotToken = readRequiredEnv(env, "TELEGRAM_BOT_TOKEN");
  const openRouterApiKey = readRequiredEnv(env, "OPENROUTER_API_KEY");
  const openRouterModel = env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL;

  return {
    telegramBotToken,
    openRouterApiKey,
    openRouterModel,
  };
}
