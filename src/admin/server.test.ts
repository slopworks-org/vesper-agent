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

afterEach(async () => {
  await activeServer?.stop();
  activeServer = undefined;
  activeStore?.close();
  activeStore = undefined;
});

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
    getBotInfo: () => ({
      id: 42,
      username: "vesper_test_bot",
      firstName: "Vesper",
      canJoinGroups: true,
      canReadAllGroupMessages: true,
    }),
    reapplyGroupSettings: async () => {
      reapplyCalls += 1;
      return {
        updated: true,
        bot: {
          id: 42,
          username: "vesper_test_bot",
          firstName: "Vesper",
          canJoinGroups: true,
          canReadAllGroupMessages: true,
        },
      };
    },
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
    const { handle, otherUserAuth } = await startTestAdminServer();

    const unauth = await fetch(`${handle.url}/api/state`);
    expect(unauth.status).toBe(401);

    const badSig = await fetch(`${handle.url}/api/state`, {
      headers: { Authorization: "tma auth_date=1&hash=0".padEnd(90, "0") },
    });
    expect(badSig.status).toBe(401);

    const nonOwner = await fetch(`${handle.url}/api/state`, {
      headers: { Authorization: otherUserAuth },
    });
    expect(nonOwner.status).toBe(403);
  });

  test("reads state, validates & updates settings live, and resets overrides", async () => {
    const { handle, store, settingsStore, ownerAuth } =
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

    const stateRes = await fetch(`${handle.url}/api/state`, {
      headers: { Authorization: ownerAuth },
    });
    expect(stateRes.status).toBe(200);
    const stateText = await stateRes.text();
    expect(stateText).not.toContain(BOT_TOKEN);
    const state = JSON.parse(stateText) as AdminStateResponse;
    expect(state.status.ownerId).toBe(OWNER_ID);
    expect(state.status.bot.username).toBe("vesper_test_bot");
    expect(state.overriddenKeys).toEqual([]);
    expect(state.settings.allowedUserIds).toEqual([]);
    expect(state.knownUsers).toEqual([
      {
        userId: 424_242,
        senderName: "Alice",
        lastSeenAt: 1_750_000_000_000,
      },
    ]);

    // Validation error returns 400 + fieldErrors
    const badPatch = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        maxContextChars: 100,
        allowedUserIds: [-1001],
      }),
    });
    expect(badPatch.status).toBe(400);
    const badPayload = (await badPatch.json()) as {
      fieldErrors?: Record<string, string>;
    };
    expect(badPayload.fieldErrors?.maxContextChars).toBeDefined();
    expect(badPayload.fieldErrors?.allowedUserIds).toBeDefined();

    // Oversized body rejected with 413
    const hugePatch = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ customInstructions: "x".repeat(70_000) }),
    });
    expect(hugePatch.status).toBe(413);

    // Wrong Content-Type rejected with 415
    const wrongType = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ repliesEnabled: false }),
    });
    expect(wrongType.status).toBe(415);

    // Valid update applies live
    const patchRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-4",
        repliesEnabled: false,
        allowedChatIds: [-100555],
        allowedUserIds: [424_242, 987_654],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as AdminSettingsResponse;
    expect(patched.settings.model).toBe("anthropic/claude-sonnet-4");
    expect(patched.settings.repliesEnabled).toBe(false);
    expect(patched.settings.allowedChatIds).toEqual([-100555]);
    expect(patched.settings.allowedUserIds).toEqual([424_242, 987_654]);
    expect(settingsStore.get().model).toBe("anthropic/claude-sonnet-4");
    expect(settingsStore.get().allowedUserIds).toEqual([424_242, 987_654]);

    // Partial reset of allowedUserIds
    const partialResetRes = await fetch(`${handle.url}/api/settings/reset`, {
      method: "POST",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ keys: ["allowedUserIds"] }),
    });
    expect(partialResetRes.status).toBe(200);
    const partialResetBody =
      (await partialResetRes.json()) as AdminSettingsResponse;
    expect(partialResetBody.settings.allowedUserIds).toEqual([]);
    expect(partialResetBody.settings.allowedChatIds).toEqual([-100555]);

    // Reset all settings
    const resetRes = await fetch(`${handle.url}/api/settings/reset`, {
      method: "POST",
      headers: { Authorization: ownerAuth },
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as AdminSettingsResponse;
    expect(resetBody.overriddenKeys).toEqual([]);
    expect(settingsStore.get().repliesEnabled).toBe(true);
    expect(settingsStore.get().allowedUserIds).toEqual([]);
  });

  test("inspects threads, compacts on demand, clears thread memory with epoch rotation, and reapplies group settings", async () => {
    const { handle, store, ownerAuth, getReapplyCalls } =
      await startTestAdminServer({ maxContextChars: 4_000 });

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

    const detailRes = await fetch(`${handle.url}/api/threads/-10042`, {
      headers: { Authorization: ownerAuth },
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as AdminThreadDetailResponse;
    expect(detailBody.thread.chatTitle).toBe("Engineering");
    expect(detailBody.thread.activeEvents).toBe(2);

    // Compact thread now
    const compactRes = await fetch(`${handle.url}/api/threads/-10042/compact`, {
      method: "POST",
      headers: { Authorization: ownerAuth },
    });
    expect(compactRes.status).toBe(200);
    const compactBody = (await compactRes.json()) as AdminCompactThreadResponse;
    expect(compactBody.result.compacted).toBe(true);
    expect(compactBody.thread?.epoch).toBe(2);
    expect(compactBody.thread?.activeEpisodes).toHaveLength(1);

    // Clear thread memory
    const clearRes = await fetch(`${handle.url}/api/threads/-10042/clear`, {
      method: "POST",
      headers: { Authorization: ownerAuth },
    });
    expect(clearRes.status).toBe(200);
    const clearBody = (await clearRes.json()) as AdminClearThreadResponse;
    expect(clearBody.cleared).toBe(true);
    expect(clearBody.epoch).toBe(3);
    expect(clearBody.thread?.activeEvents).toBe(0);
    expect(clearBody.thread?.activeEpisodes).toHaveLength(0);

    // Reapply group settings
    const reapplyRes = await fetch(
      `${handle.url}/api/bot/reapply-group-settings`,
      {
        method: "POST",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(reapplyRes.status).toBe(200);
    const reapplyBody =
      (await reapplyRes.json()) as AdminReapplyGroupSettingsResponse;
    expect(reapplyBody.updated).toBe(true);
    expect(getReapplyCalls()).toBe(1);
  });

  test("supports reverse-proxy subpaths with canonical trailing-slash redirect", async () => {
    const { handle, ownerAuth } = await startTestAdminServer({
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

    const subApiRes = await fetch(`${handle.url}/vesper/api/state`, {
      headers: { Authorization: ownerAuth },
    });
    expect(subApiRes.status).toBe(200);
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
    const { handle, ownerAuth } = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        calls += 1;
        return [...DEFAULT_TEST_MODELS];
      },
    });

    const unauth = await fetch(`${handle.url}/api/models`);
    expect(unauth.status).toBe(401);

    const res1 = await fetch(`${handle.url}/api/models`, {
      headers: { Authorization: ownerAuth },
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as AdminModelsResponse;
    expect(body1.available).toBe(true);
    expect(body1.cachedAt).not.toBeNull();
    expect(body1.models).toEqual(DEFAULT_TEST_MODELS);

    const res2 = await fetch(`${handle.url}/api/models`, {
      headers: { Authorization: ownerAuth },
    });
    expect(res2.status).toBe(200);
    expect(calls).toBe(1);

    await activeServer?.stop();
    activeServer = undefined;
    activeStore?.close();
    activeStore = undefined;

    const failingServer = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        throw new Error("OpenRouter unreachable");
      },
    });
    const failRes = await fetch(`${failingServer.handle.url}/api/models`, {
      headers: { Authorization: failingServer.ownerAuth },
    });
    expect(failRes.status).toBe(200);
    const failBody = (await failRes.json()) as AdminModelsResponse;
    expect(failBody).toEqual({
      models: [],
      available: false,
      cachedAt: null,
    });
  });

  test("validates model and compactionModel against OpenRouter catalog with safe fallback", async () => {
    let loaderCalls = 0;
    const { handle, settingsStore, ownerAuth } = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        loaderCalls += 1;
        return [...DEFAULT_TEST_MODELS];
      },
    });

    // Unrelated field updates must not fetch the model catalog
    const unrelatedRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ repliesEnabled: false }),
    });
    expect(unrelatedRes.status).toBe(200);
    expect(loaderCalls).toBe(0);

    // Rejects unknown model and unknown compactionModel without writing to SQLite
    const initialModel = settingsStore.get().model;
    const unknownRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "unknown/does-not-exist",
        compactionModel: "unknown/bad-compaction",
      }),
    });
    expect(unknownRes.status).toBe(400);
    const unknownBody = (await unknownRes.json()) as {
      code?: string;
      fieldErrors?: Record<string, string>;
    };
    expect(unknownBody.code).toBe("validation_error");
    expect(unknownBody.fieldErrors?.model).toBe("Unknown OpenRouter model ID.");
    expect(unknownBody.fieldErrors?.compactionModel).toBe(
      "Unknown OpenRouter model ID.",
    );
    expect(settingsStore.get().model).toBe(initialModel);
    expect(settingsStore.get().compactionModel).toBeNull();
    expect(loaderCalls).toBe(1);

    // Accepts known models and clearing compactionModel via null / ""
    const validRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-4.6",
        compactionModel: "google/gemini-2.5-flash",
      }),
    });
    expect(validRes.status).toBe(200);
    expect(settingsStore.get().model).toBe("anthropic/claude-sonnet-4.6");
    expect(settingsStore.get().compactionModel).toBe("google/gemini-2.5-flash");

    const clearNullRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ compactionModel: null }),
    });
    expect(clearNullRes.status).toBe(200);
    expect(settingsStore.get().compactionModel).toBeNull();

    const clearEmptyRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ compactionModel: "" }),
    });
    expect(clearEmptyRes.status).toBe(200);
    expect(settingsStore.get().compactionModel).toBeNull();

    // When catalog is unavailable, falls back to syntax validation
    await activeServer?.stop();
    activeServer = undefined;
    activeStore?.close();
    activeStore = undefined;

    const fallbackServer = await startTestAdminServer({
      loadOpenRouterModels: async () => {
        throw new Error("OpenRouter timeout");
      },
    });

    const fallbackValidRes = await fetch(
      `${fallbackServer.handle.url}/api/settings`,
      {
        method: "PATCH",
        headers: {
          Authorization: fallbackServer.ownerAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "custom/fallback-model" }),
      },
    );
    expect(fallbackValidRes.status).toBe(200);
    expect(fallbackServer.settingsStore.get().model).toBe(
      "custom/fallback-model",
    );

    const fallbackSyntaxErrorRes = await fetch(
      `${fallbackServer.handle.url}/api/settings`,
      {
        method: "PATCH",
        headers: {
          Authorization: fallbackServer.ownerAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "invalid model spaces" }),
      },
    );
    expect(fallbackSyntaxErrorRes.status).toBe(400);
  });

  test("serves GET /api/models/endpoints and validates pinned providers on PATCH /api/settings", async () => {
    let endpointLoads = 0;
    const { handle, ownerAuth, settingsStore } = await startTestAdminServer({
      loadOpenRouterModelEndpoints: async (modelId) => {
        endpointLoads += 1;
        return [...(DEFAULT_TEST_ENDPOINTS[modelId] ?? [])];
      },
    });

    // Rejects missing or malformed model query
    const badQueryRes = await fetch(`${handle.url}/api/models/endpoints`, {
      headers: { Authorization: ownerAuth },
    });
    expect(badQueryRes.status).toBe(400);

    // Returns sorted endpoints and caches
    const res1 = await fetch(
      `${handle.url}/api/models/endpoints?model=${encodeURIComponent("deepseek/deepseek-v4.1-flash")}`,
      { headers: { Authorization: ownerAuth } },
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as AdminModelEndpointsResponse;
    expect(body1.available).toBe(true);
    expect(body1.endpoints.map((e) => e.tag)).toEqual([
      "modelrun/fp8",
      "particle-ai",
    ]);
    expect(endpointLoads).toBe(1);

    // refresh=1 bypasses cache
    const res2 = await fetch(
      `${handle.url}/api/models/endpoints?model=${encodeURIComponent("deepseek/deepseek-v4.1-flash")}&refresh=1`,
      { headers: { Authorization: ownerAuth } },
    );
    expect(res2.status).toBe(200);
    expect(endpointLoads).toBe(2);

    // Accepts exact endpoint tag and base provider slug
    const pinTagRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        modelProvider: "modelrun/fp8",
        modelProviderAllowFallbacks: false,
      }),
    });
    expect(pinTagRes.status).toBe(200);
    expect(settingsStore.get().modelProvider).toBe("modelrun/fp8");
    expect(settingsStore.get().modelProviderAllowFallbacks).toBe(false);

    const pinBaseRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ modelProvider: "modelrun" }),
    });
    expect(pinBaseRes.status).toBe(200);
    expect(settingsStore.get().modelProvider).toBe("modelrun");

    // Rejects unavailable provider atomically
    const invalidProviderRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        modelProvider: "nonexistent-provider",
        repliesEnabled: false,
      }),
    });
    expect(invalidProviderRes.status).toBe(400);
    const invalidBody = (await invalidProviderRes.json()) as {
      fieldErrors?: Record<string, string>;
    };
    expect(invalidBody.fieldErrors?.modelProvider).toBe(
      "Provider is not available for this model.",
    );
    expect(settingsStore.get().repliesEnabled).toBe(true);
    expect(settingsStore.get().modelProvider).toBe("modelrun");

    // Rejects incompatible compaction provider and accepts valid one
    const badCompactionProvider = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        compactionModel: "google/gemini-2.5-flash",
        compactionProvider: "modelrun/fp8",
      }),
    });
    expect(badCompactionProvider.status).toBe(400);

    const goodCompactionProvider = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        compactionModel: "google/gemini-2.5-flash",
        compactionProvider: "google-ai-studio",
        compactionProviderAllowFallbacks: true,
      }),
    });
    expect(goodCompactionProvider.status).toBe(200);
    expect(settingsStore.get().compactionProvider).toBe("google-ai-studio");
    expect(settingsStore.get().compactionProviderAllowFallbacks).toBe(true);
  });

  test("serves karma summary in /api/state, lists users, fetches detail with fallback name, and handles adjust/reset validation", async () => {
    const fixedNow = NOW_SEC * 1000;
    const { handle, store, karmaStore, ownerAuth } = await startTestAdminServer(
      {
        nowMs: () => fixedNow,
      },
    );

    // Untracked known user in thread_store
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

    // Tracked user in warning state
    karmaStore.adjustUser(
      { userId: 202_002, score: 25, senderName: "Bob", note: "seed warning" },
      DEFAULT_KARMA_POLICY,
      fixedNow - 10_000,
    );

    // Blocked user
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

    const stateRes = await fetch(`${handle.url}/api/state`, {
      headers: { Authorization: ownerAuth },
    });
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as AdminStateResponse;
    expect(state.karmaSummary).toEqual({
      trackedCount: 2,
      warningCount: 1,
      cooldownCount: 0,
      blockedCount: 1,
    });

    // GET /api/karma
    const listRes = await fetch(`${handle.url}/api/karma`, {
      headers: { Authorization: ownerAuth },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as AdminKarmaListResponse;
    expect(listBody.summary).toEqual(state.karmaSummary);
    expect(listBody.users.map((u) => u.userId)).toEqual([303_003, 202_002]);

    // Invalid userId checks
    for (const badId of ["0", "-5", "abc", "1.5"]) {
      const badRes = await fetch(`${handle.url}/api/karma/users/${badId}`, {
        headers: { Authorization: ownerAuth },
      });
      expect(badRes.status).toBe(400);
    }

    // Untracked known user gets fallbackSenderName
    const untrackedRes = await fetch(`${handle.url}/api/karma/users/101001`, {
      headers: { Authorization: ownerAuth },
    });
    expect(untrackedRes.status).toBe(200);
    const untrackedBody =
      (await untrackedRes.json()) as AdminKarmaUserDetailResponse;
    expect(untrackedBody.tracked).toBe(false);
    expect(untrackedBody.user.userId).toBe(101_001);
    expect(untrackedBody.user.senderName).toBe("Alice");
    expect(untrackedBody.user.score).toBe(100);
    expect(untrackedBody.events).toEqual([]);

    // POST /adjust validation errors
    const invalidAdjustPayloads: unknown[] = [
      {},
      { unblock: false },
      { delta: 5, score: 50 },
      { score: -1 },
      { score: 101 },
      { delta: 101 },
      { delta: -101 },
      { unblock: "yes" },
      { score: 50, note: "x".repeat(201) },
    ];
    for (const payload of invalidAdjustPayloads) {
      const badAdj = await fetch(
        `${handle.url}/api/karma/users/202002/adjust`,
        {
          method: "POST",
          headers: {
            Authorization: ownerAuth,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        },
      );
      expect(badAdj.status).toBe(400);
    }

    // Adjust by delta (+20 -> 45, normal)
    const deltaRes = await fetch(
      `${handle.url}/api/karma/users/202002/adjust`,
      {
        method: "POST",
        headers: {
          Authorization: ownerAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ delta: 20, note: "good behavior" }),
      },
    );
    expect(deltaRes.status).toBe(200);
    const deltaBody = (await deltaRes.json()) as AdminKarmaUserDetailResponse;
    expect(deltaBody.tracked).toBe(true);
    expect(deltaBody.user.score).toBe(45);
    expect(deltaBody.user.status).toBe("normal");
    expect(deltaBody.summary.warningCount).toBe(0);

    // Adjust by explicit score (10 -> cooldown)
    const scoreRes = await fetch(
      `${handle.url}/api/karma/users/202002/adjust`,
      {
        method: "POST",
        headers: {
          Authorization: ownerAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ score: 10, note: "manual penalty" }),
      },
    );
    expect(scoreRes.status).toBe(200);
    const scoreBody = (await scoreRes.json()) as AdminKarmaUserDetailResponse;
    expect(scoreBody.user.score).toBe(10);
    expect(scoreBody.user.status).toBe("cooldown");

    // Unblock blocked user 303003 -> probationScore (40)
    const unblockRes = await fetch(
      `${handle.url}/api/karma/users/303003/adjust`,
      {
        method: "POST",
        headers: {
          Authorization: ownerAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ unblock: true, note: "appeal accepted" }),
      },
    );
    expect(unblockRes.status).toBe(200);
    const unblockBody =
      (await unblockRes.json()) as AdminKarmaUserDetailResponse;
    expect(unblockBody.user.status).toBe("normal");
    expect(unblockBody.user.score).toBe(DEFAULT_KARMA_POLICY.probationScore);
    expect(unblockBody.summary.blockedCount).toBe(0);

    // Reset user (supports empty body and note body, rejects >200 char note)
    const badResetRes = await fetch(
      `${handle.url}/api/karma/users/202002/reset`,
      {
        method: "POST",
        headers: {
          Authorization: ownerAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ note: "n".repeat(201) }),
      },
    );
    expect(badResetRes.status).toBe(400);

    const emptyResetRes = await fetch(
      `${handle.url}/api/karma/users/202002/reset`,
      {
        method: "POST",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(emptyResetRes.status).toBe(200);
    const emptyResetBody =
      (await emptyResetRes.json()) as AdminKarmaUserDetailResponse;
    expect(emptyResetBody.user.score).toBe(100);
    expect(emptyResetBody.user.strikeCount).toBe(0);
    expect(emptyResetBody.events[0]?.kind).toBe("admin_reset");
  });

  test("serves GET /api/karma/models with refresh flag and validates karmaModel on PATCH /api/settings", async () => {
    const refreshCalls: boolean[] = [];
    let catalogAvailable = true;
    const { handle, settingsStore, ownerAuth } = await startTestAdminServer({
      decisionModelCatalog: {
        async getCatalog(opts) {
          refreshCalls.push(Boolean(opts?.forceRefresh));
          if (!catalogAvailable) {
            return {
              models: [],
              idSet: new Set<string>(),
              available: false,
              cachedAt: null,
            };
          }
          return {
            models: [...DEFAULT_TEST_DECISION_MODELS],
            idSet: new Set(DEFAULT_TEST_DECISION_MODELS.map((m) => m.id)),
            available: true,
            cachedAt: NOW_SEC * 1000,
          };
        },
      },
    });

    const modelsRes = await fetch(`${handle.url}/api/karma/models`, {
      headers: { Authorization: ownerAuth },
    });
    expect(modelsRes.status).toBe(200);
    const modelsBody = (await modelsRes.json()) as AdminModelsResponse;
    expect(modelsBody.available).toBe(true);
    expect(modelsBody.models).toEqual(DEFAULT_TEST_DECISION_MODELS);

    const refreshRes = await fetch(`${handle.url}/api/karma/models?refresh=1`, {
      headers: { Authorization: ownerAuth },
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshCalls).toEqual([false, true]);

    // Rejects unknown karmaModel when decision catalog is available
    const initialKarmaModel = settingsStore.get().karmaModel;
    const badKarmaModelRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ karmaModel: "unknown/decision-model" }),
    });
    expect(badKarmaModelRes.status).toBe(400);
    const badKarmaBody = (await badKarmaModelRes.json()) as {
      code?: string;
      fieldErrors?: Record<string, string>;
    };
    expect(badKarmaBody.code).toBe("validation_error");
    expect(badKarmaBody.fieldErrors?.karmaModel).toBe(
      "Unknown OpenRouter model ID.",
    );
    expect(settingsStore.get().karmaModel).toBe(initialKarmaModel);

    // Accepts known karmaModel
    const goodKarmaModelRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ karmaModel: "typesafe/jev-1.16" }),
    });
    expect(goodKarmaModelRes.status).toBe(200);
    expect(settingsStore.get().karmaModel).toBe("typesafe/jev-1.16");

    // Falls back to syntax validation when decision catalog is unavailable
    catalogAvailable = false;
    const fallbackRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ karmaModel: "custom/fallback-decision" }),
    });
    expect(fallbackRes.status).toBe(200);
    expect(settingsStore.get().karmaModel).toBe("custom/fallback-decision");
  });

  test("manages MCP servers (CRUD + test) without leaking secrets, surfaces toolsSummary, and cancels reminders", async () => {
    const SECRET_VALUE = "Bearer super-secret-mcp-token-9876";
    let customTestResult: "ok" | "error" = "ok";

    const { handle, mcpStore, reminderStore, ownerAuth } =
      await startTestAdminServer({
        nowMs: () => NOW_SEC * 1000,
        testMcpServer: async (serverId) => {
          const existing = mcpStore!.getById(serverId);
          if (!existing) {
            return null;
          }
          if (customTestResult === "ok") {
            return mcpStore!.recordDiscoveryResult(serverId, {
              ok: true,
              tools: [
                { name: "search_docs", description: "Search documentation" },
                { name: "list_issues", description: "List issues" },
              ],
            });
          }
          return mcpStore!.recordDiscoveryResult(serverId, {
            ok: false,
            error: "Remote host refused connection",
          });
        },
      });

    // Initially empty list
    const list0 = await fetch(`${handle.url}/api/mcp/servers`, {
      headers: { Authorization: ownerAuth },
    });
    expect(list0.status).toBe(200);
    expect(await list0.json()).toEqual({ servers: [] });

    // Validation errors on create return 400 + validation_error + fieldErrors
    const badCreate = await fetch(`${handle.url}/api/mcp/servers`, {
      method: "POST",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Bad Server",
        url: "ftp://invalid.example.com",
      }),
    });
    expect(badCreate.status).toBe(400);
    const badCreateBody = (await badCreate.json()) as {
      code?: string;
      fieldErrors?: Record<string, string>;
    };
    expect(badCreateBody.code).toBe("validation_error");
    expect(badCreateBody.fieldErrors?.url).toBeDefined();

    // Create MCP server with secret auth header
    const createRes = await fetch(`${handle.url}/api/mcp/servers`, {
      method: "POST",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "GitHub Docs",
        url: "https://mcp.github.example/v1",
        authHeaderName: "Authorization",
        authHeaderValue: SECRET_VALUE,
        toolAccessMode: "allowlist",
        toolList: ["search_docs"],
      }),
    });
    expect(createRes.status).toBe(201);
    const createText = await createRes.text();
    expect(createText).not.toContain(SECRET_VALUE);
    const created = (JSON.parse(createText) as AdminMcpServerResponse).server;
    expect(created.name).toBe("GitHub Docs");
    expect(created.authHeaderName).toBe("Authorization");
    expect(created.hasAuthHeader).toBe(true);
    expect(created.authHeaderMasked).toBe("••••9876");
    expect("authHeaderValue" in created).toBe(false);

    // GET list never leaks secret
    const list1 = await fetch(`${handle.url}/api/mcp/servers`, {
      headers: { Authorization: ownerAuth },
    });
    const list1Text = await list1.text();
    expect(list1Text).not.toContain(SECRET_VALUE);
    const list1Body = JSON.parse(list1Text) as AdminMcpServersResponse;
    expect(list1Body.servers).toHaveLength(1);

    // POST /test records discovered tools & computes activeToolCount using allowlist
    const testOkRes = await fetch(
      `${handle.url}/api/mcp/servers/${encodeURIComponent(created.id)}/test`,
      {
        method: "POST",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(testOkRes.status).toBe(200);
    const testOkText = await testOkRes.text();
    expect(testOkText).not.toContain(SECRET_VALUE);
    const testedOk = (JSON.parse(testOkText) as AdminMcpServerResponse).server;
    expect(testedOk.lastStatus).toBe("ok");
    expect(testedOk.discoveredTools).toHaveLength(2);
    expect(testedOk.activeToolCount).toBe(1);

    // PATCH preserves secret when authHeaderValue omitted, updates name & mode
    const patchRes = await fetch(
      `${handle.url}/api/mcp/servers/${encodeURIComponent(created.id)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: ownerAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "GitHub Docs Pro",
          toolAccessMode: "all",
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patchText = await patchRes.text();
    expect(patchText).not.toContain(SECRET_VALUE);
    const patched = (JSON.parse(patchText) as AdminMcpServerResponse).server;
    expect(patched.name).toBe("GitHub Docs Pro");
    expect(patched.hasAuthHeader).toBe(true);
    expect(patched.authHeaderMasked).toBe("••••9876");
    expect(patched.activeToolCount).toBe(2);

    // Test failure returns 200 with lastStatus === "error" and lastError
    customTestResult = "error";
    const testErrRes = await fetch(
      `${handle.url}/api/mcp/servers/${encodeURIComponent(created.id)}/test`,
      {
        method: "POST",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(testErrRes.status).toBe(200);
    const testedErr = ((await testErrRes.json()) as AdminMcpServerResponse)
      .server;
    expect(testedErr.lastStatus).toBe("error");
    expect(testedErr.lastError).toBe("Remote host refused connection");

    // Seed a reminder and verify /api/state toolsSummary + /api/reminders + cancel
    const reminder = reminderStore!.create({
      threadKey: "-1001",
      chatId: -1001,
      createdByName: "Alice",
      message: "Check deployment health",
      dueAt: NOW_SEC * 1000 + 3_600_000,
    });

    const stateRes = await fetch(`${handle.url}/api/state`, {
      headers: { Authorization: ownerAuth },
    });
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as AdminStateResponse;
    expect(state.toolsSummary).toEqual({
      enabled: true,
      activeBuiltinCount: 3,
      mcpServerCount: 1,
      activeMcpServerCount: 1,
      activeMcpToolCount: 2,
      mcpErrorCount: 1,
      pendingReminderCount: 1,
    });

    const remindersRes = await fetch(`${handle.url}/api/reminders`, {
      headers: { Authorization: ownerAuth },
    });
    expect(remindersRes.status).toBe(200);
    const remindersBody = (await remindersRes.json()) as AdminRemindersResponse;
    expect(remindersBody.reminders).toHaveLength(1);
    expect(remindersBody.reminders[0]?.message).toBe("Check deployment health");

    const cancelRes = await fetch(
      `${handle.url}/api/reminders/${reminder.id}`,
      {
        method: "DELETE",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ cancelled: true });

    // Cancelling again returns 404
    const cancelAgain = await fetch(
      `${handle.url}/api/reminders/${reminder.id}`,
      {
        method: "DELETE",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(cancelAgain.status).toBe(404);

    // Invalid reminder ID returns 400
    const badReminderId = await fetch(`${handle.url}/api/reminders/abc`, {
      method: "DELETE",
      headers: { Authorization: ownerAuth },
    });
    expect(badReminderId.status).toBe(400);

    // Delete MCP server & verify 404 on repeat
    const deleteRes = await fetch(
      `${handle.url}/api/mcp/servers/${encodeURIComponent(created.id)}`,
      {
        method: "DELETE",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true });

    const deleteAgain = await fetch(
      `${handle.url}/api/mcp/servers/${encodeURIComponent(created.id)}`,
      {
        method: "DELETE",
        headers: { Authorization: ownerAuth },
      },
    );
    expect(deleteAgain.status).toBe(404);
  });

  test("handles omitted mcpStore and reminderStore gracefully", async () => {
    const { handle, ownerAuth } = await startTestAdminServer({
      withToolsStores: false,
    });

    const mcpList = await fetch(`${handle.url}/api/mcp/servers`, {
      headers: { Authorization: ownerAuth },
    });
    expect(mcpList.status).toBe(200);
    expect(await mcpList.json()).toEqual({ servers: [] });

    const mcpCreate = await fetch(`${handle.url}/api/mcp/servers`, {
      method: "POST",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Test", url: "https://mcp.example/v1" }),
    });
    expect(mcpCreate.status).toBe(503);

    const remList = await fetch(`${handle.url}/api/reminders`, {
      headers: { Authorization: ownerAuth },
    });
    expect(remList.status).toBe(200);
    expect(await remList.json()).toEqual({ reminders: [] });

    const remCancel = await fetch(`${handle.url}/api/reminders/1`, {
      method: "DELETE",
      headers: { Authorization: ownerAuth },
    });
    expect(remCancel.status).toBe(503);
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

    const { handle, settingsStore, ownerAuth } = await startTestAdminServer({
      loadOpenRouterModels: async () => generalModels,
      transcriptionModelCatalog: {
        async getCatalog(opts) {
          refreshCalls.push(Boolean(opts?.forceRefresh));
          if (!transcriptionCatalogAvailable) {
            return {
              models: [],
              idSet: new Set<string>(),
              available: false,
              cachedAt: null,
            };
          }
          return {
            models: sttModels,
            idSet: new Set(sttModels.map((m) => m.id)),
            available: true,
            cachedAt: NOW_SEC * 1000,
          };
        },
      },
    });

    const res = await fetch(`${handle.url}/api/models/transcription`, {
      headers: { Authorization: ownerAuth },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AdminModelsResponse;
    expect(body.available).toBe(true);
    expect(body.models).toEqual(sttModels);

    const refreshRes = await fetch(
      `${handle.url}/api/models/transcription?refresh=1`,
      { headers: { Authorization: ownerAuth } },
    );
    expect(refreshRes.status).toBe(200);
    expect(refreshCalls).toEqual([false, true]);

    // Rejects unknown transcriptionModel when both catalogs are available
    const badRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ transcriptionModel: "unknown/audio-model" }),
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as {
      fieldErrors?: Record<string, string>;
    };
    expect(badBody.fieldErrors?.transcriptionModel).toBe(
      "Unknown OpenRouter model ID.",
    );

    // Accepts dedicated STT model + audioEnabled + passiveAudioLookbackCount
    const sttRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        audioEnabled: false,
        transcriptionModel: "openai/gpt-4o-mini-transcribe",
        passiveAudioLookbackCount: 4,
      }),
    });
    expect(sttRes.status).toBe(200);
    expect(settingsStore.get().audioEnabled).toBe(false);
    expect(settingsStore.get().transcriptionModel).toBe(
      "openai/gpt-4o-mini-transcribe",
    );
    expect(settingsStore.get().passiveAudioLookbackCount).toBe(4);

    // Accepts audio-capable general catalog model
    const llmRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        transcriptionModel: "google/gemini-3.1-flash-lite",
      }),
    });
    expect(llmRes.status).toBe(200);
    expect(settingsStore.get().transcriptionModel).toBe(
      "google/gemini-3.1-flash-lite",
    );

    // Falls back to syntax validation when transcription catalog is unavailable
    transcriptionCatalogAvailable = false;
    const fallbackRes = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        transcriptionModel: "custom/fallback-stt-model",
      }),
    });
    expect(fallbackRes.status).toBe(200);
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

    const { handle, proactiveStore, ownerAuth, otherUserAuth } =
      await startTestAdminServer({
        nowMs: () => now,
        proactiveTriggerClient,
      });

    // Unauthenticated & non-owner rejected
    const unauth = await fetch(`${handle.url}/api/proactive/triggers`);
    expect(unauth.status).toBe(401);

    const forbidden = await fetch(`${handle.url}/api/proactive/triggers`, {
      headers: { Authorization: otherUserAuth },
    });
    expect(forbidden.status).toBe(403);

    // Seed trigger records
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

    // GET /api/state includes proactiveSummary
    const stateRes = await fetch(`${handle.url}/api/state`, {
      headers: { Authorization: ownerAuth },
    });
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as AdminStateResponse;
    expect(state.proactiveSummary).toEqual({
      configured: true,
      totalEvaluated: 3,
      triggeredCount: 1,
      errorCount: 1,
      lastEvaluatedAt: now,
      byAction: {
        react: 0,
        reply_world: 1,
        reply_memory: 0,
        reply_social: 0,
      },
    });

    // GET /api/proactive/triggers with filters
    const allRes = await fetch(`${handle.url}/api/proactive/triggers`, {
      headers: { Authorization: ownerAuth },
    });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as AdminProactiveTriggersResponse;
    expect(allBody.configured).toBe(true);
    expect(allBody.health).toEqual({
      configured: true,
      available: true,
      variant: "tiny-v1",
      latencyMs: 7,
      error: null,
    });
    expect(allBody.triggers.map((t) => t.telegramMessageId)).toEqual([3, 2, 1]);

    const triggeredRes = await fetch(
      `${handle.url}/api/proactive/triggers?triggeredOnly=1&limit=10`,
      { headers: { Authorization: ownerAuth } },
    );
    const triggeredBody =
      (await triggeredRes.json()) as AdminProactiveTriggersResponse;
    expect(triggeredBody.triggers.map((t) => t.telegramMessageId)).toEqual([
      3, 2,
    ]);

    const threadRes = await fetch(
      `${handle.url}/api/proactive/triggers?threadKey=-1001&limit=1`,
      { headers: { Authorization: ownerAuth } },
    );
    const threadBody =
      (await threadRes.json()) as AdminProactiveTriggersResponse;
    expect(threadBody.triggers.map((t) => t.telegramMessageId)).toEqual([2]);

    // PATCH /api/settings validates proactive keys
    const badPatch = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        proactiveMode: "active",
        proactiveReactThreshold: 3,
      }),
    });
    expect(badPatch.status).toBe(400);
    const badPatchBody = (await badPatch.json()) as {
      fieldErrors?: Record<string, string>;
    };
    expect(badPatchBody.fieldErrors?.proactiveMode).toBeDefined();
    expect(badPatchBody.fieldErrors?.proactiveReactThreshold).toBeDefined();

    const goodPatch = await fetch(`${handle.url}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: ownerAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        proactiveMode: "shadow",
        proactiveSocialThreshold: 42,
        proactiveLogSilent: true,
      }),
    });
    expect(goodPatch.status).toBe(200);
    const goodPatchBody = (await goodPatch.json()) as AdminSettingsResponse;
    expect(goodPatchBody.settings.proactiveMode).toBe("shadow");
    expect(goodPatchBody.settings.proactiveSocialThreshold).toBe(42);
    expect(goodPatchBody.settings.proactiveLogSilent).toBe(true);

    // DELETE /api/proactive/triggers clears log
    const clearRes = await fetch(`${handle.url}/api/proactive/triggers`, {
      method: "DELETE",
      headers: { Authorization: ownerAuth },
    });
    expect(clearRes.status).toBe(200);
    const clearBody =
      (await clearRes.json()) as AdminClearProactiveTriggersResponse;
    expect(clearBody.cleared).toBe(3);
    expect(clearBody.summary.totalEvaluated).toBe(0);
    expect(clearBody.summary.configured).toBe(true);
  });

  test("handles omitted proactiveStore and proactiveTriggerClient gracefully", async () => {
    const { handle, ownerAuth } = await startTestAdminServer({
      withProactiveStore: false,
    });

    const stateRes = await fetch(`${handle.url}/api/state`, {
      headers: { Authorization: ownerAuth },
    });
    const state = (await stateRes.json()) as AdminStateResponse;
    expect(state.proactiveSummary).toEqual({
      configured: false,
      totalEvaluated: 0,
      triggeredCount: 0,
      errorCount: 0,
      lastEvaluatedAt: null,
      byAction: {
        react: 0,
        reply_world: 0,
        reply_memory: 0,
        reply_social: 0,
      },
    });

    const listRes = await fetch(`${handle.url}/api/proactive/triggers`, {
      headers: { Authorization: ownerAuth },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as AdminProactiveTriggersResponse;
    expect(listBody.configured).toBe(false);
    expect(listBody.health).toEqual({
      configured: false,
      available: false,
      variant: null,
      latencyMs: null,
      error: null,
    });
    expect(listBody.triggers).toEqual([]);

    const clearRes = await fetch(`${handle.url}/api/proactive/triggers`, {
      method: "DELETE",
      headers: { Authorization: ownerAuth },
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({
      cleared: 0,
      summary: {
        configured: false,
        totalEvaluated: 0,
        triggeredCount: 0,
        errorCount: 0,
        lastEvaluatedAt: null,
        byAction: {
          react: 0,
          reply_world: 0,
          reply_memory: 0,
          reply_social: 0,
        },
      },
    });
  });
});
