import { afterEach, describe, expect, test } from "bun:test";
import {
  DEMO_OPENROUTER_DECISION_MODELS,
  DEMO_OPENROUTER_ENDPOINTS,
  DEMO_OPENROUTER_MODELS,
  DEMO_OPENROUTER_TRANSCRIPTION_MODELS,
  DEMO_PRIMARY_THREAD_KEY,
  type DemoAdminServerHandle,
  startDemoAdminServer,
} from "./demo.ts";
import type {
  AdminKarmaListResponse,
  AdminKarmaUserDetailResponse,
  AdminMcpServerResponse,
  AdminMcpServersResponse,
  AdminModelEndpointsResponse,
  AdminModelsResponse,
  AdminProactiveSummary,
  AdminProactiveTriggersResponse,
  AdminRemindersResponse,
  AdminToolsSummary,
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
        proactiveMode: string;
      };
      overriddenKeys: string[];
      karmaSummary: {
        trackedCount: number;
        warningCount: number;
        cooldownCount: number;
        blockedCount: number;
      };
      toolsSummary?: AdminToolsSummary;
      proactiveSummary?: AdminProactiveSummary;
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

    const transcriptionModelsRes = await fetch(
      `${baseUrl}/api/models/transcription`,
      { headers: { Authorization: `tma ${demoInitData}` } },
    );
    expect(transcriptionModelsRes.status).toBe(200);
    const transcriptionModelsBody =
      (await transcriptionModelsRes.json()) as AdminModelsResponse;
    expect(transcriptionModelsBody.available).toBe(true);
    expect(transcriptionModelsBody.models).toEqual([
      ...DEMO_OPENROUTER_TRANSCRIPTION_MODELS,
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
        recentEvents: Array<{ content: string }>;
      };
    };
    expect(detail.thread.activeArchive).not.toBeNull();
    expect(detail.thread.activeEpisodes.length).toBeGreaterThan(0);
    expect(
      detail.thread.recentEvents.some((e) =>
        e.content.includes("[voice 0:24]:"),
      ),
    ).toBe(true);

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

    // Seeded toolsSummary, MCP servers, offline test endpoint, and reminders
    expect(state.toolsSummary).toEqual({
      enabled: true,
      activeBuiltinCount: 3,
      mcpServerCount: 2,
      activeMcpServerCount: 2,
      activeMcpToolCount: 2,
      mcpErrorCount: 1,
      pendingReminderCount: 2,
    });

    const mcpListRes = await fetch(`${baseUrl}/api/mcp/servers`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(mcpListRes.status).toBe(200);
    const mcpListText = await mcpListRes.text();
    expect(mcpListText).not.toContain("ghp_demoSecretToken");
    const mcpList = JSON.parse(mcpListText) as AdminMcpServersResponse;
    expect(mcpList.servers).toHaveLength(2);
    const ghServer = mcpList.servers.find((s) => s.name === "GitHub Docs")!;
    const linearServer = mcpList.servers.find(
      (s) => s.name === "Linear Workspace",
    )!;
    expect(ghServer.hasAuthHeader).toBe(true);
    expect(ghServer.authHeaderMasked).toBe("••••abcd");
    expect(ghServer.activeToolCount).toBe(2);
    expect(ghServer.discoveredTools).toHaveLength(3);
    expect(linearServer.lastStatus).toBe("error");
    expect(linearServer.lastError).toBe("Connection timed out after 10000ms");

    // Offline mock test recovers Linear Workspace to status "ok" with tools
    const testLinearRes = await fetch(
      `${baseUrl}/api/mcp/servers/${encodeURIComponent(linearServer.id)}/test`,
      {
        method: "POST",
        headers: { Authorization: `tma ${demoInitData}` },
      },
    );
    expect(testLinearRes.status).toBe(200);
    const testedLinear = (
      (await testLinearRes.json()) as AdminMcpServerResponse
    ).server;
    expect(testedLinear.lastStatus).toBe("ok");
    expect(testedLinear.discoveredTools.length).toBeGreaterThan(0);

    const remindersRes = await fetch(`${baseUrl}/api/reminders`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(remindersRes.status).toBe(200);
    const remindersBody = (await remindersRes.json()) as AdminRemindersResponse;
    expect(remindersBody.reminders).toHaveLength(2);

    // Seeded proactive mode, health, and trigger log across all 5 actions
    expect(state.settings.proactiveMode).toBe("shadow");
    expect(state.proactiveSummary).toMatchObject({
      configured: true,
      totalEvaluated: 5,
      triggeredCount: 4,
      errorCount: 0,
      byAction: {
        react: 1,
        reply_world: 1,
        reply_memory: 1,
        reply_social: 1,
      },
    });

    const proactiveRes = await fetch(`${baseUrl}/api/proactive/triggers`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(proactiveRes.status).toBe(200);
    const proactiveBody =
      (await proactiveRes.json()) as AdminProactiveTriggersResponse;
    expect(proactiveBody.configured).toBe(true);
    expect(proactiveBody.health).toEqual({
      configured: true,
      available: true,
      variant: "rumodernbert-base",
      latencyMs: 38,
      error: null,
    });
    expect(proactiveBody.triggers).toHaveLength(5);
    expect(proactiveBody.triggers.map((t) => t.action)).toEqual([
      "reply_world",
      "reply_memory",
      "react",
      "reply_social",
      "silent",
    ]);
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
        proactiveMode: string;
      };
      overriddenKeys: string[];
      karmaSummary: {
        trackedCount: number;
        warningCount: number;
        cooldownCount: number;
        blockedCount: number;
      };
      toolsSummary?: AdminToolsSummary;
      proactiveSummary?: AdminProactiveSummary;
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

    const emptyMcpRes = await fetch(`${baseUrl}/api/mcp/servers`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(emptyMcpRes.status).toBe(200);
    expect(await emptyMcpRes.json()).toEqual({ servers: [] });

    const emptyRemRes = await fetch(`${baseUrl}/api/reminders`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(emptyRemRes.status).toBe(200);
    expect(await emptyRemRes.json()).toEqual({ reminders: [] });

    expect(state.settings.proactiveMode).toBe("off");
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

    const emptyProactiveRes = await fetch(`${baseUrl}/api/proactive/triggers`, {
      headers: { Authorization: `tma ${demoInitData}` },
    });
    expect(emptyProactiveRes.status).toBe(200);
    const emptyProactiveBody =
      (await emptyProactiveRes.json()) as AdminProactiveTriggersResponse;
    expect(emptyProactiveBody.configured).toBe(false);
    expect(emptyProactiveBody.health).toEqual({
      configured: false,
      available: false,
      variant: null,
      latencyMs: null,
      error: null,
    });
    expect(emptyProactiveBody.triggers).toEqual([]);
  });
});
