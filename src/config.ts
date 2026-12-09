import { DEFAULT_MODEL } from "./agent.ts";
import {
  DEFAULT_DATABASE_PATH,
  DEFAULT_MAX_CONTEXT_CHARS,
} from "./thread-store.ts";

export interface Config {
  telegramBotToken: string;
  openRouterApiKey: string;
  openRouterModel: string;
  openRouterCompactionModel: string;
  databasePath: string;
  maxContextChars: number;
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

function readOptionalPositiveIntEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid ${name}: expected a positive integer, got "${raw}".`,
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ${name}: expected a positive integer, got "${raw}".`,
    );
  }
  return parsed;
}

export function loadConfig(
  env: Record<string, string | undefined> = Bun.env,
): Config {
  const telegramBotToken = readRequiredEnv(env, "TELEGRAM_BOT_TOKEN");
  const openRouterApiKey = readRequiredEnv(env, "OPENROUTER_API_KEY");
  const openRouterModel = env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL;
  const openRouterCompactionModel =
    env.OPENROUTER_COMPACTION_MODEL?.trim() || openRouterModel;
  const databasePath = env.DATABASE_PATH?.trim() || DEFAULT_DATABASE_PATH;
  const maxContextChars = readOptionalPositiveIntEnv(
    env,
    "MAX_CONTEXT_CHARS",
    DEFAULT_MAX_CONTEXT_CHARS,
  );

  return {
    telegramBotToken,
    openRouterApiKey,
    openRouterModel,
    openRouterCompactionModel,
    databasePath,
    maxContextChars,
  };
}
