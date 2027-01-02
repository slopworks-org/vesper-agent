import { statSync } from "node:fs";
import type { Server } from "bun";
import pkg from "../../package.json";
import { isChatAllowed } from "../access-control.ts";
import { type Agent, getCoreSystemInstructions } from "../agent.ts";
import { type ThreadLockRunner, toKarmaPolicy } from "../bot.ts";
import { compactThreadIfNeeded } from "../compaction.ts";
import { KarmaStore } from "../karma-store.ts";
import { type Logger, serializeError } from "../log.ts";
import {
  type CreateMcpServerInput,
  McpServerStore,
  type McpToolAccessMode,
  McpValidationError,
  maskSecret,
  type StoredMcpServer,
  type UpdateMcpServerInput,
} from "../mcp-store.ts";
import type { ProactiveTriggerStore } from "../proactive-store.ts";
import type {
  ProactiveHealthStatus,
  ProactiveTriggerClient,
} from "../proactive-trigger.ts";
import { ReminderStore, type StoredReminder } from "../reminder-store.ts";
import type { ChatThreadStore } from "../thread-store.ts";
import { discoverMcpTools, isMcpToolAllowed } from "../tools/mcp-client.ts";
import { parseTmaAuthorizationHeader, verifyTelegramInitData } from "./auth.ts";
import {
  createOpenRouterEndpointsCatalog,
  type OpenRouterModelEndpointsLoader,
  parseOpenRouterModelSlug,
} from "./openrouter-endpoints.ts";
import {
  createOpenRouterDecisionModelCatalog,
  createOpenRouterModelCatalog,
  createOpenRouterTranscriptionModelCatalog,
  type OpenRouterModelCatalogResult,
  type OpenRouterModelsLoader,
} from "./openrouter-models.ts";
import {
  type RuntimeSettings,
  type RuntimeSettingsStore,
  SettingsValidationError,
} from "./settings-store.ts";
import type {
  AdminBotInfo,
  AdminClearProactiveTriggersResponse,
  AdminClearThreadResponse,
  AdminCompactThreadResponse,
  AdminErrorResponse,
  AdminKarmaListResponse,
  AdminKarmaUserDetailResponse,
  AdminMcpServer,
  AdminMcpServerResponse,
  AdminMcpServersResponse,
  AdminModelEndpointsResponse,
  AdminModelsResponse,
  AdminProactiveSummary,
  AdminProactiveTriggersResponse,
  AdminReapplyGroupSettingsResponse,
  AdminReminder,
  AdminRemindersResponse,
  AdminSettingsResponse,
  AdminStateResponse,
  AdminStatus,
  AdminThreadDetail,
  AdminThreadDetailResponse,
  AdminThreadsResponse,
  AdminThreadSummary,
  AdminToolsSummary,
} from "./types.ts";
import adminHtml from "./web/index.html" with { type: "text" };
import adminCss from "./web/styles.css" with { type: "text" };
import { loadAdminClientJs } from "./web-bundle.ts";

const MAX_JSON_BODY_BYTES = 64 * 1024;

const WEB_CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors https://web.telegram.org https://*.telegram.org",
].join("; ");

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export interface OpenRouterModelCatalog {
  getCatalog: (options?: {
    forceRefresh?: boolean;
  }) => Promise<OpenRouterModelCatalogResult>;
}

export interface AdminServerOptions {
  host: string;
  port: number;
  botToken: string;
  ownerId: number;
  webAppUrl: string;
  databasePath: string;
  store: ChatThreadStore;
  settingsStore: RuntimeSettingsStore;
  karmaStore?: KarmaStore | undefined;
  mcpStore?: McpServerStore | undefined;
  reminderStore?: ReminderStore | undefined;
  proactiveStore?: ProactiveTriggerStore | undefined;
  proactiveTriggerClient?: ProactiveTriggerClient | undefined;
  testMcpServer?:
    ((serverId: string) => Promise<StoredMcpServer | null>) | undefined;
  decisionModelCatalog?: OpenRouterModelCatalog | undefined;
  transcriptionModelCatalog?: OpenRouterModelCatalog | undefined;
  agent: Agent;
  withThreadLock: ThreadLockRunner;
  getBotInfo: () => AdminBotInfo;
  reapplyGroupSettings?:
    (() => Promise<{ updated: boolean; bot: AdminBotInfo }>) | undefined;
  syncGuestModeSetting?:
    | ((enabled: boolean) => Promise<{ updated: boolean; bot: AdminBotInfo }>)
    | undefined;
  startedAt?: number | undefined;
  nowSec?: (() => number) | undefined;
  nowMs?: (() => number) | undefined;
  openRouterApiKey?: string | undefined;
  loadOpenRouterModels?: OpenRouterModelsLoader | undefined;
  openRouterModelsCacheTtlMs?: number | undefined;
  loadOpenRouterModelEndpoints?: OpenRouterModelEndpointsLoader | undefined;
  openRouterEndpointsCacheTtlMs?: number | undefined;
  checkHealth?: (() => boolean) | undefined;
  logger?: Logger | undefined;
  demoShimScript?: (() => string) | undefined;
}

export interface AdminServerHandle {
  server: Server<undefined>;
  url: string;
  stop: () => Promise<void>;
}

interface CompiledWebAssets {
  html: string;
  css: string;
  js: string;
}

let cachedAssetsPromise: Promise<CompiledWebAssets> | undefined;

function getWebAssets(): Promise<CompiledWebAssets> {
  if (!cachedAssetsPromise) {
    cachedAssetsPromise = loadAdminClientJs()
      .then((js) => ({ html: adminHtml, css: adminCss, js }))
      .catch((error: unknown) => {
        cachedAssetsPromise = undefined;
        throw error;
      });
  }
  return cachedAssetsPromise;
}

function getDatabaseSizeBytes(databasePath: string): number | null {
  if (databasePath === ":memory:" || databasePath.startsWith("file::memory:")) {
    return null;
  }
  let total = 0;
  let found = false;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += statSync(`${databasePath}${suffix}`).size;
      found = true;
    } catch {
      // Optional WAL/SHM sidecar may not exist yet.
    }
  }
  return found ? total : null;
}

function assetResponse(
  body: string,
  contentType: string,
  cacheControl = "no-cache",
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      ...BASE_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...BASE_SECURITY_HEADERS,
    },
  });
}

function errorResponse(
  status: number,
  error: string,
  extra?: Pick<AdminErrorResponse, "code" | "fieldErrors">,
): Response {
  const payload: AdminErrorResponse = { error };
  if (extra?.code !== undefined) payload.code = extra.code;
  if (extra?.fieldErrors !== undefined) payload.fieldErrors = extra.fieldErrors;
  return jsonResponse(payload, status);
}

function isTruthyParam(params: URLSearchParams, key: string): boolean {
  const val = params.get(key)?.trim().toLowerCase();
  return val === "1" || val === "true";
}

class HttpBodyError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJsonBody(
  request: Request,
  options: { allowEmpty?: boolean } = {},
): Promise<unknown> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) {
      throw new HttpBodyError(413, "Request body exceeds 64 KiB limit.");
    }
  }

  const rawBuffer = await request.arrayBuffer();
  if (rawBuffer.byteLength > MAX_JSON_BODY_BYTES) {
    throw new HttpBodyError(413, "Request body exceeds 64 KiB limit.");
  }

  if (rawBuffer.byteLength === 0) {
    if (options.allowEmpty) return {};
    throw new HttpBodyError(400, "Request body must not be empty.");
  }

  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    throw new HttpBodyError(415, "Content-Type must be application/json.");
  }

  try {
    return JSON.parse(new TextDecoder().decode(rawBuffer));
  } catch {
    throw new HttpBodyError(400, "Malformed JSON request body.");
  }
}

async function readJsonObject(
  request: Request,
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown>> {
  const body = await readJsonBody(request, options);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpBodyError(400, "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

function decodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const REGULAR_THREAD_KEY_PATTERN = /^-?\d+(?::\d+)?$/;
const GUEST_THREAD_KEY_PATTERN = /^guest:(?:dm:\d+:\d+|group:-?\d+(?::\d+)?)$/;

function decodeThreadKeyParam(raw: string): string | null {
  const decoded = decodeParam(raw);
  return decoded &&
    (REGULAR_THREAD_KEY_PATTERN.test(decoded) ||
      GUEST_THREAD_KEY_PATTERN.test(decoded))
    ? decoded
    : null;
}

function parsePositiveUserIdParam(raw: string): number | null {
  const decoded = decodeParam(raw);
  if (!decoded || !/^\d+$/.test(decoded)) return null;
  const parsed = Number(decoded);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function decodeMcpServerIdParam(raw: string): string | null {
  const decoded = decodeParam(raw)?.trim();
  return decoded && decoded.length > 0 ? decoded : null;
}

function toAdminMcpServer(server: StoredMcpServer): AdminMcpServer {
  const activeToolCount = server.cachedTools.filter((tool) =>
    isMcpToolAllowed(tool.name, server.toolAccessMode, server.toolList),
  ).length;
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    authHeaderName: server.authHeaderName,
    hasAuthHeader: Boolean(server.authHeaderValue),
    authHeaderMasked: maskSecret(server.authHeaderValue),
    enabled: server.enabled,
    timeoutMs: server.timeoutMs,
    toolAccessMode: server.toolAccessMode,
    toolList: [...server.toolList],
    discoveredTools: server.cachedTools.map((tool) =>
      tool.description !== undefined
        ? { name: tool.name, description: tool.description }
        : { name: tool.name },
    ),
    activeToolCount,
    lastStatus: server.lastStatus,
    lastError: server.lastError,
    lastCheckedAt: server.lastCheckedAt,
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
  };
}

function toAdminReminder(reminder: StoredReminder): AdminReminder {
  return {
    id: reminder.id,
    threadKey: reminder.threadKey,
    chatId: reminder.chatId,
    topicId: reminder.topicId,
    createdByName: reminder.createdByName,
    message: reminder.message,
    dueAt: reminder.dueAt,
    createdAt: reminder.createdAt,
  };
}

const MCP_ERROR_FIELD_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/authHeaderName/i, "authHeaderName"],
  [/authHeaderValue/i, "authHeaderValue"],
  [/timeoutMs/i, "timeoutMs"],
  [/toolAccessMode/i, "toolAccessMode"],
  [/toolList/i, "toolList"],
  [/\burl\b/i, "url"],
  [/\bname\b/i, "name"],
];

function mapMcpValidationFieldErrors(
  error: McpValidationError,
): Record<string, string> {
  const field =
    MCP_ERROR_FIELD_PATTERNS.find(([re]) => re.test(error.message))?.[1] ??
    "_root";
  return { [field]: error.message };
}

function parseMcpServerBody(
  body: unknown,
  mode: "create",
): { value?: CreateMcpServerInput; fieldErrors?: Record<string, string> };
function parseMcpServerBody(
  body: unknown,
  mode: "update",
): { value?: UpdateMcpServerInput; fieldErrors?: Record<string, string> };
function parseMcpServerBody(
  body: unknown,
  mode: "create" | "update",
): {
  value?: CreateMcpServerInput | UpdateMcpServerInput;
  fieldErrors?: Record<string, string>;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { fieldErrors: { _root: "Request body must be a JSON object." } };
  }
  const record = body as Record<string, unknown>;
  const fieldErrors: Record<string, string> = {};
  const result: Record<string, unknown> = {};

  const checks: ReadonlyArray<{
    key: string;
    requiredOnCreate?: boolean;
    valid: (v: unknown) => boolean;
    error: string;
  }> = [
    {
      key: "name",
      requiredOnCreate: true,
      valid: (v) => typeof v === "string",
      error: "Server name must be a string.",
    },
    {
      key: "url",
      requiredOnCreate: true,
      valid: (v) => typeof v === "string",
      error: "MCP server URL must be a string.",
    },
    {
      key: "authHeaderName",
      valid: (v) => v === null || v === undefined || typeof v === "string",
      error: "authHeaderName must be a string or null.",
    },
    {
      key: "authHeaderValue",
      valid: (v) => v === null || v === undefined || typeof v === "string",
      error: "authHeaderValue must be a string or null.",
    },
    {
      key: "enabled",
      valid: (v) => typeof v === "boolean",
      error: "enabled must be true or false.",
    },
    {
      key: "timeoutMs",
      valid: (v) => typeof v === "number" && Number.isFinite(v),
      error: "timeoutMs must be a whole number.",
    },
    {
      key: "toolAccessMode",
      valid: (v) => typeof v === "string",
      error: 'toolAccessMode must be "all", "allowlist", or "blocklist".',
    },
    {
      key: "toolList",
      valid: (v) =>
        Array.isArray(v) && v.every((item) => typeof item === "string"),
      error: "toolList must be an array of tool names.",
    },
  ];

  for (const check of checks) {
    if (
      (mode === "create" && check.requiredOnCreate) ||
      Object.hasOwn(record, check.key)
    ) {
      const val = record[check.key];
      if (!check.valid(val)) {
        fieldErrors[check.key] = check.error;
      } else {
        result[check.key] = val;
      }
    }
  }

  return Object.keys(fieldErrors).length > 0
    ? { fieldErrors }
    : {
        value: result as UpdateMcpServerInput & {
          toolAccessMode?: McpToolAccessMode;
        },
      };
}

export async function createAdminServer(
  options: AdminServerOptions,
): Promise<AdminServerHandle> {
  // Eagerly compile and validate the Mini App bundle on server creation.
  await getWebAssets();

  const startedAt = options.startedAt ?? Date.now();
  const karmaStore =
    options.karmaStore ??
    new KarmaStore(options.store.getDatabase(), options.nowMs);
  const decisionModelCatalog =
    options.decisionModelCatalog ??
    createOpenRouterDecisionModelCatalog({
      nowMs: options.nowMs,
      logger: options.logger,
    });
  const transcriptionModelCatalog =
    options.transcriptionModelCatalog ??
    createOpenRouterTranscriptionModelCatalog({
      nowMs: options.nowMs,
      logger: options.logger,
    });
  const modelCatalog = createOpenRouterModelCatalog({
    loader: options.loadOpenRouterModels,
    ttlMs: options.openRouterModelsCacheTtlMs,
    nowMs: options.nowMs,
    logger: options.logger,
  });
  const endpointsCatalog = createOpenRouterEndpointsCatalog({
    apiKey: options.openRouterApiKey,
    loader: options.loadOpenRouterModelEndpoints,
    ttlMs: options.openRouterEndpointsCacheTtlMs,
    nowMs: options.nowMs,
    logger: options.logger,
  });

  const buildStatus = (): AdminStatus => ({
    appVersion: pkg.version,
    bunVersion: Bun.version,
    startedAt,
    uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
    ownerId: options.ownerId,
    webAppUrl: options.webAppUrl,
    databasePath: options.databasePath,
    dbSizeBytes: getDatabaseSizeBytes(options.databasePath),
    bot: options.getBotInfo(),
    stats: options.store.getStats(),
  });

  const buildThreadSummaries = (): AdminThreadSummary[] => {
    const settings = options.settingsStore.get();
    return options.store.listThreads().map((thread) => ({
      ...thread,
      isAllowed: thread.isGuest
        ? settings.guestModeEnabled
        : isChatAllowed(settings.allowedChatIds, thread.chatId),
    }));
  };

  const buildThreadDetail = (threadKey: string): AdminThreadDetail | null => {
    const detail = options.store.getThreadDetail(threadKey);
    if (!detail) return null;
    const settings = options.settingsStore.get();
    return {
      ...detail,
      isAllowed: detail.isGuest
        ? settings.guestModeEnabled
        : isChatAllowed(settings.allowedChatIds, detail.chatId),
    };
  };

  const syncGuestModeIfChanged = async (
    prevEnabled: boolean,
    nextEnabled: boolean,
  ): Promise<AdminBotInfo | undefined> => {
    if (prevEnabled === nextEnabled || !options.syncGuestModeSetting) {
      return undefined;
    }
    try {
      const result = await options.syncGuestModeSetting(nextEnabled);
      return result.bot;
    } catch (error) {
      options.logger?.warn("guest_settings_sync_failed", serializeError(error));
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ...options.getBotInfo(),
        guestSettingsWarning: `Failed to ${nextEnabled ? "enable" : "disable"} Guest Mode in Telegram: ${detail}`,
      };
    }
  };

  const buildToolsSummary = (settings: RuntimeSettings): AdminToolsSummary => {
    const activeBuiltinCount =
      (settings.toolWebSearchEnabled ? 1 : 0) +
      (settings.toolUrlFetchEnabled ? 1 : 0) +
      (settings.toolRemindersEnabled ? 1 : 0);
    const servers = options.mcpStore?.list() ?? [];
    let activeMcpServerCount = 0;
    let activeMcpToolCount = 0;
    let mcpErrorCount = 0;
    for (const server of servers) {
      if (!server.enabled) continue;
      activeMcpServerCount += 1;
      if (server.lastStatus === "error") mcpErrorCount += 1;
      for (const tool of server.cachedTools) {
        if (
          isMcpToolAllowed(tool.name, server.toolAccessMode, server.toolList)
        ) {
          activeMcpToolCount += 1;
        }
      }
    }
    return {
      enabled: settings.toolsEnabled,
      activeBuiltinCount,
      mcpServerCount: servers.length,
      activeMcpServerCount,
      activeMcpToolCount,
      mcpErrorCount,
      pendingReminderCount: options.reminderStore?.countPendingAll() ?? 0,
    };
  };

  const buildProactiveSummary = (): AdminProactiveSummary => ({
    configured: options.proactiveTriggerClient !== undefined,
    ...(options.proactiveStore?.getSummary() ?? {
      totalEvaluated: 0,
      triggeredCount: 0,
      actedCount: 0,
      errorCount: 0,
      lastEvaluatedAt: null,
      byAction: { react: 0, reply_world: 0, reply_memory: 0, reply_social: 0 },
    }),
  });

  const validatePinnedProvider = async (
    modelId: string | null,
    provider: string | null,
    field: "modelProvider" | "compactionProvider",
    errorMessage: string,
    fieldErrors: Record<string, string>,
  ): Promise<void> => {
    if (!modelId || !provider || !parseOpenRouterModelSlug(modelId)) return;
    const endpoints = await endpointsCatalog.getEndpoints(modelId);
    if (
      endpoints.available &&
      endpoints.endpoints.length > 0 &&
      !endpoints.validSlugs.has(provider)
    ) {
      fieldErrors[field] = errorMessage;
    }
  };

  const dispatchApiRequest = async (
    request: Request,
    pathname: string,
    searchParams: URLSearchParams,
  ): Promise<Response> => {
    const rawInitData = parseTmaAuthorizationHeader(
      request.headers.get("authorization"),
    );
    if (!rawInitData) {
      return errorResponse(
        401,
        "Missing Telegram Mini App authorization header.",
        { code: "missing_init_data" },
      );
    }

    const verification = verifyTelegramInitData(
      rawInitData,
      options.botToken,
      options.ownerId,
      options.nowSec ? { nowSec: options.nowSec() } : undefined,
    );
    if (!verification.ok) {
      return errorResponse(verification.status, verification.message, {
        code: verification.code,
      });
    }

    const method = request.method.toUpperCase();

    if (method === "GET" && pathname === "/api/state") {
      const snapshot = options.settingsStore.getSnapshot();
      const botInfo = options.getBotInfo();
      const payload: AdminStateResponse = {
        status: buildStatus(),
        settings: snapshot.settings,
        defaults: snapshot.defaults,
        overriddenKeys: snapshot.overriddenKeys,
        coreInstructions: getCoreSystemInstructions(
          botInfo.username ?? undefined,
        ),
        threads: buildThreadSummaries(),
        knownUsers: options.store.listKnownUsers(),
        karmaSummary: karmaStore.getSummary(
          toKarmaPolicy(snapshot.settings),
          options.nowMs?.(),
        ),
        toolsSummary: buildToolsSummary(snapshot.settings),
        proactiveSummary: buildProactiveSummary(),
      };
      return jsonResponse(payload);
    }

    if (method === "GET" && pathname === "/api/models") {
      const catalog = await modelCatalog.getCatalog();
      const payload: AdminModelsResponse = {
        models: catalog.models,
        available: catalog.available,
        cachedAt: catalog.cachedAt,
      };
      return jsonResponse(payload);
    }

    if (method === "GET" && pathname === "/api/models/transcription") {
      const catalog = await transcriptionModelCatalog.getCatalog({
        forceRefresh: isTruthyParam(searchParams, "refresh"),
      });
      const payload: AdminModelsResponse = {
        models: catalog.models,
        available: catalog.available,
        cachedAt: catalog.cachedAt,
      };
      return jsonResponse(payload);
    }

    if (method === "GET" && pathname === "/api/models/endpoints") {
      const rawModel = searchParams.get("model")?.trim() ?? "";
      if (!parseOpenRouterModelSlug(rawModel)) {
        return errorResponse(400, "Invalid OpenRouter model ID.");
      }
      const result = await endpointsCatalog.getEndpoints(rawModel, {
        force: isTruthyParam(searchParams, "refresh"),
      });
      const payload: AdminModelEndpointsResponse = {
        model: result.model,
        endpoints: result.endpoints,
        available: result.available,
        cachedAt: result.cachedAt,
      };
      return jsonResponse(payload);
    }

    if (method === "PATCH" && pathname === "/api/settings") {
      const body = await readJsonBody(request);
      const { next, fieldErrors } = options.settingsStore.validatePatch(body);
      const patchRecord = body as Record<string, unknown>;
      const validatePrimaryModel =
        Object.hasOwn(patchRecord, "model") && !fieldErrors.model;
      const validateCompactionModel =
        Object.hasOwn(patchRecord, "compactionModel") &&
        !fieldErrors.compactionModel &&
        next.compactionModel !== null;

      if (validatePrimaryModel || validateCompactionModel) {
        const catalog = await modelCatalog.getCatalog();
        if (catalog.available) {
          if (validatePrimaryModel && !catalog.idSet.has(next.model)) {
            fieldErrors.model = "Unknown OpenRouter model ID.";
          }
          if (
            validateCompactionModel &&
            next.compactionModel !== null &&
            !catalog.idSet.has(next.compactionModel)
          ) {
            fieldErrors.compactionModel = "Unknown OpenRouter model ID.";
          }
        }
      }

      if (Object.hasOwn(patchRecord, "karmaModel") && !fieldErrors.karmaModel) {
        const decisionCatalog = await decisionModelCatalog.getCatalog();
        if (
          decisionCatalog.available &&
          decisionCatalog.idSet.size > 0 &&
          !decisionCatalog.idSet.has(next.karmaModel)
        ) {
          fieldErrors.karmaModel = "Unknown OpenRouter model ID.";
        }
      }

      if (
        Object.hasOwn(patchRecord, "transcriptionModel") &&
        !fieldErrors.transcriptionModel
      ) {
        const [generalCatalog, transcriptionCatalog] = await Promise.all([
          modelCatalog.getCatalog(),
          transcriptionModelCatalog.getCatalog(),
        ]);
        const inGeneral =
          generalCatalog.available &&
          generalCatalog.idSet.has(next.transcriptionModel);
        const inTranscription =
          transcriptionCatalog.available &&
          transcriptionCatalog.idSet.has(next.transcriptionModel);
        if (
          !inGeneral &&
          !inTranscription &&
          generalCatalog.available &&
          transcriptionCatalog.available &&
          (generalCatalog.idSet.size > 0 || transcriptionCatalog.idSet.size > 0)
        ) {
          fieldErrors.transcriptionModel = "Unknown OpenRouter model ID.";
        }
      }

      if (
        (Object.hasOwn(patchRecord, "modelProvider") ||
          Object.hasOwn(patchRecord, "model")) &&
        !fieldErrors.model &&
        !fieldErrors.modelProvider
      ) {
        await validatePinnedProvider(
          next.model,
          next.modelProvider,
          "modelProvider",
          "Provider is not available for this model.",
          fieldErrors,
        );
      }

      if (
        (Object.hasOwn(patchRecord, "compactionProvider") ||
          Object.hasOwn(patchRecord, "compactionModel")) &&
        !fieldErrors.compactionModel &&
        !fieldErrors.compactionProvider
      ) {
        await validatePinnedProvider(
          next.compactionModel,
          next.compactionProvider,
          "compactionProvider",
          "Provider is not available for this compaction model.",
          fieldErrors,
        );
      }

      if (Object.keys(fieldErrors).length > 0) {
        throw new SettingsValidationError(
          "Invalid settings values.",
          fieldErrors,
        );
      }

      const prevGuestModeEnabled = options.settingsStore.get().guestModeEnabled;
      const snapshot = options.settingsStore.update(body);
      const syncedBot = await syncGuestModeIfChanged(
        prevGuestModeEnabled,
        snapshot.settings.guestModeEnabled,
      );
      const payload: AdminSettingsResponse = {
        settings: snapshot.settings,
        defaults: snapshot.defaults,
        overriddenKeys: snapshot.overriddenKeys,
        ...(syncedBot ? { bot: syncedBot } : {}),
      };
      return jsonResponse(payload);
    }

    if (method === "POST" && pathname === "/api/settings/reset") {
      const body = await readJsonBody(request, { allowEmpty: true });
      let keys: readonly string[] | undefined;
      if (
        typeof body === "object" &&
        body !== null &&
        "keys" in body &&
        (body as { keys?: unknown }).keys !== undefined
      ) {
        const rawKeys = (body as { keys: unknown }).keys;
        if (
          !Array.isArray(rawKeys) ||
          !rawKeys.every((item) => typeof item === "string")
        ) {
          return errorResponse(400, "keys must be an array of setting names.");
        }
        keys = rawKeys;
      }

      const prevGuestModeEnabled = options.settingsStore.get().guestModeEnabled;
      const snapshot = options.settingsStore.reset(keys);
      const syncedBot = await syncGuestModeIfChanged(
        prevGuestModeEnabled,
        snapshot.settings.guestModeEnabled,
      );
      const payload: AdminSettingsResponse = {
        settings: snapshot.settings,
        defaults: snapshot.defaults,
        overriddenKeys: snapshot.overriddenKeys,
        ...(syncedBot ? { bot: syncedBot } : {}),
      };
      return jsonResponse(payload);
    }

    if (method === "GET" && pathname === "/api/threads") {
      const payload: AdminThreadsResponse = {
        threads: buildThreadSummaries(),
      };
      return jsonResponse(payload);
    }

    if (method === "POST" && pathname === "/api/bot/reapply-group-settings") {
      if (!options.reapplyGroupSettings) {
        return errorResponse(
          501,
          "Re-applying group settings is unavailable in this runtime.",
        );
      }
      const result: AdminReapplyGroupSettingsResponse =
        await options.reapplyGroupSettings();
      return jsonResponse(result);
    }

    if (method === "GET" && pathname === "/api/karma") {
      const policy = toKarmaPolicy(options.settingsStore.get());
      const nowMs = options.nowMs?.();
      const payload: AdminKarmaListResponse = {
        summary: karmaStore.getSummary(policy, nowMs),
        users: karmaStore.listUsers(policy, { nowMs }),
        evaluationSummary: karmaStore.getEvaluationLogSummary(),
      };
      return jsonResponse(payload);
    }

    if (method === "GET" && pathname === "/api/karma/models") {
      const catalog = await decisionModelCatalog.getCatalog({
        forceRefresh: isTruthyParam(searchParams, "refresh"),
      });
      const payload: AdminModelsResponse = {
        models: catalog.models,
        available: catalog.available,
        cachedAt: catalog.cachedAt,
      };
      return jsonResponse(payload);
    }

    const karmaUserMatch =
      /^\/api\/karma\/users\/([^/]+?)(?:\/(adjust|reset))?$/.exec(pathname);
    if (karmaUserMatch) {
      const userId = parsePositiveUserIdParam(karmaUserMatch[1]!);
      if (userId === null) return errorResponse(400, "Invalid user ID.");
      const action = karmaUserMatch[2];
      const policy = toKarmaPolicy(options.settingsStore.get());
      const nowMs = options.nowMs?.();
      const fallbackSenderName =
        options.store
          .listKnownUsers(500)
          .find((known) => known.userId === userId)?.senderName ?? null;

      if (!action && method === "GET") {
        const detail = karmaStore.getUserDetail(userId, policy, {
          nowMs,
          fallbackSenderName,
        });
        const payload: AdminKarmaUserDetailResponse = {
          ...detail,
          summary: karmaStore.getSummary(policy, nowMs),
        };
        return jsonResponse(payload);
      }

      if (action === "adjust" && method === "POST") {
        const { delta, score, unblock, note } = await readJsonObject(request);
        if (
          delta !== undefined &&
          (typeof delta !== "number" ||
            !Number.isFinite(delta) ||
            delta < -100 ||
            delta > 100)
        ) {
          return errorResponse(
            400,
            "delta must be a finite number between -100 and 100.",
          );
        }
        if (
          score !== undefined &&
          (typeof score !== "number" ||
            !Number.isFinite(score) ||
            score < 0 ||
            score > 100)
        ) {
          return errorResponse(
            400,
            "score must be a finite number between 0 and 100.",
          );
        }
        if (unblock !== undefined && typeof unblock !== "boolean") {
          return errorResponse(400, "unblock must be a boolean.");
        }
        if (
          note !== undefined &&
          (typeof note !== "string" || note.length > 200)
        ) {
          return errorResponse(
            400,
            "note must be a string of at most 200 characters.",
          );
        }
        if (delta !== undefined && score !== undefined) {
          return errorResponse(400, "Specify either delta or score, not both.");
        }
        if (delta === undefined && score === undefined && unblock !== true) {
          return errorResponse(
            400,
            "At least one of delta, score, or unblock: true is required.",
          );
        }

        const result = karmaStore.adjustUser(
          {
            userId,
            delta: delta as number | undefined,
            score: score as number | undefined,
            unblock: unblock as boolean | undefined,
            senderName: fallbackSenderName ?? undefined,
            note: note as string | undefined,
          },
          policy,
          nowMs,
        );
        const payload: AdminKarmaUserDetailResponse = {
          ...result,
          summary: karmaStore.getSummary(policy, nowMs),
        };
        return jsonResponse(payload);
      }

      if (action === "reset" && method === "POST") {
        const { note } = await readJsonObject(request, { allowEmpty: true });
        if (
          note !== undefined &&
          (typeof note !== "string" || note.length > 200)
        ) {
          return errorResponse(
            400,
            "note must be a string of at most 200 characters.",
          );
        }

        const result = karmaStore.resetUser(
          {
            userId,
            senderName: fallbackSenderName ?? undefined,
            note: note as string | undefined,
          },
          policy,
          nowMs,
        );
        const payload: AdminKarmaUserDetailResponse = {
          ...result,
          summary: karmaStore.getSummary(policy, nowMs),
        };
        return jsonResponse(payload);
      }
    }

    const threadMatch = /^\/api\/threads\/([^/]+?)(?:\/(compact|clear))?$/.exec(
      pathname,
    );
    if (threadMatch) {
      const threadKey = decodeThreadKeyParam(threadMatch[1]!);
      if (!threadKey) return errorResponse(400, "Invalid thread key.");
      const action = threadMatch[2];

      if (!action && method === "GET") {
        const detail = buildThreadDetail(threadKey);
        if (!detail) return errorResponse(404, "Thread not found.");
        const payload: AdminThreadDetailResponse = { thread: detail };
        return jsonResponse(payload);
      }

      if (action === "compact" && method === "POST") {
        if (!options.store.getThreadDetail(threadKey)) {
          return errorResponse(404, "Thread not found.");
        }
        let compactResult: AdminCompactThreadResponse["result"] | undefined;
        await options.withThreadLock(threadKey, async () => {
          compactResult = await compactThreadIfNeeded(
            options.store,
            options.agent,
            threadKey,
          );
        });
        const payload: AdminCompactThreadResponse = {
          result: compactResult ?? {
            compacted: false,
            reason: "within-budget",
          },
          thread: buildThreadDetail(threadKey),
        };
        return jsonResponse(payload);
      }

      if (action === "clear" && method === "POST") {
        let clearResult = { cleared: false, epoch: 1 };
        await options.withThreadLock(threadKey, async () => {
          clearResult = options.store.clearThread(threadKey);
        });
        if (!clearResult.cleared) {
          return errorResponse(404, "Thread not found.");
        }
        const payload: AdminClearThreadResponse = {
          cleared: clearResult.cleared,
          epoch: clearResult.epoch,
          thread: buildThreadDetail(threadKey),
        };
        return jsonResponse(payload);
      }
    }

    if (pathname === "/api/mcp/servers") {
      if (method === "GET") {
        const payload: AdminMcpServersResponse = {
          servers: (options.mcpStore?.list() ?? []).map(toAdminMcpServer),
        };
        return jsonResponse(payload);
      }

      if (method === "POST") {
        if (!options.mcpStore) {
          return errorResponse(503, "MCP server store is not configured.");
        }
        const body = await readJsonBody(request);
        const parsed = parseMcpServerBody(body, "create");
        if (parsed.fieldErrors || !parsed.value) {
          return errorResponse(400, "Invalid MCP server configuration.", {
            code: "validation_error",
            fieldErrors: parsed.fieldErrors,
          });
        }
        const payload: AdminMcpServerResponse = {
          server: toAdminMcpServer(options.mcpStore.create(parsed.value)),
        };
        return jsonResponse(payload, 201);
      }
    }

    const mcpServerMatch = /^\/api\/mcp\/servers\/([^/]+?)(?:\/(test))?$/.exec(
      pathname,
    );
    if (mcpServerMatch) {
      const serverId = decodeMcpServerIdParam(mcpServerMatch[1]!);
      if (!serverId) return errorResponse(400, "Invalid MCP server ID.");
      const action = mcpServerMatch[2];

      if (!action && method === "PATCH") {
        if (!options.mcpStore) {
          return errorResponse(503, "MCP server store is not configured.");
        }
        const body = await readJsonBody(request);
        const parsed = parseMcpServerBody(body, "update");
        if (parsed.fieldErrors || !parsed.value) {
          return errorResponse(400, "Invalid MCP server configuration.", {
            code: "validation_error",
            fieldErrors: parsed.fieldErrors,
          });
        }
        const updated = options.mcpStore.update(serverId, parsed.value);
        if (!updated) return errorResponse(404, "MCP server not found.");
        const payload: AdminMcpServerResponse = {
          server: toAdminMcpServer(updated),
        };
        return jsonResponse(payload);
      }

      if (!action && method === "DELETE") {
        if (!options.mcpStore) {
          return errorResponse(503, "MCP server store is not configured.");
        }
        if (!options.mcpStore.delete(serverId)) {
          return errorResponse(404, "MCP server not found.");
        }
        return jsonResponse({ deleted: true });
      }

      if (action === "test" && method === "POST") {
        if (!options.mcpStore) {
          return errorResponse(503, "MCP server store is not configured.");
        }
        if (options.testMcpServer) {
          const tested = await options.testMcpServer(serverId);
          if (!tested) return errorResponse(404, "MCP server not found.");
          return jsonResponse({
            server: toAdminMcpServer(tested),
          } satisfies AdminMcpServerResponse);
        }

        const existing = options.mcpStore.getById(serverId);
        if (!existing) return errorResponse(404, "MCP server not found.");

        let updated: StoredMcpServer | null;
        try {
          const tools = await discoverMcpTools(existing);
          updated = options.mcpStore.recordDiscoveryResult(serverId, {
            ok: true,
            tools,
          });
        } catch (error) {
          updated = options.mcpStore.recordDiscoveryResult(serverId, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }

        if (!updated) return errorResponse(404, "MCP server not found.");
        return jsonResponse({
          server: toAdminMcpServer(updated),
        } satisfies AdminMcpServerResponse);
      }
    }

    if (method === "GET" && pathname === "/api/reminders") {
      const payload: AdminRemindersResponse = {
        reminders: (options.reminderStore?.listPendingAll(100) ?? []).map(
          toAdminReminder,
        ),
      };
      return jsonResponse(payload);
    }

    const reminderMatch = /^\/api\/reminders\/([^/]+)$/.exec(pathname);
    if (reminderMatch && method === "DELETE") {
      const reminderId = parsePositiveUserIdParam(reminderMatch[1]!);
      if (reminderId === null) {
        return errorResponse(400, "Invalid reminder ID.");
      }
      if (!options.reminderStore) {
        return errorResponse(503, "Reminder store is not configured.");
      }
      if (
        !options.reminderStore.cancel(reminderId, { allowAnyUser: true })
          .cancelled
      ) {
        return errorResponse(404, "Pending reminder not found.");
      }
      return jsonResponse({ cancelled: true });
    }

    if (pathname === "/api/proactive/triggers") {
      if (method === "GET") {
        const rawLimit = searchParams.get("limit")?.trim();
        const parsedLimit =
          rawLimit !== undefined && rawLimit.length > 0
            ? Number(rawLimit)
            : undefined;
        const triggeredOnly = isTruthyParam(searchParams, "triggeredOnly");
        const threadKey = searchParams.get("threadKey")?.trim() || undefined;
        const configured = options.proactiveTriggerClient !== undefined;
        const health: ProactiveHealthStatus = options.proactiveTriggerClient
          ? await options.proactiveTriggerClient.checkHealth()
          : {
              configured: false,
              available: false,
              variant: null,
              latencyMs: null,
              error: null,
            };
        const payload: AdminProactiveTriggersResponse = {
          configured,
          health,
          summary: buildProactiveSummary(),
          triggers:
            options.proactiveStore?.listRecent({
              limit: parsedLimit,
              triggeredOnly,
              threadKey,
            }) ?? [],
        };
        return jsonResponse(payload);
      }

      if (method === "DELETE") {
        const payload: AdminClearProactiveTriggersResponse = {
          cleared: options.proactiveStore?.clear() ?? 0,
          summary: buildProactiveSummary(),
        };
        return jsonResponse(payload);
      }
    }

    return errorResponse(404, "Endpoint not found.");
  };

  const handleApiRequest = async (
    request: Request,
    pathname: string,
    searchParams: URLSearchParams,
  ): Promise<Response> => {
    try {
      return await dispatchApiRequest(request, pathname, searchParams);
    } catch (error) {
      if (error instanceof HttpBodyError) {
        return errorResponse(error.status, error.message);
      }
      if (error instanceof SettingsValidationError) {
        return errorResponse(400, error.message, {
          code: "validation_error",
          fieldErrors: error.fieldErrors,
        });
      }
      if (error instanceof McpValidationError) {
        return errorResponse(400, error.message, {
          code: "validation_error",
          fieldErrors: mapMcpValidationFieldErrors(error),
        });
      }
      throw error;
    }
  };

  const configuredBasePath = new URL(options.webAppUrl).pathname.replace(
    /\/+$/,
    "",
  );

  const server = Bun.serve({
    hostname: options.host,
    port: options.port,
    async fetch(request) {
      try {
        const url = new URL(request.url);
        let pathname = url.pathname;
        const method = request.method.toUpperCase();

        if (configuredBasePath) {
          if (pathname === configuredBasePath) {
            return Response.redirect(
              `${configuredBasePath}/${url.search}`,
              302,
            );
          }
          if (pathname.startsWith(`${configuredBasePath}/`)) {
            pathname = pathname.slice(configuredBasePath.length);
          }
        }

        if (method === "GET" && pathname === "/health") {
          const ok = options.checkHealth
            ? options.checkHealth()
            : options.store.ping();
          return jsonResponse({ ok }, ok ? 200 : 503);
        }

        if (pathname.startsWith("/api/")) {
          return await handleApiRequest(request, pathname, url.searchParams);
        }

        if (method === "GET") {
          if (pathname === "/" || pathname === "/index.html") {
            const assets = await getWebAssets();
            const html = options.demoShimScript
              ? assets.html.replace(
                  '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
                  '<script src="./assets/demo-shim.js"></script>',
                )
              : assets.html;
            return assetResponse(html, "text/html; charset=utf-8", "no-cache", {
              "Content-Security-Policy": WEB_CSP,
            });
          }
          if (options.demoShimScript && pathname === "/assets/demo-shim.js") {
            return assetResponse(
              options.demoShimScript(),
              "application/javascript; charset=utf-8",
              "no-store",
            );
          }
          if (pathname === "/assets/app.js") {
            const assets = await getWebAssets();
            return assetResponse(
              assets.js,
              "application/javascript; charset=utf-8",
            );
          }
          if (pathname === "/assets/app.css") {
            const assets = await getWebAssets();
            return assetResponse(assets.css, "text/css; charset=utf-8");
          }
        }

        return errorResponse(404, "Not found.");
      } catch (error) {
        if (options.logger) {
          options.logger.error("admin_server_error", serializeError(error));
        } else {
          console.error("Unhandled admin server error:", error);
        }
        return errorResponse(500, "Internal server error.");
      }
    },
  });

  const boundHost =
    server.hostname === "0.0.0.0"
      ? "127.0.0.1"
      : (server.hostname ?? options.host);
  const url = `http://${boundHost}:${server.port}`;

  return {
    server,
    url,
    async stop(): Promise<void> {
      await server.stop(true);
    },
  };
}
