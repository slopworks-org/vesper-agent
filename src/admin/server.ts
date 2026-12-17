import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Server } from "bun";
import pkg from "../../package.json";
import { isChatAllowed } from "../access-control.ts";
import { type Agent, getCoreSystemInstructions } from "../agent.ts";
import type { ThreadLockRunner } from "../bot.ts";
import { compactThreadIfNeeded } from "../compaction.ts";
import { type Logger, serializeError } from "../log.ts";
import type { ChatThreadStore } from "../thread-store.ts";
import { parseTmaAuthorizationHeader, verifyTelegramInitData } from "./auth.ts";
import {
  createOpenRouterEndpointsCatalog,
  type OpenRouterModelEndpointsLoader,
  parseOpenRouterModelSlug,
} from "./openrouter-endpoints.ts";
import {
  createOpenRouterModelCatalog,
  type OpenRouterModelsLoader,
} from "./openrouter-models.ts";
import {
  type RuntimeSettingsStore,
  SettingsValidationError,
} from "./settings-store.ts";
import type {
  AdminBotInfo,
  AdminClearThreadResponse,
  AdminCompactThreadResponse,
  AdminErrorResponse,
  AdminModelEndpointsResponse,
  AdminModelsResponse,
  AdminReapplyGroupSettingsResponse,
  AdminSettingsResponse,
  AdminStateResponse,
  AdminStatus,
  AdminThreadDetail,
  AdminThreadDetailResponse,
  AdminThreadsResponse,
  AdminThreadSummary,
} from "./types.ts";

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

export interface AdminServerOptions {
  host: string;
  port: number;
  botToken: string;
  ownerId: number;
  webAppUrl: string;
  databasePath: string;
  store: ChatThreadStore;
  settingsStore: RuntimeSettingsStore;
  agent: Agent;
  withThreadLock: ThreadLockRunner;
  getBotInfo: () => AdminBotInfo;
  reapplyGroupSettings?:
    | (() => Promise<{
        updated: boolean;
        bot: AdminBotInfo;
      }>)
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

async function loadWebAssets(): Promise<CompiledWebAssets> {
  const htmlPath = fileURLToPath(new URL("./web/index.html", import.meta.url));
  const cssPath = fileURLToPath(new URL("./web/styles.css", import.meta.url));
  const entryPath = fileURLToPath(new URL("./web/main.ts", import.meta.url));

  const [html, css, buildResult] = await Promise.all([
    Bun.file(htmlPath).text(),
    Bun.file(cssPath).text(),
    Bun.build({
      entrypoints: [entryPath],
      target: "browser",
      minify: true,
    }),
  ]);

  if (!buildResult.success || buildResult.outputs.length === 0) {
    const details = buildResult.logs.map((log) => log.message).join("; ");
    throw new Error(`Failed to bundle admin Mini App: ${details || "unknown"}`);
  }

  const js = await buildResult.outputs[0]!.text();
  return { html, css, js };
}

function getWebAssets(): Promise<CompiledWebAssets> {
  if (!cachedAssetsPromise) {
    cachedAssetsPromise = loadWebAssets().catch((error: unknown) => {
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
      const stats = statSync(`${databasePath}${suffix}`);
      total += stats.size;
      found = true;
    } catch {
      // Optional WAL/SHM sidecar may not exist yet.
    }
  }
  return found ? total : null;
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
  if (extra?.code !== undefined) {
    payload.code = extra.code;
  }
  if (extra?.fieldErrors !== undefined) {
    payload.fieldErrors = extra.fieldErrors;
  }
  return jsonResponse(payload, status);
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
    if (options.allowEmpty) {
      return {};
    }
    throw new HttpBodyError(400, "Request body must not be empty.");
  }

  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    throw new HttpBodyError(415, "Content-Type must be application/json.");
  }

  const text = new TextDecoder().decode(rawBuffer);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpBodyError(400, "Malformed JSON request body.");
  }
}

function decodeThreadKeyParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (!/^-?\d+(?::\d+)?$/.test(decoded)) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export async function createAdminServer(
  options: AdminServerOptions,
): Promise<AdminServerHandle> {
  // Eagerly compile and validate the Mini App bundle on server creation.
  await getWebAssets();

  const startedAt = options.startedAt ?? Date.now();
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
    const allowedChatIds = options.settingsStore.get().allowedChatIds;
    return options.store.listThreads().map((thread) => ({
      ...thread,
      isAllowed: isChatAllowed(allowedChatIds, thread.chatId),
    }));
  };

  const buildThreadDetail = (threadKey: string): AdminThreadDetail | null => {
    const detail = options.store.getThreadDetail(threadKey);
    if (!detail) {
      return null;
    }
    const allowedChatIds = options.settingsStore.get().allowedChatIds;
    return {
      ...detail,
      isAllowed: isChatAllowed(allowedChatIds, detail.chatId),
    };
  };

  const handleApiRequest = async (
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

    if (method === "GET" && pathname === "/api/models/endpoints") {
      const rawModel = searchParams.get("model")?.trim() ?? "";
      if (!parseOpenRouterModelSlug(rawModel)) {
        return errorResponse(400, "Invalid OpenRouter model ID.");
      }
      const rawRefresh = searchParams.get("refresh")?.trim().toLowerCase();
      const force = rawRefresh === "1" || rawRefresh === "true";
      const result = await endpointsCatalog.getEndpoints(rawModel, { force });
      const payload: AdminModelEndpointsResponse = {
        model: result.model,
        endpoints: result.endpoints,
        available: result.available,
        cachedAt: result.cachedAt,
      };
      return jsonResponse(payload);
    }

    if (method === "PATCH" && pathname === "/api/settings") {
      try {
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

        const validatePrimaryProvider =
          (Object.hasOwn(patchRecord, "modelProvider") ||
            Object.hasOwn(patchRecord, "model")) &&
          !fieldErrors.model &&
          !fieldErrors.modelProvider &&
          next.modelProvider !== null;
        const validateCompactionProvider =
          (Object.hasOwn(patchRecord, "compactionProvider") ||
            Object.hasOwn(patchRecord, "compactionModel")) &&
          !fieldErrors.compactionModel &&
          !fieldErrors.compactionProvider &&
          next.compactionModel !== null &&
          next.compactionProvider !== null;

        if (
          validatePrimaryProvider &&
          next.modelProvider !== null &&
          parseOpenRouterModelSlug(next.model)
        ) {
          const endpoints = await endpointsCatalog.getEndpoints(next.model);
          if (
            endpoints.available &&
            endpoints.endpoints.length > 0 &&
            !endpoints.validSlugs.has(next.modelProvider)
          ) {
            fieldErrors.modelProvider =
              "Provider is not available for this model.";
          }
        }

        if (
          validateCompactionProvider &&
          next.compactionModel !== null &&
          next.compactionProvider !== null &&
          parseOpenRouterModelSlug(next.compactionModel)
        ) {
          const endpoints = await endpointsCatalog.getEndpoints(
            next.compactionModel,
          );
          if (
            endpoints.available &&
            endpoints.endpoints.length > 0 &&
            !endpoints.validSlugs.has(next.compactionProvider)
          ) {
            fieldErrors.compactionProvider =
              "Provider is not available for this compaction model.";
          }
        }

        if (Object.keys(fieldErrors).length > 0) {
          throw new SettingsValidationError(
            "Invalid settings values.",
            fieldErrors,
          );
        }

        const snapshot = options.settingsStore.update(body);
        const payload: AdminSettingsResponse = {
          settings: snapshot.settings,
          defaults: snapshot.defaults,
          overriddenKeys: snapshot.overriddenKeys,
        };
        return jsonResponse(payload);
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
        throw error;
      }
    }

    if (method === "POST" && pathname === "/api/settings/reset") {
      try {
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
            return errorResponse(
              400,
              "keys must be an array of setting names.",
            );
          }
          keys = rawKeys;
        }

        const snapshot = options.settingsStore.reset(keys);
        const payload: AdminSettingsResponse = {
          settings: snapshot.settings,
          defaults: snapshot.defaults,
          overriddenKeys: snapshot.overriddenKeys,
        };
        return jsonResponse(payload);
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
        throw error;
      }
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

    const threadMatch = /^\/api\/threads\/([^/]+?)(?:\/(compact|clear))?$/.exec(
      pathname,
    );
    if (threadMatch) {
      const threadKey = decodeThreadKeyParam(threadMatch[1]!);
      if (!threadKey) {
        return errorResponse(400, "Invalid thread key.");
      }
      const action = threadMatch[2];

      if (!action && method === "GET") {
        const detail = buildThreadDetail(threadKey);
        if (!detail) {
          return errorResponse(404, "Thread not found.");
        }
        const payload: AdminThreadDetailResponse = { thread: detail };
        return jsonResponse(payload);
      }

      if (action === "compact" && method === "POST") {
        const existing = options.store.getThreadDetail(threadKey);
        if (!existing) {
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
        let clearResult: { cleared: boolean; epoch: number } = {
          cleared: false,
          epoch: 1,
        };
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

    return errorResponse(404, "Endpoint not found.");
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

        if (
          method === "GET" &&
          (pathname === "/" || pathname === "/index.html")
        ) {
          const assets = await getWebAssets();
          const html = options.demoShimScript
            ? assets.html.replace(
                '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
                '<script src="./assets/demo-shim.js"></script>',
              )
            : assets.html;
          return new Response(html, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": WEB_CSP,
              "Cache-Control": "no-cache",
              ...BASE_SECURITY_HEADERS,
            },
          });
        }

        if (
          options.demoShimScript &&
          method === "GET" &&
          pathname === "/assets/demo-shim.js"
        ) {
          return new Response(options.demoShimScript(), {
            status: 200,
            headers: {
              "Content-Type": "application/javascript; charset=utf-8",
              "Cache-Control": "no-store",
              ...BASE_SECURITY_HEADERS,
            },
          });
        }

        if (method === "GET" && pathname === "/assets/app.js") {
          const assets = await getWebAssets();
          return new Response(assets.js, {
            status: 200,
            headers: {
              "Content-Type": "application/javascript; charset=utf-8",
              "Cache-Control": "no-cache",
              ...BASE_SECURITY_HEADERS,
            },
          });
        }

        if (method === "GET" && pathname === "/assets/app.css") {
          const assets = await getWebAssets();
          return new Response(assets.css, {
            status: 200,
            headers: {
              "Content-Type": "text/css; charset=utf-8",
              "Cache-Control": "no-cache",
              ...BASE_SECURITY_HEADERS,
            },
          });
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
