import { afterEach, describe, expect, test } from "bun:test";
import type { Agent } from "../agent.ts";
import { createThreadLockRunner } from "../bot.ts";
import { ChatThreadStore } from "../thread-store.ts";
import { signInitData } from "./auth.test.ts";
import { type AdminServerHandle, createAdminServer } from "./server.ts";
import {
  resolveThreadStoreBudgets,
  RuntimeSettingsStore,
} from "./settings-store.ts";
import type {
  AdminClearThreadResponse,
  AdminCompactThreadResponse,
  AdminReapplyGroupSettingsResponse,
  AdminSettingsResponse,
  AdminStateResponse,
  AdminThreadDetailResponse,
} from "./types.ts";

const BOT_TOKEN = "123456:SECRET_TEST_TOKEN_DO_NOT_LEAK";
const OWNER_ID = 777_001;
const NOW_SEC = 1_750_000_000;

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
});
