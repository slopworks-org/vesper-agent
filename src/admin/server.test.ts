import { afterEach, describe, expect, test } from "bun:test";
import type { Agent } from "../agent.ts";
import { createThreadLockRunner } from "../bot.ts";
import { DEFAULT_KARMA_POLICY, KarmaStore } from "../karma-store.ts";
import { McpServerStore, type StoredMcpServer } from "../mcp-store.ts";
import { ProactiveTriggerStore } from "../proactive-store.ts";
import type { ProactiveTriggerClient } from "../proactive-trigger.ts";
import { ReminderStore } from "../reminder-store.ts";
import { ChatThreadStore } from "../thread-store.ts";
import { signInitData } from "./auth.test.ts";
import type { OpenRouterModelEndpointsLoader } from "./openrouter-endpoints.ts";
import type { OpenRouterModelsLoader } from "./openrouter-models.ts";
import {
  type AdminServerHandle,
  createAdminServer,
  type OpenRouterModelCatalog,
} from "./server.ts";
import {
  resolveThreadStoreBudgets,
  RuntimeSettingsStore,
} from "./settings-store.ts";
import type {
  AdminClearProactiveTriggersResponse,
  AdminClearThreadResponse,
  AdminCompactThreadResponse,
  AdminErrorResponse,
  AdminKarmaListResponse,
  AdminKarmaUserDetailResponse,
  AdminMcpServerResponse,
  AdminMcpServersResponse,
  AdminModelEndpointInfo,
  AdminModelEndpointsResponse,
  AdminModelInfo,
  AdminModelsResponse,
  AdminProactiveTriggersResponse,
  AdminReapplyGroupSettingsResponse,
  AdminRemindersResponse,
  AdminSettingsResponse,
  AdminStateResponse,
  AdminThreadDetailResponse,
  AdminThreadsResponse,
} from "./types.ts";

const BOT_TOKEN = "123456:SECRET_TEST_TOKEN_DO_NOT_LEAK";
const OWNER_ID = 777_001;
const NOW_SEC = 1_750_000_000;

const DEFAULT_TEST_MODELS: AdminModelInfo[] = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    contextLength: 128_000,
    supportsImages: false,
  },
  {
    id: "anthropic/claude-sonnet-4",
    name: "Claude Sonnet 4",
    contextLength: 200_000,
    supportsImages: true,
  },
  {
    id: "anthropic/claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    contextLength: 1_000_000,
    supportsImages: true,
  },
  {
    id: "google/gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    contextLength: 1_048_576,
    supportsImages: true,
  },
];

const DEFAULT_TEST_ENDPOINTS: Record<string, AdminModelEndpointInfo[]> = {
  "deepseek/deepseek-v4.1-flash": [
    {
      tag: "modelrun/fp8",
      providerName: "ModelRun",
      quantization: "fp8",
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.14,
      completionPricePerMillion: 0.42,
      latencyMsP50: 450,
      throughputTpsP50: 148,
      uptimePercent: 100,
      status: 0,
    },
    {
      tag: "particle-ai",
      providerName: "Particle AI",
      quantization: "fp8",
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.15,
      completionPricePerMillion: 0.45,
      latencyMsP50: 4_000,
      throughputTpsP50: 44,
      uptimePercent: 98.2,
      status: 0,
    },
  ],
  "google/gemini-2.5-flash": [
    {
      tag: "google-ai-studio",
      providerName: "Google AI Studio",
      quantization: null,
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.15,
      completionPricePerMillion: 0.6,
      latencyMsP50: 380,
      throughputTpsP50: 185,
      uptimePercent: 100,
      status: 0,
    },
  ],
};

const DEFAULT_TEST_DECISION_MODELS: AdminModelInfo[] = [
  {
    id: "google/gemini-decision-2",
    name: "Google: Gemini Decision 2",
    contextLength: 128_000,
    supportsImages: false,
  },
  {
    id: "typesafe/jev-1.16",
    name: "TypeSafe: JEV 1.16",
    contextLength: 64_000,
    supportsImages: false,
  },
];

let activeServer: AdminServerHandle | undefined;
let activeStore: ChatThreadStore | undefined;

async function stopActive(): Promise<void> {
  await activeServer?.stop();
  activeServer = undefined;
  activeStore?.close();
  activeStore = undefined;
}

afterEach(stopActive);

async function startTestAdminServer(options?: {
  maxContextChars?: number;
  summarizeReply?: string;
  webAppUrl?: string;
  loadOpenRouterModels?: OpenRouterModelsLoader;
  openRouterModelsCacheTtlMs?: number;
  loadOpenRouterModelEndpoints?: OpenRouterModelEndpointsLoader;
  openRouterEndpointsCacheTtlMs?: number;
  decisionModelCatalog?: OpenRouterModelCatalog;
  transcriptionModelCatalog?: OpenRouterModelCatalog;
  nowMs?: () => number;
  withToolsStores?: boolean;
  withProactiveStore?: boolean;
  proactiveTriggerClient?: ProactiveTriggerClient;
  testMcpServer?: (serverId: string) => Promise<StoredMcpServer | null>;
  syncGuestModeSetting?: (
    enabled: boolean,
  ) => Promise<{ updated: boolean; bot: AdminStateResponse["status"]["bot"] }>;
}) {
  let settingsStore: RuntimeSettingsStore | undefined;
  const store = new ChatThreadStore(":memory:", {
    maxContextChars: options?.maxContextChars ?? 120_000,
    getBudgets: () =>
      settingsStore
        ? resolveThreadStoreBudgets(settingsStore.get())
        : { maxContextChars: options?.maxContextChars ?? 120_000 },
  });
  activeStore = store;

  settingsStore = new RuntimeSettingsStore(store.getDatabase(), {
    maxContextChars: options?.maxContextChars ?? 120_000,
  });
  const karmaStore = new KarmaStore(store.getDatabase(), options?.nowMs);
  const mcpStore =
    options?.withToolsStores === false
      ? undefined
      : new McpServerStore(store.getDatabase(), options?.nowMs);
  const reminderStore =
    options?.withToolsStores === false
      ? undefined
      : new ReminderStore(store.getDatabase(), options?.nowMs);
  const proactiveStore =
    options?.withProactiveStore === false
      ? undefined
      : new ProactiveTriggerStore(store.getDatabase(), {
          nowMs: options?.nowMs,
        });

  const agent: Agent = {
    async reply() {
      return "ok";
    },
    async summarize() {
      return options?.summarizeReply ?? "- Compacted bullet";
    },
  };

  let reapplyCalls = 0;
  const botInfo: AdminStateResponse["status"]["bot"] = {
    id: 42,
    username: "vesper_test_bot",
    firstName: "Vesper",
    canJoinGroups: true,
    canReadAllGroupMessages: true,
    supportsGuestQueries: false,
    guestSettingsWarning: null,
  };
  const handle = await createAdminServer({
    host: "127.0.0.1",
    port: 0,
    botToken: BOT_TOKEN,
    ownerId: OWNER_ID,
    webAppUrl: options?.webAppUrl ?? "https://admin.example.com",
    databasePath: ":memory:",
    store,
    settingsStore,
    karmaStore,
    mcpStore,
    reminderStore,
    proactiveStore,
    proactiveTriggerClient: options?.proactiveTriggerClient,
    testMcpServer: options?.testMcpServer,
    decisionModelCatalog: options?.decisionModelCatalog ?? {
      async getCatalog() {
        return {
          models: [...DEFAULT_TEST_DECISION_MODELS],
          idSet: new Set(DEFAULT_TEST_DECISION_MODELS.map((m) => m.id)),
          available: true,
          cachedAt: NOW_SEC * 1000,
        };
      },
    },
    transcriptionModelCatalog: options?.transcriptionModelCatalog ?? {
      async getCatalog() {
        const models: AdminModelInfo[] = [
          {
            id: "openai/gpt-4o-mini-transcribe",
            name: "OpenAI: GPT-4o Mini Transcribe",
            contextLength: 16_000,
            supportsImages: false,
            inputModalities: ["audio"],
          },
        ];
        return {
          models,
          idSet: new Set(models.map((m) => m.id)),
          available: true,
          cachedAt: NOW_SEC * 1000,
        };
      },
    },
    agent,
    withThreadLock: createThreadLockRunner(),
    getBotInfo: () => botInfo,
    reapplyGroupSettings: async () => {
      reapplyCalls += 1;
      return { updated: true, bot: botInfo };
    },
    syncGuestModeSetting: options?.syncGuestModeSetting,
    nowSec: () => NOW_SEC,
    nowMs: options?.nowMs,
    loadOpenRouterModels:
      options?.loadOpenRouterModels ?? (async () => [...DEFAULT_TEST_MODELS]),
    openRouterModelsCacheTtlMs: options?.openRouterModelsCacheTtlMs,
    loadOpenRouterModelEndpoints:
      options?.loadOpenRouterModelEndpoints ??
      (async (modelId) => [...(DEFAULT_TEST_ENDPOINTS[modelId] ?? [])]),
    openRouterEndpointsCacheTtlMs: options?.openRouterEndpointsCacheTtlMs,
  });
  activeServer = handle;

  const ownerAuth = `tma ${signInitData(
    {
      auth_date: String(NOW_SEC - 30),
      user: JSON.stringify({ id: OWNER_ID, first_name: "Owner" }),
    },
    BOT_TOKEN,
  )}`;
  const otherUserAuth = `tma ${signInitData(
    {
      auth_date: String(NOW_SEC - 30),
      user: JSON.stringify({ id: OWNER_ID + 1, first_name: "Other" }),
    },
    BOT_TOKEN,
  )}`;

  const api = (
    path: string,
    opts?: {
      method?: string;
      body?: unknown;
      auth?: string | null;
      contentType?: string;
    },
  ): Promise<Response> => {
    const headers: Record<string, string> = {};
    const auth = opts?.auth === undefined ? ownerAuth : opts.auth;
    if (auth) headers.Authorization = auth;
    const hasBody = opts?.body !== undefined;
    if (hasBody)
      headers["Content-Type"] = opts?.contentType ?? "application/json";
    return fetch(`${handle.url}${path}`, {
      method: opts?.method ?? "GET",
      headers,
      ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
    });
  };

  const apiJson = async <T>(
    path: string,
    opts?: Parameters<typeof api>[1],
  ): Promise<{ status: number; body: T; text: string }> => {
    const res = await api(path, opts);
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) as T, text };
  };

  const patchSettings = <T = AdminSettingsResponse>(body: unknown) =>
    apiJson<T>("/api/settings", { method: "PATCH", body });

  return {
    handle,
    store,
    settingsStore,
    karmaStore,
    mcpStore,
    reminderStore,
    proactiveStore,
    ownerAuth,
    otherUserAuth,
    api,
    apiJson,
    patchSettings,
    getReapplyCalls: () => reapplyCalls,
  };
}

describe("createAdminServer", () => {
  test("serves unauthenticated health check and Mini App assets with Telegram-safe CSP", async () => {
    const { handle } = await startTestAdminServer();

    const healthRes = await fetch(`${handle.url}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const htmlRes = await fetch(`${handle.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("x-frame-options")).toBeNull();
    expect(htmlRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://web.telegram.org https://*.telegram.org",
    );
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await htmlRes.text();
    expect(html).toContain("https://telegram.org/js/telegram-web-app.js");
    expect(html).not.toContain(BOT_TOKEN);

    const jsRes = await fetch(`${handle.url}/assets/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("javascript");
    const jsText = await jsRes.text();
    expect(jsText.length).toBeGreaterThan(500);
    expect(jsText).toContain("Access Control");

    const cssRes = await fetch(`${handle.url}/assets/app.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    expect(await cssRes.text()).toContain("--tg-theme-bg-color");
  });

  test("enforces Telegram initData auth (401) and strict owner check (403)", async () => {
    const { api, otherUserAuth } = await startTestAdminServer();
    expect((await api("/api/state", { auth: null })).status).toBe(401);
    expect(
      (
        await api("/api/state", {
          auth: "tma auth_date=1&hash=0".padEnd(90, "0"),
        })
      ).status,
    ).toBe(401);
    expect((await api("/api/state", { auth: otherUserAuth })).status).toBe(403);
  });

  test("reads state, validates & updates settings live, and resets overrides", async () => {
    const { store, settingsStore, api, apiJson, patchSettings } =
      await startTestAdminServer();

    store.appendEvent({
      threadKey: "-1001",
      kind: "message",
      role: "user",
      content: "Alice: Hello",
      telegramMessageId: 1,
      senderId: 424_242,
      senderName: "Alice",
      createdAt: 1_750_000_000_000,
    });
    store.appendEvent({
      threadKey: "-1001",
      kind: "message",
      role: "user",
      content: "Anon: Hidden",
      telegramMessageId: 2,
      senderId: 1_087_968_824,
      senderName: "GroupAnonymousBot",
      createdAt: 1_750_000_001_000,
    });

    const stateRes = await apiJson<AdminStateResponse>("/api/state");
    expect(stateRes.status).toBe(200);
    expect(stateRes.text).not.toContain(BOT_TOKEN);
    expect(stateRes.body.status.ownerId).toBe(OWNER_ID);
    expect(stateRes.body.status.bot.username).toBe("vesper_test_bot");
    expect(stateRes.body.overriddenKeys).toEqual([]);
    expect(stateRes.body.settings.allowedUserIds).toEqual([]);
    expect(stateRes.body.settings.chatAccessRules).toEqual({});
    expect(stateRes.body.knownUsers).toEqual([
      { userId: 424_242, senderName: "Alice", lastSeenAt: 1_750_000_000_000 },
    ]);

    const badPatch = await patchSettings<AdminErrorResponse>({
      maxContextChars: 100,
      allowedUserIds: [-1001],
      chatAccessRules: { "1001": { mode: "all" } },
    });
    expect(badPatch.status).toBe(400);
    expect(badPatch.body.fieldErrors?.maxContextChars).toBeDefined();
    expect(badPatch.body.fieldErrors?.allowedUserIds).toBeDefined();
    expect(badPatch.body.fieldErrors?.chatAccessRules).toBeDefined();

    expect(
      (
        await api("/api/settings", {
          method: "PATCH",
          body: { customInstructions: "x".repeat(70_000) },
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await api("/api/settings", {
          method: "PATCH",
          contentType: "text/plain",
          body: { repliesEnabled: false },
        })
      ).status,
    ).toBe(415);

    const patched = await patchSettings({
      model: "anthropic/claude-sonnet-4",
      repliesEnabled: false,
      allowedChatIds: [-100555],
      allowedUserIds: [424_242, 987_654],
      chatAccessRules: {
        "-100555": { mode: "allowlist", userIds: [424_242] },
        "-100666": { mode: "global" },
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.settings).toMatchObject({
      model: "anthropic/claude-sonnet-4",
      repliesEnabled: false,
      allowedChatIds: [-100555],
      allowedUserIds: [424_242, 987_654],
      chatAccessRules: {
        "-100555": { mode: "allowlist", userIds: [424_242] },
      },
    });
    expect(settingsStore.get().model).toBe("anthropic/claude-sonnet-4");
    expect(settingsStore.get().allowedUserIds).toEqual([424_242, 987_654]);
    expect(settingsStore.get().chatAccessRules).toEqual({
      "-100555": { mode: "allowlist", userIds: [424_242] },
    });

    const partialReset = await apiJson<AdminSettingsResponse>(
      "/api/settings/reset",
      {
        method: "POST",
        body: { keys: ["allowedUserIds", "chatAccessRules"] },
      },
    );
    expect(partialReset.status).toBe(200);
    expect(partialReset.body.settings.allowedUserIds).toEqual([]);
    expect(partialReset.body.settings.chatAccessRules).toEqual({});
    expect(partialReset.body.settings.allowedChatIds).toEqual([-100555]);

    const fullReset = await apiJson<AdminSettingsResponse>(
      "/api/settings/reset",
      { method: "POST" },
    );
    expect(fullReset.status).toBe(200);
    expect(fullReset.body.overriddenKeys).toEqual([]);
    expect(settingsStore.get().repliesEnabled).toBe(true);
    expect(settingsStore.get().allowedUserIds).toEqual([]);
    expect(settingsStore.get().chatAccessRules).toEqual({});
  });

  test("inspects threads, compacts on demand, clears thread memory with epoch rotation, and reapplies group settings", async () => {
    const { store, apiJson, getReapplyCalls } = await startTestAdminServer({
      maxContextChars: 4_000,
    });

    store.appendEvent({
      threadKey: "-10042",
      kind: "message",
      role: "user",
      content: `Alice: ${"a".repeat(2_500)}`,
      telegramMessageId: 1,
      senderName: "Alice",
      chatTitle: "Engineering",
    });
    store.appendEvent({
      threadKey: "-10042",
      kind: "message",
      role: "user",
      content: `Bob: ${"b".repeat(2_500)}`,
      telegramMessageId: 2,
      senderName: "Bob",
      chatTitle: "Engineering",
    });

    const detail = await apiJson<AdminThreadDetailResponse>(
      "/api/threads/-10042",
    );
    expect(detail.status).toBe(200);
    expect(detail.body.thread.chatTitle).toBe("Engineering");
    expect(detail.body.thread.activeEvents).toBe(2);

    const compact = await apiJson<AdminCompactThreadResponse>(
      "/api/threads/-10042/compact",
      { method: "POST" },
    );
    expect(compact.status).toBe(200);
    expect(compact.body.result.compacted).toBe(true);
    expect(compact.body.thread?.epoch).toBe(2);
    expect(compact.body.thread?.activeEpisodes).toHaveLength(1);

    const clear = await apiJson<AdminClearThreadResponse>(
      "/api/threads/-10042/clear",
      { method: "POST" },
    );
    expect(clear.status).toBe(200);
    expect(clear.body.cleared).toBe(true);
    expect(clear.body.epoch).toBe(3);
    expect(clear.body.thread?.activeEvents).toBe(0);
    expect(clear.body.thread?.activeEpisodes).toHaveLength(0);

    const reapply = await apiJson<AdminReapplyGroupSettingsResponse>(
      "/api/bot/reapply-group-settings",
      { method: "POST" },
    );
    expect(reapply.status).toBe(200);
    expect(reapply.body.updated).toBe(true);
    expect(getReapplyCalls()).toBe(1);
  });

  test("computes thread isAllowed strictly from allowedChatIds regardless of global allowedUserIds", async () => {
    const { store, settingsStore, apiJson } = await startTestAdminServer();
    store.appendEvent({
      threadKey: "-10042",
      kind: "message",
      role: "user",
      content: "Alice: Hi",
      telegramMessageId: 1,
      senderName: "Alice",
      chatTitle: "Listed Group",
    });
    store.appendEvent({
      threadKey: "-10099",
      kind: "message",
      role: "user",
      content: "Bob: Hi",
      telegramMessageId: 2,
      senderName: "Bob",
      chatTitle: "Other Group",
    });

    // Only allowedChatIds set: unlisted group is blocked
    settingsStore.update({ allowedChatIds: [-10042], allowedUserIds: [] });
    const groupOnlyThreads =
      await apiJson<AdminThreadsResponse>("/api/threads");
    expect(
      Object.fromEntries(
        groupOnlyThreads.body.threads.map((t) => [t.threadKey, t.isAllowed]),
      ),
    ).toEqual({ "-10042": true, "-10099": false });
    const blockedDetail = await apiJson<AdminThreadDetailResponse>(
      "/api/threads/-10099",
    );
    expect(blockedDetail.body.thread.isAllowed).toBe(false);

    // Adding global allowedUserIds keeps unlisted group blocked (mandatory group gate)
    settingsStore.update({ allowedUserIds: [101] });
    const combinedThreads = await apiJson<AdminThreadsResponse>("/api/threads");
    expect(
      Object.fromEntries(
        combinedThreads.body.threads.map((t) => [t.threadKey, t.isAllowed]),
      ),
    ).toEqual({ "-10042": true, "-10099": false });
    const stillBlockedDetail = await apiJson<AdminThreadDetailResponse>(
      "/api/threads/-10099",
    );
    expect(stillBlockedDetail.body.thread.isAllowed).toBe(false);

    // Clearing allowedChatIds opens all groups
    settingsStore.update({ allowedChatIds: [] });
    const openThreads = await apiJson<AdminThreadsResponse>("/api/threads");
    expect(
      Object.fromEntries(
        openThreads.body.threads.map((t) => [t.threadKey, t.isAllowed]),
      ),
    ).toEqual({ "-10042": true, "-10099": true });
  });

  test("supports reverse-proxy subpaths with canonical trailing-slash redirect", async () => {
    const { handle, api } = await startTestAdminServer({
      webAppUrl: "https://bot.example.com/vesper",
    });

    const redirectRes = await fetch(`${handle.url}/vesper`, {
      redirect: "manual",
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("location")).toBe("/vesper/");

    const subHtmlRes = await fetch(`${handle.url}/vesper/`);
    expect(subHtmlRes.status).toBe(200);
    expect(subHtmlRes.headers.get("content-type")).toContain("text/html");

    expect((await api("/vesper/api/state")).status).toBe(200);
  });

  test("reports 503 on /health when the SQLite store is closed", async () => {
    const { handle, store } = await startTestAdminServer();
    store.close();
    activeStore = undefined;

    const healthRes = await fetch(`${handle.url}/health`);
    expect(healthRes.status).toBe(503);
    expect(await healthRes.json()).toEqual({ ok: false });
  });

  test("serves authenticated GET /api/models with caching and unavailable fallback", async () => {
    let calls = 0;
    const { api, apiJson } = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        calls += 1;
        return [...DEFAULT_TEST_MODELS];
      },
    });

    expect((await api("/api/models", { auth: null })).status).toBe(401);

    const res1 = await apiJson<AdminModelsResponse>("/api/models");
    expect(res1.status).toBe(200);
    expect(res1.body.available).toBe(true);
    expect(res1.body.cachedAt).not.toBeNull();
    expect(res1.body.models).toEqual(DEFAULT_TEST_MODELS);

    expect((await api("/api/models")).status).toBe(200);
    expect(calls).toBe(1);

    await stopActive();
    const failing = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        throw new Error("OpenRouter unreachable");
      },
    });
    const failRes = await failing.apiJson<AdminModelsResponse>("/api/models");
    expect(failRes.status).toBe(200);
    expect(failRes.body).toEqual({
      models: [],
      available: false,
      cachedAt: null,
    });
  });

  test("validates model and compactionModel against OpenRouter catalog with safe fallback", async () => {
    let loaderCalls = 0;
    const { settingsStore, patchSettings } = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        loaderCalls += 1;
        return [...DEFAULT_TEST_MODELS];
      },
    });

    expect((await patchSettings({ repliesEnabled: false })).status).toBe(200);
    expect(loaderCalls).toBe(0);

    const initialModel = settingsStore.get().model;
    const unknown = await patchSettings<AdminErrorResponse>({
      model: "unknown/does-not-exist",
      compactionModel: "unknown/bad-compaction",
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe("validation_error");
    expect(unknown.body.fieldErrors?.model).toBe(
      "Unknown OpenRouter model ID.",
    );
    expect(unknown.body.fieldErrors?.compactionModel).toBe(
      "Unknown OpenRouter model ID.",
    );
    expect(settingsStore.get().model).toBe(initialModel);
    expect(settingsStore.get().compactionModel).toBeNull();
    expect(loaderCalls).toBe(1);

    expect(
      (
        await patchSettings({
          model: "anthropic/claude-sonnet-4.6",
          compactionModel: "google/gemini-2.5-flash",
        })
      ).status,
    ).toBe(200);
    expect(settingsStore.get().model).toBe("anthropic/claude-sonnet-4.6");
    expect(settingsStore.get().compactionModel).toBe("google/gemini-2.5-flash");

    expect((await patchSettings({ compactionModel: null })).status).toBe(200);
    expect(settingsStore.get().compactionModel).toBeNull();
    expect((await patchSettings({ compactionModel: "" })).status).toBe(200);
    expect(settingsStore.get().compactionModel).toBeNull();

    await stopActive();
    const fallback = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        throw new Error("OpenRouter timeout");
      },
    });
    expect(
      (await fallback.patchSettings({ model: "custom/fallback-model" })).status,
    ).toBe(200);
    expect(fallback.settingsStore.get().model).toBe("custom/fallback-model");
    expect(
      (await fallback.patchSettings({ model: "invalid model spaces" })).status,
    ).toBe(400);
  });

  test("serves GET /api/models/endpoints and validates pinned providers on PATCH /api/settings", async () => {
    let endpointLoads = 0;
    const { api, apiJson, patchSettings, settingsStore } =
      await startTestAdminServer({
        loadOpenRouterModelEndpoints: async (modelId) => {
          endpointLoads += 1;
          return [...(DEFAULT_TEST_ENDPOINTS[modelId] ?? [])];
        },
      });

    expect((await api("/api/models/endpoints")).status).toBe(400);

    const encodedModel = encodeURIComponent("deepseek/deepseek-v4.1-flash");
    const res1 = await apiJson<AdminModelEndpointsResponse>(
      `/api/models/endpoints?model=${encodedModel}`,
    );
    expect(res1.status).toBe(200);
    expect(res1.body.available).toBe(true);
    expect(res1.body.endpoints.map((e) => e.tag)).toEqual([
      "modelrun/fp8",
      "particle-ai",
    ]);
    expect(endpointLoads).toBe(1);

    expect(
      (await api(`/api/models/endpoints?model=${encodedModel}&refresh=1`))
        .status,
    ).toBe(200);
    expect(endpointLoads).toBe(2);

    expect(
      (
        await patchSettings({
          modelProvider: "modelrun/fp8",
          modelProviderAllowFallbacks: false,
        })
      ).status,
    ).toBe(200);
    expect(settingsStore.get().modelProvider).toBe("modelrun/fp8");
    expect(settingsStore.get().modelProviderAllowFallbacks).toBe(false);

    expect((await patchSettings({ modelProvider: "modelrun" })).status).toBe(
      200,
    );
    expect(settingsStore.get().modelProvider).toBe("modelrun");

    const invalid = await patchSettings<AdminErrorResponse>({
      modelProvider: "nonexistent-provider",
      repliesEnabled: false,
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.fieldErrors?.modelProvider).toBe(
      "Provider is not available for this model.",
    );
    expect(settingsStore.get().repliesEnabled).toBe(true);
    expect(settingsStore.get().modelProvider).toBe("modelrun");

    expect(
      (
        await patchSettings({
          compactionModel: "google/gemini-2.5-flash",
          compactionProvider: "modelrun/fp8",
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await patchSettings({
          compactionModel: "google/gemini-2.5-flash",
          compactionProvider: "google-ai-studio",
          compactionProviderAllowFallbacks: true,
        })
      ).status,
    ).toBe(200);
    expect(settingsStore.get().compactionProvider).toBe("google-ai-studio");
    expect(settingsStore.get().compactionProviderAllowFallbacks).toBe(true);
  });

  test("serves karma summary in /api/state, lists users, fetches detail with fallback name, and handles adjust/reset validation", async () => {
    const fixedNow = NOW_SEC * 1000;
    const { store, karmaStore, api, apiJson } = await startTestAdminServer({
      nowMs: () => fixedNow,
    });

    store.appendEvent({
      threadKey: "-1001",
      kind: "message",
      role: "user",
      content: "Alice: Hi",
      telegramMessageId: 1,
      senderId: 101_001,
      senderName: "Alice",
      createdAt: fixedNow - 60_000,
    });
    karmaStore.adjustUser(
      { userId: 202_002, score: 25, senderName: "Bob", note: "seed warning" },
      DEFAULT_KARMA_POLICY,
      fixedNow - 10_000,
    );
    for (let i = 0; i < 3; i++) {
      karmaStore.recordOffense(
        {
          userId: 303_003,
          senderName: "Mallory",
          severity: "severe",
          category: "harassment",
          confidence: 0.95,
          excerpt: "abusive text",
        },
        DEFAULT_KARMA_POLICY,
        fixedNow - (3 - i) * 1_000,
      );
    }

    const state = await apiJson<AdminStateResponse>("/api/state");
    expect(state.status).toBe(200);
    expect(state.body.karmaSummary).toEqual({
      trackedCount: 2,
      warningCount: 1,
      cooldownCount: 0,
      blockedCount: 1,
    });

    karmaStore.recordEvaluationLog(
      {
        threadKey: "-100:1",
        telegramMessageId: 10,
        userId: 101_001,
        senderName: "Alice",
        messageExcerpt: "normal chat",
        mode: "hybrid",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.08,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: 14,
        outcome: "gate_skipped",
      },
      fixedNow - 4_000,
    );
    karmaStore.recordEvaluationLog(
      {
        threadKey: "-100:1",
        telegramMessageId: 11,
        userId: 303_003,
        senderName: "Mallory",
        messageExcerpt: "abusive text",
        mode: "hybrid",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.62,
        sidecarSeverity: "severe",
        sidecarCategory: "harassment",
        sidecarLatencyMs: 22,
        outcome: "escalated",
        remoteToxic: true,
        remoteConfidence: 0.95,
        remoteSeverity: "severe",
        remoteCategory: "harassment",
      },
      fixedNow - 3_000,
    );
    karmaStore.recordEvaluationLog(
      {
        threadKey: "-100:1",
        telegramMessageId: 12,
        userId: 202_002,
        senderName: "Bob",
        messageExcerpt: "borderline joke",
        mode: "remote",
        outcome: "remote_only",
        remoteToxic: false,
        remoteConfidence: 0.21,
      },
      fixedNow - 2_000,
    );
    karmaStore.recordEvaluationLog(
      {
        threadKey: "-100:1",
        telegramMessageId: 13,
        userId: 101_001,
        senderName: "Alice",
        messageExcerpt: "another normal chat",
        mode: "hybrid",
        sidecarConfidence: 0.05,
        outcome: "gate_skipped",
      },
      fixedNow - 1_000,
    );

    const list = await apiJson<AdminKarmaListResponse>("/api/karma");
    expect(list.status).toBe(200);
    expect(list.body.summary).toEqual(state.body.karmaSummary);
    expect(list.body.users.map((u) => u.userId)).toEqual([303_003, 202_002]);
    expect(list.body.evaluationSummary).toEqual({
      totalCount: 4,
      gateSkippedCount: 2,
      gateSkippedRate: 0.5,
      escalatedCount: 1,
      localOnlyCount: 0,
      remoteOnlyCount: 1,
      sidecarFallbackCount: 0,
      remoteToxicCount: 1,
    });

    for (const badId of ["0", "-5", "abc", "1.5"]) {
      expect((await api(`/api/karma/users/${badId}`)).status).toBe(400);
    }

    const untracked = await apiJson<AdminKarmaUserDetailResponse>(
      "/api/karma/users/101001",
    );
    expect(untracked.status).toBe(200);
    expect(untracked.body.tracked).toBe(false);
    expect(untracked.body.user).toMatchObject({
      userId: 101_001,
      senderName: "Alice",
      score: 100,
    });
    expect(untracked.body.events).toEqual([]);

    for (const payload of [
      {},
      { unblock: false },
      { delta: 5, score: 50 },
      { score: -1 },
      { score: 101 },
      { delta: 101 },
      { delta: -101 },
      { unblock: "yes" },
      { score: 50, note: "x".repeat(201) },
    ]) {
      expect(
        (
          await api("/api/karma/users/202002/adjust", {
            method: "POST",
            body: payload,
          })
        ).status,
      ).toBe(400);
    }

    const delta = await apiJson<AdminKarmaUserDetailResponse>(
      "/api/karma/users/202002/adjust",
      { method: "POST", body: { delta: 20, note: "good behavior" } },
    );
    expect(delta.status).toBe(200);
    expect(delta.body.tracked).toBe(true);
    expect(delta.body.user).toMatchObject({ score: 45, status: "normal" });
    expect(delta.body.summary.warningCount).toBe(0);

    const score = await apiJson<AdminKarmaUserDetailResponse>(
      "/api/karma/users/202002/adjust",
      { method: "POST", body: { score: 10, note: "manual penalty" } },
    );
    expect(score.status).toBe(200);
    expect(score.body.user).toMatchObject({ score: 10, status: "cooldown" });

    const unblock = await apiJson<AdminKarmaUserDetailResponse>(
      "/api/karma/users/303003/adjust",
      { method: "POST", body: { unblock: true, note: "appeal accepted" } },
    );
    expect(unblock.status).toBe(200);
    expect(unblock.body.user).toMatchObject({
      status: "normal",
      score: DEFAULT_KARMA_POLICY.probationScore,
    });
    expect(unblock.body.summary.blockedCount).toBe(0);

    expect(
      (
        await api("/api/karma/users/202002/reset", {
          method: "POST",
          body: { note: "n".repeat(201) },
        })
      ).status,
    ).toBe(400);

    const reset = await apiJson<AdminKarmaUserDetailResponse>(
      "/api/karma/users/202002/reset",
      { method: "POST" },
    );
    expect(reset.status).toBe(200);
    expect(reset.body.user).toMatchObject({ score: 100, strikeCount: 0 });
    expect(reset.body.events[0]?.kind).toBe("admin_reset");
  });

  test("serves GET /api/karma/models with refresh flag and validates karmaModel on PATCH /api/settings", async () => {
    const refreshCalls: boolean[] = [];
    let catalogAvailable = true;
    const { settingsStore, api, apiJson, patchSettings } =
      await startTestAdminServer({
        decisionModelCatalog: {
          async getCatalog(opts) {
            refreshCalls.push(Boolean(opts?.forceRefresh));
            return catalogAvailable
              ? {
                  models: [...DEFAULT_TEST_DECISION_MODELS],
                  idSet: new Set(DEFAULT_TEST_DECISION_MODELS.map((m) => m.id)),
                  available: true,
                  cachedAt: NOW_SEC * 1000,
                }
              : {
                  models: [],
                  idSet: new Set(),
                  available: false,
                  cachedAt: null,
                };
          },
        },
      });

    const models = await apiJson<AdminModelsResponse>("/api/karma/models");
    expect(models.status).toBe(200);
    expect(models.body.available).toBe(true);
    expect(models.body.models).toEqual(DEFAULT_TEST_DECISION_MODELS);

    expect((await api("/api/karma/models?refresh=1")).status).toBe(200);
    expect(refreshCalls).toEqual([false, true]);

    const initialKarmaModel = settingsStore.get().karmaModel;
    const bad = await patchSettings<AdminErrorResponse>({
      karmaModel: "unknown/decision-model",
    });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("validation_error");
    expect(bad.body.fieldErrors?.karmaModel).toBe(
      "Unknown OpenRouter model ID.",
    );
    expect(settingsStore.get().karmaModel).toBe(initialKarmaModel);

    expect(
      (await patchSettings({ karmaModel: "typesafe/jev-1.16" })).status,
    ).toBe(200);
    expect(settingsStore.get().karmaModel).toBe("typesafe/jev-1.16");

    catalogAvailable = false;
    expect(
      (await patchSettings({ karmaModel: "custom/fallback-decision" })).status,
    ).toBe(200);
    expect(settingsStore.get().karmaModel).toBe("custom/fallback-decision");
  });

  test("manages MCP servers (CRUD + test) without leaking secrets, surfaces toolsSummary, and cancels reminders", async () => {
    const SECRET_VALUE = "Bearer super-secret-mcp-token-9876";
    let customTestResult: "ok" | "error" = "ok";

    const { mcpStore, reminderStore, api, apiJson } =
      await startTestAdminServer({
        nowMs: () => NOW_SEC * 1000,
        testMcpServer: async (serverId) => {
          if (!mcpStore!.getById(serverId)) return null;
          return mcpStore!.recordDiscoveryResult(
            serverId,
            customTestResult === "ok"
              ? {
                  ok: true,
                  tools: [
                    {
                      name: "search_docs",
                      description: "Search documentation",
                    },
                    { name: "list_issues", description: "List issues" },
                  ],
                }
              : { ok: false, error: "Remote host refused connection" },
          );
        },
      });

    const list0 = await apiJson<AdminMcpServersResponse>("/api/mcp/servers");
    expect(list0.status).toBe(200);
    expect(list0.body).toEqual({ servers: [] });

    const badCreate = await apiJson<AdminErrorResponse>("/api/mcp/servers", {
      method: "POST",
      body: { name: "Bad Server", url: "ftp://invalid.example.com" },
    });
    expect(badCreate.status).toBe(400);
    expect(badCreate.body.code).toBe("validation_error");
    expect(badCreate.body.fieldErrors?.url).toBeDefined();

    const createRes = await apiJson<AdminMcpServerResponse>(
      "/api/mcp/servers",
      {
        method: "POST",
        body: {
          name: "GitHub Docs",
          url: "https://mcp.github.example/v1",
          authHeaderName: "Authorization",
          authHeaderValue: SECRET_VALUE,
          toolAccessMode: "allowlist",
          toolList: ["search_docs"],
        },
      },
    );
    expect(createRes.status).toBe(201);
    expect(createRes.text).not.toContain(SECRET_VALUE);
    const created = createRes.body.server;
    expect(created).toMatchObject({
      name: "GitHub Docs",
      authHeaderName: "Authorization",
      hasAuthHeader: true,
      authHeaderMasked: "••••9876",
    });
    expect("authHeaderValue" in created).toBe(false);

    const list1 = await apiJson<AdminMcpServersResponse>("/api/mcp/servers");
    expect(list1.text).not.toContain(SECRET_VALUE);
    expect(list1.body.servers).toHaveLength(1);

    const serverPath = `/api/mcp/servers/${encodeURIComponent(created.id)}`;
    const testOk = await apiJson<AdminMcpServerResponse>(`${serverPath}/test`, {
      method: "POST",
    });
    expect(testOk.status).toBe(200);
    expect(testOk.text).not.toContain(SECRET_VALUE);
    expect(testOk.body.server.lastStatus).toBe("ok");
    expect(testOk.body.server.discoveredTools).toHaveLength(2);
    expect(testOk.body.server.activeToolCount).toBe(1);

    const patched = await apiJson<AdminMcpServerResponse>(serverPath, {
      method: "PATCH",
      body: { name: "GitHub Docs Pro", toolAccessMode: "all" },
    });
    expect(patched.status).toBe(200);
    expect(patched.text).not.toContain(SECRET_VALUE);
    expect(patched.body.server).toMatchObject({
      name: "GitHub Docs Pro",
      hasAuthHeader: true,
      authHeaderMasked: "••••9876",
      activeToolCount: 2,
    });

    customTestResult = "error";
    const testErr = await apiJson<AdminMcpServerResponse>(
      `${serverPath}/test`,
      {
        method: "POST",
      },
    );
    expect(testErr.status).toBe(200);
    expect(testErr.body.server.lastStatus).toBe("error");
    expect(testErr.body.server.lastError).toBe(
      "Remote host refused connection",
    );

    const reminder = reminderStore!.create({
      threadKey: "-1001",
      chatId: -1001,
      createdByName: "Alice",
      message: "Check deployment health",
      dueAt: NOW_SEC * 1000 + 3_600_000,
    });

    const state = await apiJson<AdminStateResponse>("/api/state");
    expect(state.status).toBe(200);
    expect(state.body.toolsSummary).toEqual({
      enabled: true,
      activeBuiltinCount: 3,
      mcpServerCount: 1,
      activeMcpServerCount: 1,
      activeMcpToolCount: 2,
      mcpErrorCount: 1,
      pendingReminderCount: 1,
    });

    const reminders = await apiJson<AdminRemindersResponse>("/api/reminders");
    expect(reminders.status).toBe(200);
    expect(reminders.body.reminders).toHaveLength(1);
    expect(reminders.body.reminders[0]?.message).toBe(
      "Check deployment health",
    );

    const cancel = await apiJson<{ cancelled: boolean }>(
      `/api/reminders/${reminder.id}`,
      { method: "DELETE" },
    );
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({ cancelled: true });
    expect(
      (await api(`/api/reminders/${reminder.id}`, { method: "DELETE" })).status,
    ).toBe(404);
    expect((await api("/api/reminders/abc", { method: "DELETE" })).status).toBe(
      400,
    );

    const del = await apiJson<{ deleted: boolean }>(serverPath, {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });
    expect((await api(serverPath, { method: "DELETE" })).status).toBe(404);
  });

  test("handles omitted mcpStore and reminderStore gracefully", async () => {
    const { api, apiJson } = await startTestAdminServer({
      withToolsStores: false,
    });

    const mcpList = await apiJson("/api/mcp/servers");
    expect(mcpList.status).toBe(200);
    expect(mcpList.body).toEqual({ servers: [] });
    expect(
      (
        await api("/api/mcp/servers", {
          method: "POST",
          body: { name: "Test", url: "https://mcp.example/v1" },
        })
      ).status,
    ).toBe(503);

    const remList = await apiJson("/api/reminders");
    expect(remList.status).toBe(200);
    expect(remList.body).toEqual({ reminders: [] });
    expect((await api("/api/reminders/1", { method: "DELETE" })).status).toBe(
      503,
    );
  });

  test("serves GET /api/models/transcription with refresh flag and validates transcriptionModel on PATCH /api/settings", async () => {
    const refreshCalls: boolean[] = [];
    let transcriptionCatalogAvailable = true;
    const sttModels: AdminModelInfo[] = [
      {
        id: "openai/gpt-4o-mini-transcribe",
        name: "OpenAI: GPT-4o Mini Transcribe",
        contextLength: 16_000,
        supportsImages: false,
        inputModalities: ["audio"],
      },
    ];
    const generalModels: AdminModelInfo[] = [
      {
        id: "google/gemini-3.1-flash-lite",
        name: "Google: Gemini 3.1 Flash Lite",
        contextLength: 1_048_576,
        supportsImages: true,
        inputModalities: ["text", "image", "audio"],
      },
    ];

    const { settingsStore, api, apiJson, patchSettings } =
      await startTestAdminServer({
        loadOpenRouterModels: async () => generalModels,
        transcriptionModelCatalog: {
          async getCatalog(opts) {
            refreshCalls.push(Boolean(opts?.forceRefresh));
            return transcriptionCatalogAvailable
              ? {
                  models: sttModels,
                  idSet: new Set(sttModels.map((m) => m.id)),
                  available: true,
                  cachedAt: NOW_SEC * 1000,
                }
              : {
                  models: [],
                  idSet: new Set(),
                  available: false,
                  cachedAt: null,
                };
          },
        },
      });

    const res = await apiJson<AdminModelsResponse>("/api/models/transcription");
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.models).toEqual(sttModels);

    expect((await api("/api/models/transcription?refresh=1")).status).toBe(200);
    expect(refreshCalls).toEqual([false, true]);

    const bad = await patchSettings<AdminErrorResponse>({
      transcriptionModel: "unknown/audio-model",
    });
    expect(bad.status).toBe(400);
    expect(bad.body.fieldErrors?.transcriptionModel).toBe(
      "Unknown OpenRouter model ID.",
    );

    expect(
      (
        await patchSettings({
          audioEnabled: false,
          transcriptionModel: "openai/gpt-4o-mini-transcribe",
          passiveAudioLookbackCount: 4,
        })
      ).status,
    ).toBe(200);
    expect(settingsStore.get()).toMatchObject({
      audioEnabled: false,
      transcriptionModel: "openai/gpt-4o-mini-transcribe",
      passiveAudioLookbackCount: 4,
    });

    expect(
      (
        await patchSettings({
          transcriptionModel: "google/gemini-3.1-flash-lite",
        })
      ).status,
    ).toBe(200);
    expect(settingsStore.get().transcriptionModel).toBe(
      "google/gemini-3.1-flash-lite",
    );

    transcriptionCatalogAvailable = false;
    expect(
      (
        await patchSettings({
          transcriptionModel: "custom/fallback-stt-model",
        })
      ).status,
    ).toBe(200);
    expect(settingsStore.get().transcriptionModel).toBe(
      "custom/fallback-stt-model",
    );
  });

  test("serves proactive summary in /api/state, filters and clears /api/proactive/triggers, and validates proactive settings", async () => {
    let now = 1_750_000_000_000;
    const proactiveTriggerClient: ProactiveTriggerClient = {
      async predict() {
        throw new Error("not used");
      },
      async checkHealth() {
        return {
          configured: true,
          available: true,
          variant: "tiny-v1",
          latencyMs: 7,
          error: null,
        };
      },
    };

    const { proactiveStore, otherUserAuth, api, apiJson, patchSettings } =
      await startTestAdminServer({
        nowMs: () => now,
        proactiveTriggerClient,
      });

    expect((await api("/api/proactive/triggers", { auth: null })).status).toBe(
      401,
    );
    expect(
      (await api("/api/proactive/triggers", { auth: otherUserAuth })).status,
    ).toBe(403);

    proactiveStore!.record({
      threadKey: "-1001",
      chatId: -1001,
      telegramMessageId: 1,
      senderId: 10,
      senderName: "Alice",
      messageExcerpt: "silent chatter",
      action: "silent",
      outcome: "silent",
      probabilities: {
        react: 0.1,
        reply_world: 0.1,
        reply_memory: 0.1,
        reply_social: 0.1,
      },
      latencyMs: 12,
      modelVariant: "tiny-v1",
    });
    now += 1_000;
    proactiveStore!.record({
      threadKey: "-1001",
      chatId: -1001,
      telegramMessageId: 2,
      senderId: 11,
      senderName: "Bob",
      messageExcerpt: "who knows when the next release drops?",
      action: "reply_world",
      outcome: "shadow",
      probabilities: {
        react: 0.1,
        reply_world: 0.75,
        reply_memory: 0.12,
        reply_social: 0.2,
      },
      latencyMs: 15,
      modelVariant: "tiny-v1",
    });
    now += 1_000;
    proactiveStore!.record({
      threadKey: "-1002",
      chatId: -1002,
      telegramMessageId: 3,
      senderId: 12,
      senderName: "Cara",
      messageExcerpt: "error case",
      action: "silent",
      outcome: "error",
      reason: "timeout",
      probabilities: {
        react: 0,
        reply_world: 0,
        reply_memory: 0,
        reply_social: 0,
      },
    });

    const state = await apiJson<AdminStateResponse>("/api/state");
    expect(state.status).toBe(200);
    expect(state.body.proactiveSummary).toEqual({
      configured: true,
      totalEvaluated: 3,
      triggeredCount: 1,
      actedCount: 0,
      errorCount: 1,
      lastEvaluatedAt: now,
      byAction: { react: 0, reply_world: 1, reply_memory: 0, reply_social: 0 },
    });

    const all = await apiJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers",
    );
    expect(all.status).toBe(200);
    expect(all.body.configured).toBe(true);
    expect(all.body.health).toEqual({
      configured: true,
      available: true,
      variant: "tiny-v1",
      latencyMs: 7,
      error: null,
    });
    expect(all.body.triggers.map((t) => t.telegramMessageId)).toEqual([
      3, 2, 1,
    ]);

    const triggered = await apiJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers?triggeredOnly=1&limit=10",
    );
    expect(triggered.body.triggers.map((t) => t.telegramMessageId)).toEqual([
      3, 2,
    ]);

    const thread = await apiJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers?threadKey=-1001&limit=1",
    );
    expect(thread.body.triggers.map((t) => t.telegramMessageId)).toEqual([2]);

    const badPatch = await patchSettings<AdminErrorResponse>({
      proactiveMode: "active",
      proactiveReactThreshold: 3,
    });
    expect(badPatch.status).toBe(400);
    expect(badPatch.body.fieldErrors?.proactiveMode).toBeDefined();
    expect(badPatch.body.fieldErrors?.proactiveReactThreshold).toBeDefined();

    const goodPatch = await patchSettings({
      proactiveMode: "live",
      proactiveSocialThreshold: 42,
      proactiveReactCooldownMinutes: 20,
      proactiveReplyCooldownMinutes: 45,
      proactiveLogSilent: true,
    });
    expect(goodPatch.status).toBe(200);
    expect(goodPatch.body.settings).toMatchObject({
      proactiveMode: "live",
      proactiveSocialThreshold: 42,
      proactiveReactCooldownMinutes: 20,
      proactiveReplyCooldownMinutes: 45,
      proactiveLogSilent: true,
    });

    const clear = await apiJson<AdminClearProactiveTriggersResponse>(
      "/api/proactive/triggers",
      { method: "DELETE" },
    );
    expect(clear.status).toBe(200);
    expect(clear.body.cleared).toBe(3);
    expect(clear.body.summary.totalEvaluated).toBe(0);
    expect(clear.body.summary.configured).toBe(true);
  });

  test("forwards calibrated defaultThresholds in /api/proactive/triggers health and omits it when absent", async () => {
    let includeDefaults = true;
    const calibrated = {
      react: 0.29,
      reply_world: 0.455,
      reply_memory: 0.35,
      reply_social: 0.45,
    };
    const { apiJson } = await startTestAdminServer({
      proactiveTriggerClient: {
        async predict() {
          throw new Error("not used");
        },
        async checkHealth() {
          return {
            configured: true,
            available: true,
            variant: "rumodernbert-base",
            latencyMs: 14,
            error: null,
            ...(includeDefaults ? { defaultThresholds: calibrated } : {}),
          };
        },
      },
    });

    const withDefaults = await apiJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers",
    );
    expect(withDefaults.status).toBe(200);
    expect(withDefaults.body.health).toEqual({
      configured: true,
      available: true,
      variant: "rumodernbert-base",
      latencyMs: 14,
      error: null,
      defaultThresholds: calibrated,
    });

    includeDefaults = false;
    const withoutDefaults = await apiJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers",
    );
    expect(withoutDefaults.status).toBe(200);
    expect(withoutDefaults.body.health).toEqual({
      configured: true,
      available: true,
      variant: "rumodernbert-base",
      latencyMs: 14,
      error: null,
    });
    expect("defaultThresholds" in withoutDefaults.body.health).toBe(false);
  });

  test("handles omitted proactiveStore and proactiveTriggerClient gracefully", async () => {
    const { apiJson } = await startTestAdminServer({
      withProactiveStore: false,
    });

    const emptySummary = {
      configured: false,
      totalEvaluated: 0,
      triggeredCount: 0,
      actedCount: 0,
      errorCount: 0,
      lastEvaluatedAt: null,
      byAction: { react: 0, reply_world: 0, reply_memory: 0, reply_social: 0 },
    };

    const state = await apiJson<AdminStateResponse>("/api/state");
    expect(state.body.proactiveSummary).toEqual(emptySummary);

    const list = await apiJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers",
    );
    expect(list.status).toBe(200);
    expect(list.body.configured).toBe(false);
    expect(list.body.health).toEqual({
      configured: false,
      available: false,
      variant: null,
      latencyMs: null,
      error: null,
    });
    expect(list.body.triggers).toEqual([]);

    const clear = await apiJson("/api/proactive/triggers", {
      method: "DELETE",
    });
    expect(clear.status).toBe(200);
    expect(clear.body).toEqual({ cleared: 0, summary: emptySummary });
  });

  test("supports guest threads (list, detail, compact, clear, guestModeEnabled isAllowed) and syncs guestModeEnabled without HTTP 500", async () => {
    const syncCalls: boolean[] = [];
    let throwOnSync = false;
    let liveGuestQueries = false;

    const { store, settingsStore, apiJson, patchSettings } =
      await startTestAdminServer({
        maxContextChars: 4_000,
        syncGuestModeSetting: async (enabled) => {
          syncCalls.push(enabled);
          if (throwOnSync) {
            throw new Error("BOT_GUESTCHAT_FRAGMENT_USERNAME_REQUIRED");
          }
          liveGuestQueries = enabled;
          return {
            updated: true,
            bot: {
              id: 42,
              username: "vesper_test_bot",
              firstName: "Vesper",
              canJoinGroups: true,
              canReadAllGroupMessages: true,
              supportsGuestQueries: liveGuestQueries,
              guestSettingsWarning: null,
            },
          };
        },
      });

    // Configure restrictive group allowlist; guest threads must NOT be checked against allowedChatIds
    settingsStore.update({ allowedChatIds: [-1001] });

    const guestDmKey = "guest:dm:101:202";
    const guestGroupKey = "guest:group:-100999:7";
    store.appendEvent({
      threadKey: guestDmKey,
      kind: "message",
      role: "user",
      content: `Alice: ${"x".repeat(2_500)}`,
      telegramMessageId: 1,
      senderId: 101,
      senderName: "Alice",
      chatTitle: "Alice & Bob",
      isTrigger: true,
    });
    store.appendEvent({
      threadKey: guestDmKey,
      kind: "message",
      role: "user",
      content: `Bob: ${"y".repeat(2_500)}`,
      telegramMessageId: 2,
      senderId: 202,
      senderName: "Bob",
      chatTitle: "Alice & Bob",
      isTrigger: true,
    });
    store.appendEvent({
      threadKey: guestGroupKey,
      kind: "message",
      role: "user",
      content: "Cara: @bot guest topic",
      telegramMessageId: 3,
      senderId: 303,
      senderName: "Cara",
      chatTitle: "External Group",
      isTrigger: true,
    });

    // Initially guestModeEnabled is false -> guest threads have isAllowed: false
    const listDisabled = await apiJson<AdminThreadsResponse>("/api/threads");
    expect(listDisabled.status).toBe(200);
    expect(
      listDisabled.body.threads.find((t) => t.threadKey === guestDmKey),
    ).toMatchObject({
      isGuest: true,
      guestScope: "dm",
      chatId: 0,
      isAllowed: false,
    });
    expect(
      listDisabled.body.threads.find((t) => t.threadKey === guestGroupKey),
    ).toMatchObject({
      isGuest: true,
      guestScope: "group",
      chatId: -100999,
      topicId: 7,
      isAllowed: false,
    });

    // PATCH guestModeEnabled -> true syncs Telegram and marks guest threads allowed even with allowedChatIds=[-1001]
    const enableRes = await patchSettings({ guestModeEnabled: true });
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.settings.guestModeEnabled).toBe(true);
    expect(enableRes.body.bot?.supportsGuestQueries).toBe(true);
    expect(syncCalls).toEqual([true]);

    const detailRes = await apiJson<AdminThreadDetailResponse>(
      `/api/threads/${encodeURIComponent(guestDmKey)}`,
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.thread).toMatchObject({
      threadKey: guestDmKey,
      isGuest: true,
      guestScope: "dm",
      isAllowed: true,
    });

    // Compact guest DM thread works cleanly
    const compactRes = await apiJson<AdminCompactThreadResponse>(
      `/api/threads/${encodeURIComponent(guestDmKey)}/compact`,
      { method: "POST" },
    );
    expect(compactRes.status).toBe(200);
    expect(compactRes.body.result.compacted).toBe(true);

    // Clear guest group thread works cleanly
    const clearRes = await apiJson<AdminClearThreadResponse>(
      `/api/threads/${encodeURIComponent(guestGroupKey)}/clear`,
      { method: "POST" },
    );
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.cleared).toBe(true);

    // Invalid guest thread key is rejected with 400
    const badGuestKey = await apiJson<AdminErrorResponse>(
      `/api/threads/${encodeURIComponent("guest:invalid:1")}`,
    );
    expect(badGuestKey.status).toBe(400);

    // Sync failure during reset does NOT return HTTP 500
    throwOnSync = true;
    const resetRes = await apiJson<AdminSettingsResponse>(
      "/api/settings/reset",
      {
        method: "POST",
        body: { keys: ["guestModeEnabled"] },
      },
    );
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.settings.guestModeEnabled).toBe(false);
    expect(resetRes.body.bot?.guestSettingsWarning).toContain(
      "BOT_GUESTCHAT_FRAGMENT_USERNAME_REQUIRED",
    );
    expect(syncCalls).toEqual([true, false]);
  });
});
