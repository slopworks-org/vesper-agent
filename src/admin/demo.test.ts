import { afterEach, describe, expect, test } from "bun:test";
import {
  DEMO_OPENROUTER_DECISION_MODELS,
  DEMO_OPENROUTER_ENDPOINTS,
  DEMO_OPENROUTER_MODELS,
  DEMO_PRIMARY_THREAD_KEY,
  type DemoAdminServerHandle,
  startDemoAdminServer,
} from "./demo.ts";
import type {
  AdminKarmaListResponse,
  AdminKarmaUserDetailResponse,
  AdminModelEndpointsResponse,
  AdminModelsResponse,
} from "./types.ts";

let demoHandle: DemoAdminServerHandle | undefined;

afterEach(async () => {
  await demoHandle?.stop();
  demoHandle = undefined;
});

describe("startDemoAdminServer", () => {
  test("serves demo HTML with local Telegram shim and seeded realistic threads/settings", async () => {
    demoHandle = await startDemoAdminServer({ port: 0 });
    const baseUrl = demoHandle.server.url;

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("./assets/demo-shim.js");
    expect(html).not.toContain("https://telegram.org/js/telegram-web-app.js");

    const shimRes = await fetch(`${baseUrl}/assets/demo-shim.js`);
    expect(shimRes.status).toBe(200);
    const shim = await shimRes.text();
    expect(shim).toContain("window.Telegram");
    expect(shim).toContain("initData");
    expect(shim).toContain("BackButton");
    expect(shim).not.toContain("tg-fallback-save");
    expect(shim).not.toContain("syncDemoMainBtn");

    const initDataMatch = /initData:\s*"([^"]+)"/.exec(shim);
    expect(initDataMatch).not.toBeNull();
    const demoInitData = initDataMatch![1]!;

    const stateRes = await fetch(`${baseUrl}/api/state`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      threads: Array<{ threadKey: string; isAllowed: boolean }>;
      knownUsers: Array<{
        userId: number;
        senderName: string | null;
        lastSeenAt: number;
      }>;
      settings: {
        allowedChatIds: number[];
        allowedUserIds: number[];
      };
      overriddenKeys: string[];
      karmaSummary: {
        trackedCount: number;
        warningCount: number;
        cooldownCount: number;
        blockedCount: number;
      };
    };
    expect(state.threads.length).toBe(4);
    expect(
      state.threads.some((t) => t.threadKey === DEMO_PRIMARY_THREAD_KEY),
    ).toBe(true);
    expect(state.threads.some((t) => !t.isAllowed)).toBe(true);
    expect(state.knownUsers.length).toBe(5);
    expect(state.settings.allowedUserIds.length).toBeGreaterThan(0);
    expect(
      state.knownUsers.some(
        (u) => !state.settings.allowedUserIds.includes(u.userId),
      ),
    ).toBe(true);
    expect(state.overriddenKeys).toContain("allowedUserIds");
    expect(state.overriddenKeys.length).toBeGreaterThan(0);
    expect(state.karmaSummary).toEqual({
      trackedCount: 4,
      warningCount: 1,
      cooldownCount: 1,
      blockedCount: 1,
    });

    const karmaListRes = await fetch(`${baseUrl}/api/karma`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(karmaListRes.status).toBe(200);
    const karmaList = (await karmaListRes.json()) as AdminKarmaListResponse;
    expect(karmaList.summary).toEqual(state.karmaSummary);
    expect(karmaList.users.map((u) => u.status)).toEqual([
      "blocked",
      "cooldown",
      "warning",
      "normal",
    ]);

    const blockedUser = karmaList.users[0]!;
    const karmaDetailRes = await fetch(
      `${baseUrl}/api/karma/users/${blockedUser.userId}`,
      { headers: { Authorization: `tma ${demoInitData}` } },
    );
    expect(karmaDetailRes.status).toBe(200);
    const karmaDetail =
      (await karmaDetailRes.json()) as AdminKarmaUserDetailResponse;
    expect(karmaDetail.tracked).toBe(true);
    expect(karmaDetail.events.some((e) => e.kind === "cliff")).toBe(true);

    const decisionModelsRes = await fetch(`${baseUrl}/api/karma/models`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(decisionModelsRes.status).toBe(200);
    const decisionModelsBody =
      (await decisionModelsRes.json()) as AdminModelsResponse;
    expect(decisionModelsBody.available).toBe(true);
    expect(decisionModelsBody.models).toEqual([
      ...DEMO_OPENROUTER_DECISION_MODELS,
    ]);

    const detailRes = await fetch(
      `${baseUrl}/api/threads/${encodeURIComponent(DEMO_PRIMARY_THREAD_KEY)}`,
      { headers: { Authorization: `tma ${demoInitData}` } },
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      thread: {
        activeArchive: { content: string } | null;
        activeEpisodes: unknown[];
      };
    };
    expect(detail.thread.activeArchive).not.toBeNull();
    expect(detail.thread.activeEpisodes.length).toBeGreaterThan(0);

    const modelsRes = await fetch(`${baseUrl}/api/models`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsBody = (await modelsRes.json()) as AdminModelsResponse;
    expect(modelsBody.available).toBe(true);
    expect(modelsBody.models.length).toBe(DEMO_OPENROUTER_MODELS.length);
    expect(
      modelsBody.models.some((m) => m.id === "deepseek/deepseek-v4.1-flash"),
    ).toBe(true);

    const badModelRes = await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: {
        Authorization: `tma ${demoInitData}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "unknown/not-in-demo-catalog" }),
    });
    expect(badModelRes.status).toBe(400);
    const badModelBody = (await badModelRes.json()) as {
      fieldErrors?: Record<string, string>;
    };
    expect(badModelBody.fieldErrors?.model).toBe(
      "Unknown OpenRouter model ID.",
    );

    const endpointsRes = await fetch(
      `${baseUrl}/api/models/endpoints?model=${encodeURIComponent("deepseek/deepseek-v4.1-flash")}`,
      { headers: { Authorization: `tma ${demoInitData}` } },
    );
    expect(endpointsRes.status).toBe(200);
    const endpointsBody =
      (await endpointsRes.json()) as AdminModelEndpointsResponse;
    expect(endpointsBody.available).toBe(true);
    expect(endpointsBody.endpoints.length).toBe(
      DEMO_OPENROUTER_ENDPOINTS["deepseek/deepseek-v4.1-flash"]!.length,
    );
    expect(endpointsBody.endpoints[0]?.tag).toBe("modelrun/fp8");
  });

  test("supports empty mode with zero threads, zero known users, and empty allowlists", async () => {
    demoHandle = await startDemoAdminServer({ port: 0, empty: true });
    const baseUrl = demoHandle.server.url;

    const shimRes = await fetch(`${baseUrl}/assets/demo-shim.js`);
    expect(shimRes.status).toBe(200);
    const shim = await shimRes.text();
    const initDataMatch = /initData:\s*"([^"]+)"/.exec(shim);
    expect(initDataMatch).not.toBeNull();
    const demoInitData = initDataMatch![1]!;

    const stateRes = await fetch(`${baseUrl}/api/state`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      threads: unknown[];
      knownUsers: unknown[];
      settings: {
        allowedChatIds: number[];
        allowedUserIds: number[];
      };
      overriddenKeys: string[];
      karmaSummary: {
        trackedCount: number;
        warningCount: number;
        cooldownCount: number;
        blockedCount: number;
      };
    };
    expect(state.threads).toEqual([]);
    expect(state.knownUsers).toEqual([]);
    expect(state.settings.allowedChatIds).toEqual([]);
    expect(state.settings.allowedUserIds).toEqual([]);
    expect(state.overriddenKeys).toEqual([]);
    expect(state.karmaSummary).toEqual({
      trackedCount: 0,
      warningCount: 0,
      cooldownCount: 0,
      blockedCount: 0,
    });

    const emptyKarmaRes = await fetch(`${baseUrl}/api/karma`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(emptyKarmaRes.status).toBe(200);
    expect(await emptyKarmaRes.json()).toEqual({
      summary: {
        trackedCount: 0,
        warningCount: 0,
        cooldownCount: 0,
        blockedCount: 0,
      },
      users: [],
    });
  });
});
