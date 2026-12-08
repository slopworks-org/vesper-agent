import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_MODEL } from "../src/agent.ts";

export interface E2eConfig {
  telegramBotToken: string;
  openRouterApiKey: string;
  openRouterModel: string;
  telegramTestApiId: number;
  telegramTestApiHash: string;
  telegramTestSession: string;
  telegramTestChatId?: number | undefined;
}

export function getPersistentConfigDir(): string {
  const xdgConfigHome = Bun.env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdgConfigHome || join(homedir(), ".config");
  return join(baseDir, "vesper-agent");
}

export function getPersistentE2eEnvPath(): string {
  return join(getPersistentConfigDir(), "e2e.env");
}

function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    result[key] = value;
  }

  return result;
}

function readEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) {
    return {};
  }
  return parseEnvContent(readFileSync(filePath, "utf8"));
}

export function loadMergedE2eEnv(
  cwd = process.cwd(),
  processEnv: Record<string, string | undefined> = Bun.env,
): Record<string, string | undefined> {
  const persistentEnv = readEnvFile(getPersistentE2eEnvPath());
  const localEnv = readEnvFile(resolve(cwd, ".env"));
  const localE2eEnv = readEnvFile(resolve(cwd, ".env.e2e"));

  const merged: Record<string, string | undefined> = {
    ...persistentEnv,
    ...localEnv,
    ...localE2eEnv,
  };

  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  return merged;
}

function requireVar(
  env: Record<string, string | undefined>,
  name: string,
): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing E2E environment variable: ${name}. Run \`bun run e2e:auth\` or set it in ${getPersistentE2eEnvPath()}.`,
    );
  }
  return value;
}

export function loadE2eConfig(
  cwd = process.cwd(),
  processEnv: Record<string, string | undefined> = Bun.env,
): E2eConfig {
  const env = loadMergedE2eEnv(cwd, processEnv);

  const rawApiId = requireVar(env, "TELEGRAM_TEST_API_ID");
  const telegramTestApiId = Number.parseInt(rawApiId, 10);
  if (!Number.isInteger(telegramTestApiId) || telegramTestApiId <= 0) {
    throw new Error(
      `Invalid TELEGRAM_TEST_API_ID: expected a positive integer.`,
    );
  }

  let telegramTestChatId: number | undefined;
  const rawChatId = env.TELEGRAM_TEST_CHAT_ID?.trim();
  if (rawChatId) {
    if (!/^-?\d+$/.test(rawChatId)) {
      throw new Error(
        "Invalid TELEGRAM_TEST_CHAT_ID: expected a non-zero integer.",
      );
    }
    const parsedChatId = Number(rawChatId);
    if (!Number.isSafeInteger(parsedChatId) || parsedChatId === 0) {
      throw new Error(
        "Invalid TELEGRAM_TEST_CHAT_ID: expected a non-zero safe integer.",
      );
    }
    telegramTestChatId = parsedChatId;
  }

  return {
    telegramBotToken: requireVar(env, "TELEGRAM_BOT_TOKEN"),
    openRouterApiKey: requireVar(env, "OPENROUTER_API_KEY"),
    openRouterModel: env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL,
    telegramTestApiId,
    telegramTestApiHash: requireVar(env, "TELEGRAM_TEST_API_HASH"),
    telegramTestSession: requireVar(env, "TELEGRAM_TEST_SESSION"),
    telegramTestChatId,
  };
}

function formatEnvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) {
    return value;
  }
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${escaped}"`;
}

export function saveE2eEnv(
  updates: Record<string, string>,
  filePath = getPersistentE2eEnvPath(),
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);

  const existing = readEnvFile(filePath);
  const combined: Record<string, string> = { ...existing };

  for (const [key, value] of Object.entries(updates)) {
    const trimmed = value.trim();
    if (trimmed) {
      combined[key] = trimmed;
    }
  }

  const lines = Object.entries(combined)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${formatEnvValue(value)}`);

  writeFileSync(filePath, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
}
