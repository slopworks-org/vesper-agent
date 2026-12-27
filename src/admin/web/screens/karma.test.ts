import { describe, expect, test } from "bun:test";
import type { KarmaEventRecord, KarmaUserState } from "../../../karma-store.ts";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import {
  renderKarmaScreen,
  renderKarmaUserScreen,
  resetKarmaScreenState,
} from "./karma.ts";
import {
  createMockScreenContext,
  findSectionByHeader,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";

installMockDom(resetKarmaScreenState);

function makeKarmaUser(
  overrides: Partial<KarmaUserState> & { userId: number },
): KarmaUserState {
  return {
    senderName: null,
    score: 100,
    status: "normal",
    strikeCount: 0,
    blockedUntil: null,
    permanentlyBlocked: false,
    warningSent: false,
    lastOffenseAt: null,
    lastStrikeAt: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function createHarness(options?: {
  settings?: Partial<RuntimeSettings>;
  errors?: Record<string, string>;
  dataOverrides?: Partial<ScreenContext["data"]>;
  renderMode?: "karma" | { userId: number } | "home";
  adjustResult?: boolean;
}) {
  const adjustCalls: Array<{
    userId: number;
    body: {
      delta?: number | undefined;
      score?: number | undefined;
      unblock?: boolean | undefined;
      note?: string | undefined;
    };
  }> = [];
  const resetCalls: number[] = [];
  const loadUsersCalls: Array<boolean | undefined> = [];
  const loadDecisionModelCalls: Array<boolean | undefined> = [];
  const loadUserDetailCalls: Array<{
    userId: number;
    force?: boolean | undefined;
  }> = [];
  let root: MockElement | undefined;

  const renderFn = () => {
    const mode = options?.renderMode ?? "karma";
    if (mode === "home") {
      return renderHomeScreen(ctx) as unknown as MockElement;
    }
    if (typeof mode === "object") {
      return renderKarmaUserScreen(ctx, mode.userId) as unknown as MockElement;
    }
    return renderKarmaScreen(ctx) as unknown as MockElement;
  };

  const { ctx, navigations, updates, toasts } = createMockScreenContext({
    settings: options?.settings,
    errors: options?.errors,
    data: { karmaUsersLoaded: true, ...options?.dataOverrides },
    onRerender: () => {
      root = renderFn();
    },
    overrides: {
      loadKarmaUsers: async (force) => {
        loadUsersCalls.push(force);
      },
      loadDecisionModels: async (forceRefresh) => {
        loadDecisionModelCalls.push(forceRefresh);
      },
      loadKarmaUserDetail: async (userId, force) => {
        loadUserDetailCalls.push({ userId, force });
      },
      adjustKarmaUser: async (userId, body) => {
        adjustCalls.push({ userId, body });
        return options?.adjustResult ?? true;
      },
      resetKarmaUser: async (userId) => {
        resetCalls.push(userId);
        return true;
      },
    },
  });

  root = renderFn();
  return {
    ctx,
    getRoot: () => root!,
    navigations,
    updateDraftCalls: updates,
    adjustCalls,
    resetCalls,
    loadUsersCalls,
    loadDecisionModelCalls,
    loadUserDetailCalls,
    toasts,
  };
}

describe("renderHomeScreen Karma & Moderation row", () => {
  test("displays status summary tones and navigates to karma screen", () => {
    const offHarness = createHarness({
      renderMode: "home",
      settings: { karmaEnabled: false },
    });
    const offRow = offHarness
      .getRoot()
      .querySelectorAll(".tg-row--interactive")
      .find((row) => row.textContent.includes("Karma & Moderation"))!;
    expect(offRow.textContent).toContain("Off");
    expect(offRow.querySelector(".tg-row-value--warn")).not.toBeNull();
    offRow.click();
    expect(offHarness.navigations).toEqual([{ name: "karma" }]);

    const blockedHarness = createHarness({
      renderMode: "home",
      dataOverrides: {
        karmaSummary: {
          trackedCount: 4,
          warningCount: 1,
          cooldownCount: 1,
          blockedCount: 2,
        },
      },
    });
    const blockedRow = blockedHarness
      .getRoot()
      .querySelectorAll(".tg-row--interactive")
      .find((row) => row.textContent.includes("Karma & Moderation"))!;
    expect(blockedRow.textContent).toContain("2 blocked");
    expect(
      blockedRow.querySelector(".tg-row-value--destructive"),
    ).not.toBeNull();

    const restrictedHarness = createHarness({
      renderMode: "home",
      dataOverrides: {
        karmaSummary: {
          trackedCount: 3,
          warningCount: 1,
          cooldownCount: 2,
          blockedCount: 0,
        },
      },
    });
    const restrictedRow = restrictedHarness
      .getRoot()
      .querySelectorAll(".tg-row--interactive")
      .find((row) => row.textContent.includes("Karma & Moderation"))!;
    expect(restrictedRow.textContent).toContain("3 restricted");
    expect(restrictedRow.querySelector(".tg-row-value--warn")).not.toBeNull();

    const activeHarness = createHarness({ renderMode: "home" });
    const activeRow = activeHarness
      .getRoot()
      .querySelectorAll(".tg-row--interactive")
      .find((row) => row.textContent.includes("Karma & Moderation"))!;
    expect(activeRow.textContent).toContain("Active");
    expect(activeRow.querySelector(".tg-row-value--ok")).not.toBeNull();
  });
});

describe("renderKarmaScreen", () => {
  test("toggles karmaEnabled, refreshes decision models, and selects from decision model suggestions", () => {
    const h = createHarness({
      dataOverrides: {
        decisionModelsAvailable: true,
        decisionModels: [
          {
            id: "google/gemini-decision-2",
            name: "Gemini Decision 2",
            contextLength: 64_000,
            supportsImages: false,
          },
          {
            id: "openai/gpt-decision-mini",
            name: "GPT Decision Mini",
            contextLength: 128_000,
            supportsImages: false,
          },
        ],
      },
    });

    const evalSection = findSectionByHeader(h.getRoot(), "System & Evaluator")!;
    expect(evalSection).toBeDefined();

    // Toggle Karma System
    const toggle = evalSection.querySelector(".tg-switch-input")!;
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    toggle.dispatch("change");
    expect(h.ctx.data.draft.karmaEnabled).toBe(false);

    // Refresh decision models
    const updatedEvalSection = findSectionByHeader(
      h.getRoot(),
      "System & Evaluator",
    )!;
    updatedEvalSection.querySelector(".tg-text-btn")!.click();
    expect(h.loadDecisionModelCalls).toEqual([true]);

    // Combobox suggestions open on focus and clear button reveals all models
    const combobox = updatedEvalSection.querySelector('[role="combobox"]')!;
    combobox.focus();
    expect(updatedEvalSection.querySelectorAll('[role="option"]')).toHaveLength(
      1,
    );

    updatedEvalSection.querySelector(".tg-model-clear-btn")!.click();
    const options = updatedEvalSection.querySelectorAll('[role="option"]');
    expect(options).toHaveLength(2);
    expect(options[1]!.textContent).toContain("GPT Decision Mini");
    options[1]!.click();
    expect(h.ctx.data.draft.karmaModel).toBe("openai/gpt-decision-mini");
    expect(h.updateDraftCalls.at(-1)).toEqual({
      key: "karmaModel",
      value: "openai/gpt-decision-mini",
      save: "immediate",
    });
  });

  test("renders tracked users across statuses, refreshes users, and validates inline lookup", () => {
    const now = Date.now();
    const h = createHarness({
      dataOverrides: {
        karmaUsers: [
          makeKarmaUser({
            userId: 101,
            senderName: "PermUser",
            score: 0,
            status: "blocked",
            strikeCount: 3,
            permanentlyBlocked: true,
          }),
          makeKarmaUser({
            userId: 102,
            senderName: "TempUser",
            score: 0,
            status: "blocked",
            strikeCount: 1,
            blockedUntil: now + 5 * 86_400_000,
          }),
          makeKarmaUser({
            userId: 103,
            senderName: "CoolUser",
            score: 11.4,
            status: "cooldown",
          }),
          makeKarmaUser({
            userId: 104,
            senderName: "WarnUser",
            score: 26,
            status: "warning",
          }),
          makeKarmaUser({
            userId: 105,
            senderName: null,
            score: 96,
            status: "normal",
          }),
        ],
      },
    });

    const usersSection = findSectionByHeader(h.getRoot(), "Tracked Users (5)")!;
    expect(usersSection).toBeDefined();

    // Refresh button
    usersSection.querySelector(".tg-text-btn")!.click();
    expect(h.loadUsersCalls).toEqual([true]);

    const navRows = usersSection.querySelectorAll(".tg-row--interactive");
    expect(navRows).toHaveLength(5);
    expect(navRows[0]!.textContent).toContain("PermUser");
    expect(navRows[0]!.textContent).toContain("Permanent block · Strike 3");
    expect(navRows[1]!.textContent).toContain("TempUser");
    expect(navRows[1]!.textContent).toContain("5d left");
    expect(navRows[2]!.textContent).toContain("Cooldown");
    expect(navRows[3]!.textContent).toContain("Warn · 26");
    expect(navRows[4]!.textContent).toContain("User 105");
    expect(navRows[4]!.textContent).toContain("96");

    // Clicking a user navigates to karma-user
    navRows[1]!.click();
    expect(h.navigations).toEqual([{ name: "karma-user", userId: 102 }]);

    // Invalid user ID lookup shows error
    let lookupInput = usersSection.querySelector(
      '[aria-label="Inspect user ID"]',
    )!;
    lookupInput.value = "-42";
    lookupInput.dispatch("input");
    usersSection.querySelector(".tg-primary-btn-sm")!.click();

    const updatedUsersSection = findSectionByHeader(
      h.getRoot(),
      "Tracked Users (5)",
    )!;
    lookupInput = updatedUsersSection.querySelector(
      '[aria-label="Inspect user ID"]',
    )!;
    expect(lookupInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(
      updatedUsersSection.querySelector(".tg-section-footer--error")
        ?.textContent,
    ).toBe("Enter a valid positive Telegram user ID (e.g. 123456789).");

    // Valid lookup navigates
    lookupInput.value = "777888";
    lookupInput.dispatch("input");
    updatedUsersSection.querySelector(".tg-primary-btn-sm")!.click();
    expect(h.navigations.at(-1)).toEqual({
      name: "karma-user",
      userId: 777888,
    });
  });

  test("renders empty tracked users message and cross-field validation footers", () => {
    const h = createHarness({
      dataOverrides: {
        karmaUsers: [],
        karmaUsersLoaded: true,
      },
      errors: {
        karmaCooldownThreshold:
          "Cooldown threshold must be lower than warning threshold.",
        karmaPenaltySevere:
          "Severe penalty must be greater than or equal to moderate penalty.",
      },
    });

    const usersSection = findSectionByHeader(h.getRoot(), "Tracked Users")!;
    expect(usersSection.querySelector(".tg-row--empty")?.textContent).toBe(
      "No users tracked yet.",
    );

    const thresholdsSection = findSectionByHeader(
      h.getRoot(),
      "Thresholds & Recovery",
    )!;
    expect(
      thresholdsSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toBe("Cooldown threshold must be lower than warning threshold.");

    const penaltiesSection = findSectionByHeader(
      h.getRoot(),
      "Penalties & Escalation",
    )!;
    expect(
      penaltiesSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toBe("Severe penalty must be greater than or equal to moderate penalty.");
  });
});

describe("renderKarmaUserScreen", () => {
  const sampleEvents: KarmaEventRecord[] = [
    {
      id: 1,
      userId: 501,
      threadKey: "-1001",
      kind: "offense",
      severity: "severe",
      category: "harassment",
      confidence: 0.95,
      delta: -35,
      scoreAfter: 0,
      multiplier: 1.4,
      excerpt: "Abusive message",
      createdAt: Date.now() - 120_000,
    },
    {
      id: 2,
      userId: 501,
      threadKey: "-1001",
      kind: "cliff",
      severity: null,
      category: null,
      confidence: null,
      delta: 0,
      scoreAfter: 0,
      multiplier: null,
      excerpt: "Strike 1: 7d block",
      createdAt: Date.now() - 120_000,
    },
    {
      id: 3,
      userId: 501,
      threadKey: null,
      kind: "admin_unblock",
      severity: null,
      category: null,
      confidence: null,
      delta: 40,
      scoreAfter: 40,
      multiplier: null,
      excerpt: "Appealed",
      createdAt: Date.now() - 60_000,
    },
  ];

  test("renders overview, history, quick adjustments, exact score validation, unblock, and reset", async () => {
    const blockedUser = makeKarmaUser({
      userId: 501,
      senderName: "Sam",
      score: 0,
      status: "blocked",
      strikeCount: 1,
      blockedUntil: Date.now() + 5 * 86_400_000,
      lastOffenseAt: Date.now() - 120_000,
    });

    const h = createHarness({
      renderMode: { userId: 501 },
      dataOverrides: {
        karmaUserDetails: {
          501: {
            user: blockedUser,
            tracked: true,
            events: sampleEvents,
          },
        },
      },
    });

    const root = h.getRoot();
    expect(root.querySelector(".tg-subscreen-heading")?.textContent).toBe(
      "Sam",
    );

    const overview = findSectionByHeader(root, "Overview")!;
    expect(overview.textContent).toContain("Blocked (5d left)");
    expect(overview.textContent).toContain("0 / 100");
    expect(overview.textContent).toContain("501");

    // Quick delta buttons
    const adjustment = findSectionByHeader(root, "Manual Adjustment")!;
    const quickBtns = adjustment.querySelectorAll(".tg-karma-quick-btn");
    expect(quickBtns.map((b) => b.textContent)).toEqual([
      "-15",
      "-5",
      "+10",
      "+25",
    ]);
    quickBtns[2]!.click();
    expect(h.adjustCalls[0]).toEqual({ userId: 501, body: { delta: 10 } });

    // Invalid exact score shows error
    let scoreInput = adjustment.querySelector(
      '[aria-label="Set exact score"]',
    )!;
    scoreInput.value = "120";
    scoreInput.dispatch("input");
    adjustment.querySelector(".tg-primary-btn-sm")!.click();

    const updatedAdjustment = findSectionByHeader(
      h.getRoot(),
      "Manual Adjustment",
    )!;
    expect(
      updatedAdjustment.querySelector(".tg-section-footer--error")?.textContent,
    ).toBe("Enter a score between 0 and 100.");

    // Valid exact score calls adjustKarmaUser
    scoreInput = updatedAdjustment.querySelector(
      '[aria-label="Set exact score"]',
    )!;
    scoreInput.value = "65";
    scoreInput.dispatch("input");
    updatedAdjustment.querySelector(".tg-primary-btn-sm")!.click();
    await Promise.resolve();
    expect(h.adjustCalls[1]).toEqual({ userId: 501, body: { score: 65 } });

    // Unblock User & Reset Karma to 100 actions
    const actionRows = h
      .getRoot()
      .querySelectorAll(".tg-row--action")
      .map((btn) => btn);
    expect(actionRows.map((b) => b.textContent)).toEqual([
      "Unblock User",
      "Reset Karma to 100…",
    ]);
    actionRows[0]!.click();
    expect(h.adjustCalls[2]).toEqual({ userId: 501, body: { unblock: true } });

    actionRows[1]!.click();
    expect(h.resetCalls).toEqual([501]);

    // History section
    const history = findSectionByHeader(h.getRoot(), "History (3)")!;
    const items = history.querySelectorAll(".tg-event-item");
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toContain("Severe");
    expect(items[0]!.textContent).toContain(
      "-35 → 0 · harassment · 95% · ×1.4",
    );
    expect(items[0]!.textContent).toContain("Abusive message");
    expect(items[1]!.textContent).toContain("Cliff");
    expect(items[2]!.textContent).toContain("Unblocked");
    expect(items[2]!.textContent).toContain("+40 → 40");
  });

  test("hides Unblock User for non-blocked users and disables controls while busy", () => {
    const normalUser = makeKarmaUser({
      userId: 502,
      senderName: "Liam",
      score: 96,
      status: "normal",
    });

    const h = createHarness({
      renderMode: { userId: 502 },
      dataOverrides: {
        karmaUserBusy: true,
        karmaUserDetails: {
          502: {
            user: normalUser,
            tracked: true,
            events: [],
          },
        },
      },
    });

    const actionLabels = h
      .getRoot()
      .querySelectorAll(".tg-row--action")
      .map((b) => b.textContent);
    expect(actionLabels).toEqual(["Reset Karma to 100…"]);

    for (const btn of h.getRoot().querySelectorAll(".tg-karma-quick-btn")) {
      expect(btn.disabled).toBe(true);
    }
    expect(h.getRoot().querySelector(".tg-primary-btn-sm")!.disabled).toBe(
      true,
    );
    expect(h.getRoot().querySelector(".tg-row--action")!.disabled).toBe(true);

    const history = findSectionByHeader(h.getRoot(), "History")!;
    expect(history.querySelector(".tg-row--empty")?.textContent).toBe(
      "No karma events recorded yet.",
    );
  });

  test("renders loading skeleton while fetching user detail", () => {
    const h = createHarness({
      renderMode: { userId: 503 },
      dataOverrides: {
        karmaUserDetailLoading: 503,
      },
    });
    expect(h.getRoot().querySelectorAll(".tg-skeleton-bar")).toHaveLength(3);
  });

  test("does not clear new user's exact-score draft when prior user's in-flight submission resolves", async () => {
    let resolveAdjust: ((ok: boolean) => void) | undefined;
    let rerenderCount = 0;

    const userA = makeKarmaUser({
      userId: 601,
      senderName: "Alice",
      score: 80,
      status: "normal",
    });
    const userB = makeKarmaUser({
      userId: 602,
      senderName: "Bob",
      score: 60,
      status: "normal",
    });

    const h = createHarness({
      renderMode: { userId: 601 },
      dataOverrides: {
        karmaUserDetails: {
          601: { user: userA, tracked: true, events: [] },
          602: { user: userB, tracked: true, events: [] },
        },
      },
    });

    let activeUserId = 601;
    const origRerender = h.ctx.rerender;
    h.ctx.rerender = () => {
      rerenderCount += 1;
      origRerender();
    };
    h.ctx.adjustKarmaUser = () =>
      new Promise<boolean>((resolve) => {
        resolveAdjust = resolve;
      });

    // Start exact-score submission on user 601
    const inputA = h.getRoot().querySelector('[aria-label="Set exact score"]')!;
    inputA.value = "50";
    inputA.dispatch("input");
    findSectionByHeader(h.getRoot(), "Manual Adjustment")!
      .querySelector(".tg-primary-btn-sm")!
      .click();

    // Navigate to user 602 and type a draft score while user 601's request is in flight
    activeUserId = 602;
    const rootB = renderKarmaUserScreen(
      {
        ...h.ctx,
        rerender: () => {
          rerenderCount += 1;
          renderKarmaUserScreen(h.ctx, activeUserId);
        },
      },
      602,
    ) as unknown as MockElement;
    const inputB = rootB.querySelector('[aria-label="Set exact score"]')!;
    expect(inputB.value).toBe("");
    inputB.value = "42";
    inputB.dispatch("input");

    // Resolve user 601's in-flight submission
    const rerendersBeforeResolve = rerenderCount;
    resolveAdjust!(true);
    await Promise.resolve();
    await Promise.resolve();

    // User 602's draft and rerender state must remain untouched
    expect(rerenderCount).toBe(rerendersBeforeResolve);
    const reRenderedB = renderKarmaUserScreen(
      h.ctx,
      602,
    ) as unknown as MockElement;
    expect(
      reRenderedB.querySelector('[aria-label="Set exact score"]')!.value,
    ).toBe("42");
  });
});
