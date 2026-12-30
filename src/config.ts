import { DEFAULT_RUNTIME_SETTINGS } from "./admin/settings-store.ts";
import { DEFAULT_MODEL } from "./agent.ts";
import type { AsrMode } from "./audio-transcriber.ts";
import {
  DEFAULT_KARMA_GATE_THRESHOLD,
  type KarmaEvaluatorMode,
} from "./karma-evaluator.ts";
import { type LogFormat, resolveLogFormat } from "./log.ts";
import {
  DEFAULT_DATABASE_PATH,
  DEFAULT_MAX_CONTEXT_CHARS,
} from "./thread-store.ts";

export const DEFAULT_ADMIN_HOST = "127.0.0.1";
export const DEFAULT_ADMIN_PORT = 8787;

interface HttpConfig {
  host: string;
  port: number;
}

interface AdminConfig extends HttpConfig {
  ownerId: number;
  webAppUrl: string;
}

export interface Config {
  telegramBotToken: string;
  openRouterApiKey: string;
  openRouterModel: string;
  openRouterProvider?: string | undefined;
  openRouterCompactionModel: string;
  openRouterCompactionProvider?: string | undefined;
  databasePath: string;
  maxContextChars: number;
  toolsEnabled: boolean;
  logFormat: LogFormat;
  http: HttpConfig;
  admin?: AdminConfig | undefined;
  proactiveTriggerUrl?: string | undefined;
  proactiveTriggerTimeoutMs?: number | undefined;
  karmaSidecarUrl?: string | undefined;
  karmaSidecarTimeoutMs?: number | undefined;
  karmaEvaluatorMode: KarmaEvaluatorMode;
  karmaGateThreshold: number;
  asrSidecarUrl?: string | undefined;
  asrSidecarTimeoutMs?: number | undefined;
  asrMode: AsrMode;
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

function readOptionalBooleanEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: boolean,
): boolean {
  const raw = env[name]?.trim();
  if (!raw) {
    return defaultValue;
  }
  const normalized = raw.toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new Error(
    `Invalid ${name}: expected "true", "false", "1", or "0", got "${raw}".`,
  );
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

function parseHttpServiceUrl(raw: string, envName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid ${envName}: expected a valid http:// or https:// URL, got "${raw}".`,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid ${envName}: expected an http:// or https:// URL, got "${raw}".`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      `Invalid ${envName}: URL must not include embedded credentials.`,
    );
  }

  const normalized = parsed.toString();
  return normalized.endsWith("/") && parsed.pathname !== "/"
    ? normalized.slice(0, -1)
    : normalized;
}

function parseKarmaEvaluatorMode(
  raw: string | undefined,
  hasSidecarUrl: boolean,
): KarmaEvaluatorMode {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) {
    return hasSidecarUrl ? "hybrid" : "remote";
  }
  if (trimmed === "remote" || trimmed === "hybrid" || trimmed === "local") {
    if (trimmed === "local" && !hasSidecarUrl) {
      throw new Error(
        'Invalid KARMA_EVALUATOR_MODE: "local" requires KARMA_SIDECAR_URL to be set.',
      );
    }
    return trimmed;
  }
  throw new Error(
    `Invalid KARMA_EVALUATOR_MODE: expected "remote", "hybrid", or "local", got "${raw}".`,
  );
}

function parseKarmaGateThreshold(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_KARMA_GATE_THRESHOLD;
  }
  const value = parsePositiveSafeInt(trimmed, "KARMA_GATE_THRESHOLD");
  if (value > 99) {
    throw new Error(
      `Invalid KARMA_GATE_THRESHOLD: expected an integer between 1 and 99, got "${trimmed}".`,
    );
  }
  return value;
}

function parseAsrMode(
  raw: string | undefined,
  hasSidecarUrl: boolean,
): AsrMode {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) {
    return hasSidecarUrl ? "fallback" : "remote";
  }
  if (trimmed === "remote" || trimmed === "fallback" || trimmed === "local") {
    if (trimmed === "local" && !hasSidecarUrl) {
      throw new Error(
        'Invalid ASR_MODE: "local" requires ASR_SIDECAR_URL to be set.',
      );
    }
    return trimmed;
  }
  throw new Error(
    `Invalid ASR_MODE: expected "remote", "fallback", or "local", got "${raw}".`,
  );
}

function loadHttpConfig(env: Record<string, string | undefined>): HttpConfig {
  const host = env.ADMIN_HOST?.trim() || env.HOST?.trim() || DEFAULT_ADMIN_HOST;
  const rawAdminPort = env.ADMIN_PORT?.trim();
  const rawPort = env.PORT?.trim();
  const portEnvName = rawAdminPort ? "ADMIN_PORT" : "PORT";
  const port = rawAdminPort
    ? parsePositiveSafeInt(rawAdminPort, "ADMIN_PORT")
    : rawPort
      ? parsePositiveSafeInt(rawPort, "PORT")
      : DEFAULT_ADMIN_PORT;
  if (port > 65_535) {
    throw new Error(
      `Invalid ${portEnvName}: expected an integer between 1 and 65535, got "${port}".`,
    );
  }
  return { host, port };
}

function loadAdminConfig(
  env: Record<string, string | undefined>,
  http: HttpConfig,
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

  return {
    ownerId,
    webAppUrl,
    host: http.host,
    port: http.port,
  };
}

export function loadConfig(
  env: Record<string, string | undefined> = Bun.env,
): Config {
  const telegramBotToken = readRequiredEnv(env, "TELEGRAM_BOT_TOKEN");
  const openRouterApiKey = readRequiredEnv(env, "OPENROUTER_API_KEY");
  const openRouterModel = env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL;
  const openRouterProvider = env.OPENROUTER_PROVIDER?.trim() || undefined;
  const openRouterCompactionModel =
    env.OPENROUTER_COMPACTION_MODEL?.trim() || openRouterModel;
  const openRouterCompactionProvider =
    env.OPENROUTER_COMPACTION_PROVIDER?.trim() || undefined;
  const databasePath = env.DATABASE_PATH?.trim() || DEFAULT_DATABASE_PATH;
  const maxContextChars = readOptionalPositiveIntEnv(
    env,
    "MAX_CONTEXT_CHARS",
    DEFAULT_MAX_CONTEXT_CHARS,
  );
  const toolsEnabled = readOptionalBooleanEnv(
    env,
    "TOOLS_ENABLED",
    DEFAULT_RUNTIME_SETTINGS.toolsEnabled,
  );
  const logFormat = resolveLogFormat(env);
  const http = loadHttpConfig(env);
  const admin = loadAdminConfig(env, http);
  const rawProactiveTriggerUrl = env.PROACTIVE_TRIGGER_URL?.trim();
  const proactiveTriggerUrl = rawProactiveTriggerUrl
    ? parseHttpServiceUrl(rawProactiveTriggerUrl, "PROACTIVE_TRIGGER_URL")
    : undefined;
  const rawProactiveTriggerTimeoutMs = env.PROACTIVE_TRIGGER_TIMEOUT_MS?.trim();
  const proactiveTriggerTimeoutMs = rawProactiveTriggerTimeoutMs
    ? parsePositiveSafeInt(
        rawProactiveTriggerTimeoutMs,
        "PROACTIVE_TRIGGER_TIMEOUT_MS",
      )
    : undefined;
  const rawKarmaSidecarUrl = env.KARMA_SIDECAR_URL?.trim();
  const karmaSidecarUrl = rawKarmaSidecarUrl
    ? parseHttpServiceUrl(rawKarmaSidecarUrl, "KARMA_SIDECAR_URL")
    : undefined;
  const rawKarmaSidecarTimeoutMs = env.KARMA_SIDECAR_TIMEOUT_MS?.trim();
  const karmaSidecarTimeoutMs = rawKarmaSidecarTimeoutMs
    ? parsePositiveSafeInt(rawKarmaSidecarTimeoutMs, "KARMA_SIDECAR_TIMEOUT_MS")
    : undefined;
  const karmaEvaluatorMode = parseKarmaEvaluatorMode(
    env.KARMA_EVALUATOR_MODE,
    Boolean(karmaSidecarUrl),
  );
  const karmaGateThreshold = parseKarmaGateThreshold(env.KARMA_GATE_THRESHOLD);
  const rawAsrSidecarUrl = env.ASR_SIDECAR_URL?.trim();
  const asrSidecarUrl = rawAsrSidecarUrl
    ? parseHttpServiceUrl(rawAsrSidecarUrl, "ASR_SIDECAR_URL")
    : undefined;
  const rawAsrSidecarTimeoutMs = env.ASR_SIDECAR_TIMEOUT_MS?.trim();
  const asrSidecarTimeoutMs = rawAsrSidecarTimeoutMs
    ? parsePositiveSafeInt(rawAsrSidecarTimeoutMs, "ASR_SIDECAR_TIMEOUT_MS")
    : undefined;
  const asrMode = parseAsrMode(env.ASR_MODE, Boolean(asrSidecarUrl));

  const config: Config = {
    telegramBotToken,
    openRouterApiKey,
    openRouterModel,
    openRouterCompactionModel,
    databasePath,
    maxContextChars,
    toolsEnabled,
    logFormat,
    http,
    karmaEvaluatorMode,
    karmaGateThreshold,
    asrMode,
  };

  if (openRouterProvider !== undefined) {
    config.openRouterProvider = openRouterProvider;
  }
  if (openRouterCompactionProvider !== undefined) {
    config.openRouterCompactionProvider = openRouterCompactionProvider;
  }
  if (admin !== undefined) {
    config.admin = admin;
  }
  if (proactiveTriggerUrl !== undefined) {
    config.proactiveTriggerUrl = proactiveTriggerUrl;
  }
  if (proactiveTriggerTimeoutMs !== undefined) {
    config.proactiveTriggerTimeoutMs = proactiveTriggerTimeoutMs;
  }
  if (karmaSidecarUrl !== undefined) {
    config.karmaSidecarUrl = karmaSidecarUrl;
  }
  if (karmaSidecarTimeoutMs !== undefined) {
    config.karmaSidecarTimeoutMs = karmaSidecarTimeoutMs;
  }
  if (asrSidecarUrl !== undefined) {
    config.asrSidecarUrl = asrSidecarUrl;
  }
  if (asrSidecarTimeoutMs !== undefined) {
    config.asrSidecarTimeoutMs = asrSidecarTimeoutMs;
  }

  return config;
}
