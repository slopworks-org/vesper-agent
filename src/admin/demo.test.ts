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
  AdminProactiveTriggersResponse,
  AdminRemindersResponse,
  AdminStateResponse,
} from "./types.ts";

let demoHandle: DemoAdminServerHandle | undefined;

afterEach(async () => {
  await demoHandle?.stop();
  demoHandle = undefined;
});

async function startDemoClient(empty = false) {
  demoHandle = await startDemoAdminServer({ port: 0, empty });
  const baseUrl = demoHandle.server.url;
  const shimRes = await fetch(`${baseUrl}/assets/demo-shim.js`);
  expect(shimRes.status).toBe(200);
  const shim = await shimRes.text();
  const initDataMatch = /initData:\s*"([^"]+)"/.exec(shim);
  expect(initDataMatch).not.toBeNull();
  const auth = `tma ${initDataMatch![1]!}`;

  const getJson = async <T>(
    path: string,
    opts?: { method?: string; body?: unknown },
  ): Promise<{ status: number; body: T; text: string }> => {
    const headers: Record<string, string> = { Authorization: auth };
    if (opts?.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts?.method ?? "GET",
      headers,
      ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) as T, text };
  };

  return { baseUrl, shim, getJson };
}

describe("startDemoAdminServer", () => {
  test("serves demo HTML with local Telegram shim and seeded realistic threads/settings", async () => {
    const { baseUrl, shim, getJson } = await startDemoClient();

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("./assets/demo-shim.js");
    expect(html).not.toContain("https://telegram.org/js/telegram-web-app.js");

    expect(shim).toContain("window.Telegram");
    expect(shim).toContain("initData");
    expect(shim).toContain("BackButton");
    expect(shim).not.toContain("tg-fallback-save");
    expect(shim).not.toContain("syncDemoMainBtn");

    const { status: stateStatus, body: state } =
      await getJson<AdminStateResponse>("/api/state");
    expect(stateStatus).toBe(200);
    expect(state.threads.length).toBe(6);
    expect(
      state.threads.some((t) => t.threadKey === DEMO_PRIMARY_THREAD_KEY),
    ).toBe(true);
    expect(state.status.bot.supportsGuestQueries).toBe(true);
    expect(state.settings.guestModeEnabled).toBe(true);
    const guestDmThread = state.threads.find(
      (t) => t.isGuest && t.guestScope === "dm",
    );
    const guestGroupThread = state.threads.find(
      (t) => t.isGuest && t.guestScope === "group",
    );
    expect(guestDmThread).toMatchObject({
      chatTitle: "Maya & Liam",
      isAllowed: true,
      activeEpisodeCount: 1,
    });
    expect(guestGroupThread).toMatchObject({
      chatTitle: "External Partners",
      isAllowed: true,
    });
    // Unlisted chat (-1002145980399) is always blocked when allowedChatIds is non-empty
    expect(state.threads.some((t) => !t.isAllowed)).toBe(true);
    expect(state.knownUsers.length).toBe(5);
    expect(state.settings.allowedUserIds.length).toBeGreaterThan(0);
    expect(state.settings.chatAccessRules).toEqual({
      "-1002145980112": { mode: "all" },
      "-1002145980205": { mode: "allowlist", userIds: [201_100_004] },
    });
    expect(
      state.knownUsers.some(
        (u) => !state.settings.allowedUserIds.includes(u.userId),
      ),
    ).toBe(true);
    expect(state.overriddenKeys).toContain("allowedUserIds");
    expect(state.overriddenKeys).toContain("chatAccessRules");
    expect(state.overriddenKeys.length).toBeGreaterThan(0);
    expect(state.karmaSummary).toEqual({
      trackedCount: 4,
      warningCount: 1,
      cooldownCount: 1,
      blockedCount: 1,
    });

    const karmaList = await getJson<AdminKarmaListResponse>("/api/karma");
    expect(karmaList.status).toBe(200);
    expect(karmaList.body.summary).toEqual(state.karmaSummary);
    expect(karmaList.body.users.map((u) => u.status)).toEqual([
      "blocked",
      "cooldown",
      "warning",
      "normal",
    ]);

    const karmaDetail = await getJson<AdminKarmaUserDetailResponse>(
      `/api/karma/users/${karmaList.body.users[0]!.userId}`,
    );
    expect(karmaDetail.status).toBe(200);
    expect(karmaDetail.body.tracked).toBe(true);
    expect(karmaDetail.body.events.some((e) => e.kind === "cliff")).toBe(true);

    const decisionModels =
      await getJson<AdminModelsResponse>("/api/karma/models");
    expect(decisionModels.status).toBe(200);
    expect(decisionModels.body.available).toBe(true);
    expect(decisionModels.body.models).toEqual([
      ...DEMO_OPENROUTER_DECISION_MODELS,
    ]);

    const transcriptionModels = await getJson<AdminModelsResponse>(
      "/api/models/transcription",
    );
    expect(transcriptionModels.status).toBe(200);
    expect(transcriptionModels.body.available).toBe(true);
    expect(transcriptionModels.body.models).toEqual([
      ...DEMO_OPENROUTER_TRANSCRIPTION_MODELS,
    ]);

    const detail = await getJson<{
      thread: {
        activeArchive: { content: string } | null;
        activeEpisodes: unknown[];
        recentEvents: Array<{ content: string }>;
      };
    }>(`/api/threads/${encodeURIComponent(DEMO_PRIMARY_THREAD_KEY)}`);
    expect(detail.status).toBe(200);
    expect(detail.body.thread.activeArchive).not.toBeNull();
    expect(detail.body.thread.activeEpisodes.length).toBeGreaterThan(0);
    expect(
      detail.body.thread.recentEvents.some((e) =>
        e.content.includes("[voice 0:24]:"),
      ),
    ).toBe(true);

    const models = await getJson<AdminModelsResponse>("/api/models");
    expect(models.status).toBe(200);
    expect(models.body.available).toBe(true);
    expect(models.body.models.length).toBe(DEMO_OPENROUTER_MODELS.length);
    expect(
      models.body.models.some((m) => m.id === "deepseek/deepseek-v4.1-flash"),
    ).toBe(true);

    const badModel = await getJson<{ fieldErrors?: Record<string, string> }>(
      "/api/settings",
      { method: "PATCH", body: { model: "unknown/not-in-demo-catalog" } },
    );
    expect(badModel.status).toBe(400);
    expect(badModel.body.fieldErrors?.model).toBe(
      "Unknown OpenRouter model ID.",
    );

    const endpoints = await getJson<AdminModelEndpointsResponse>(
      `/api/models/endpoints?model=${encodeURIComponent("deepseek/deepseek-v4.1-flash")}`,
    );
    expect(endpoints.status).toBe(200);
    expect(endpoints.body.available).toBe(true);
    expect(endpoints.body.endpoints.length).toBe(
      DEMO_OPENROUTER_ENDPOINTS["deepseek/deepseek-v4.1-flash"]!.length,
    );
    expect(endpoints.body.endpoints[0]?.tag).toBe("modelrun/fp8");

    expect(state.toolsSummary).toEqual({
      enabled: true,
      activeBuiltinCount: 3,
      mcpServerCount: 2,
      activeMcpServerCount: 2,
      activeMcpToolCount: 2,
      mcpErrorCount: 1,
      pendingReminderCount: 2,
    });

    const mcpList = await getJson<AdminMcpServersResponse>("/api/mcp/servers");
    expect(mcpList.status).toBe(200);
    expect(mcpList.text).not.toContain("ghp_demoSecretToken");
    expect(mcpList.body.servers).toHaveLength(2);
    const ghServer = mcpList.body.servers.find(
      (s) => s.name === "GitHub Docs",
    )!;
    const linearServer = mcpList.body.servers.find(
      (s) => s.name === "Linear Workspace",
    )!;
    expect(ghServer).toMatchObject({
      hasAuthHeader: true,
      authHeaderMasked: "••••abcd",
      activeToolCount: 2,
    });
    expect(ghServer.discoveredTools).toHaveLength(3);
    expect(linearServer.lastStatus).toBe("error");
    expect(linearServer.lastError).toBe("Connection timed out after 10000ms");

    const testedLinear = await getJson<AdminMcpServerResponse>(
      `/api/mcp/servers/${encodeURIComponent(linearServer.id)}/test`,
      { method: "POST" },
    );
    expect(testedLinear.status).toBe(200);
    expect(testedLinear.body.server.lastStatus).toBe("ok");
    expect(testedLinear.body.server.discoveredTools.length).toBeGreaterThan(0);

    const reminders = await getJson<AdminRemindersResponse>("/api/reminders");
    expect(reminders.status).toBe(200);
    expect(reminders.body.reminders).toHaveLength(2);

    expect(state.settings.proactiveMode).toBe("live");
    expect(state.proactiveSummary).toMatchObject({
      configured: true,
      totalEvaluated: 6,
      triggeredCount: 5,
      actedCount: 2,
      errorCount: 0,
      byAction: { react: 2, reply_world: 1, reply_memory: 1, reply_social: 1 },
    });

    const proactive = await getJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers",
    );
    expect(proactive.status).toBe(200);
    expect(proactive.body.configured).toBe(true);
    expect(proactive.body.health).toEqual({
      configured: true,
      available: true,
      variant: "rumodernbert-base",
      latencyMs: 38,
      error: null,
      defaultThresholds: {
        react: 0.29,
        reply_world: 0.455,
        reply_memory: 0.35,
        reply_social: 0.45,
      },
    });
    expect(proactive.body.triggers).toHaveLength(6);
    expect(proactive.body.triggers.map((t) => [t.action, t.outcome])).toEqual([
      ["reply_world", "acted"],
      ["react", "acted"],
      ["reply_social", "vetoed"],
      ["react", "cooldown"],
      ["reply_memory", "shadow"],
      ["silent", "silent"],
    ]);
    expect(proactive.body.triggers[1]?.reason).toBe("🔥");
  });

  test("supports empty mode with zero threads, zero known users, and empty allowlists", async () => {
    const { getJson } = await startDemoClient(true);

    const { status, body: state } =
      await getJson<AdminStateResponse>("/api/state");
    expect(status).toBe(200);
    expect(state.threads).toEqual([]);
    expect(state.knownUsers).toEqual([]);
    expect(state.settings.allowedChatIds).toEqual([]);
    expect(state.settings.allowedUserIds).toEqual([]);
    expect(state.settings.chatAccessRules).toEqual({});
    expect(state.overriddenKeys).toEqual([]);
    expect(state.karmaSummary).toEqual({
      trackedCount: 0,
      warningCount: 0,
      cooldownCount: 0,
      blockedCount: 0,
    });

    const emptyKarma = await getJson("/api/karma");
    expect(emptyKarma.status).toBe(200);
    expect(emptyKarma.body).toEqual({
      summary: state.karmaSummary,
      users: [],
      evaluationSummary: {
        totalCount: 0,
        gateSkippedCount: 0,
        gateSkippedRate: 0,
        escalatedCount: 0,
        localOnlyCount: 0,
        remoteOnlyCount: 0,
        sidecarFallbackCount: 0,
        remoteToxicCount: 0,
      },
    });

    const emptyMcp = await getJson("/api/mcp/servers");
    expect(emptyMcp.status).toBe(200);
    expect(emptyMcp.body).toEqual({ servers: [] });

    const emptyRem = await getJson("/api/reminders");
    expect(emptyRem.status).toBe(200);
    expect(emptyRem.body).toEqual({ reminders: [] });

    expect(state.settings.proactiveMode).toBe("off");
    expect(state.proactiveSummary).toEqual({
      configured: false,
      totalEvaluated: 0,
      triggeredCount: 0,
      actedCount: 0,
      errorCount: 0,
      lastEvaluatedAt: null,
      byAction: { react: 0, reply_world: 0, reply_memory: 0, reply_social: 0 },
    });

    const emptyProactive = await getJson<AdminProactiveTriggersResponse>(
      "/api/proactive/triggers",
    );
    expect(emptyProactive.status).toBe(200);
    expect(emptyProactive.body.configured).toBe(false);
    expect(emptyProactive.body.health).toEqual({
      configured: false,
      available: false,
      variant: null,
      latencyMs: null,
      error: null,
    });
    expect(emptyProactive.body.triggers).toEqual([]);
  });
});
