import { DEFAULT_MODEL } from "./agent.ts";
import {
  DEFAULT_DATABASE_PATH,
  DEFAULT_MAX_CONTEXT_CHARS,
} from "./thread-store.ts";

export const DEFAULT_ADMIN_HOST = "127.0.0.1";
export const DEFAULT_ADMIN_PORT = 8787;

interface AdminConfig {
  ownerId: number;
  webAppUrl: string;
  host: string;
  port: number;
}

export interface Config {
  telegramBotToken: string;
  openRouterApiKey: string;
  openRouterModel: string;
  openRouterCompactionModel: string;
  databasePath: string;
  maxContextChars: number;
  admin?: AdminConfig | undefined;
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

function parsePositiveSafeInt(raw: string, name: string): number {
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

function readOptionalPositiveIntEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return defaultValue;
  }
  return parsePositiveSafeInt(raw, name);
}

function parseAdminWebAppUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid ADMIN_WEBAPP_URL: expected a valid https:// URL, got "${raw}".`,
    );
  }

  if (parsed.protocol !== "https:") {
    throw new Error(
      `Invalid ADMIN_WEBAPP_URL: Telegram Mini Apps require an https:// URL, got "${raw}".`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      "Invalid ADMIN_WEBAPP_URL: URL must not include embedded credentials.",
    );
  }

  const normalized = parsed.toString();
  return normalized.endsWith("/") && parsed.pathname !== "/"
    ? normalized.slice(0, -1)
    : normalized;
}

function loadAdminConfig(
  env: Record<string, string | undefined>,
): AdminConfig | undefined {
  const rawOwnerId = env.ADMIN_OWNER_ID?.trim();
  const rawWebAppUrl = env.ADMIN_WEBAPP_URL?.trim();

  if (!rawOwnerId && !rawWebAppUrl) {
    return undefined;
  }

  if (!rawOwnerId) {
    throw new Error(
      "Missing ADMIN_OWNER_ID: both ADMIN_OWNER_ID and ADMIN_WEBAPP_URL are required to enable the admin panel.",
    );
  }

  if (!rawWebAppUrl) {
    throw new Error(
      "Missing ADMIN_WEBAPP_URL: both ADMIN_OWNER_ID and ADMIN_WEBAPP_URL are required to enable the admin panel.",
    );
  }

  const ownerId = parsePositiveSafeInt(rawOwnerId, "ADMIN_OWNER_ID");
  const webAppUrl = parseAdminWebAppUrl(rawWebAppUrl);
  const host = env.ADMIN_HOST?.trim() || DEFAULT_ADMIN_HOST;
  const port = readOptionalPositiveIntEnv(
    env,
    "ADMIN_PORT",
    DEFAULT_ADMIN_PORT,
  );
  if (port > 65_535) {
    throw new Error(
      `Invalid ADMIN_PORT: expected an integer between 1 and 65535, got "${port}".`,
    );
  }

  return {
    ownerId,
    webAppUrl,
    host,
    port,
  };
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
  const admin = loadAdminConfig(env);

  const config: Config = {
    telegramBotToken,
    openRouterApiKey,
    openRouterModel,
    openRouterCompactionModel,
    databasePath,
    maxContextChars,
  };

  if (admin !== undefined) {
    config.admin = admin;
  }

  return config;
}
