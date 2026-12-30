import { describe, expect, test } from "bun:test";
import type { ProactiveHealthStatus } from "../../../proactive-trigger.ts";
import type { RuntimeSettings } from "../../settings-store.ts";
import type {
  AdminProactiveSummary,
  AdminProactiveTriggerRecord,
} from "../../types.ts";
import {
  createDefaultProactiveSummary,
  type ProactiveTriggerFilter,
} from "../state.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import { renderProactiveScreen } from "./proactive.ts";
import {
  createMockScreenContext,
  findInfoRowValue,
  findInputByFieldKey,
  findSectionByHeader,
  findToggleInput,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";

installMockDom();

function makeSummary(
  overrides: Partial<AdminProactiveSummary> = {},
): AdminProactiveSummary {
  return { ...createDefaultProactiveSummary(), ...overrides };
}

function makeTrigger(
  overrides: Partial<AdminProactiveTriggerRecord> & { id: number },
): AdminProactiveTriggerRecord {
  return {
    threadKey: "-1001",
    chatId: -1001,
    topicId: null,
    chatTitle: "Core Engineering",
    telegramMessageId: 100 + overrides.id,
    senderId: 42,
    senderName: "Maya",
    messageExcerpt: "Does SQLite WAL mode auto-checkpoint?",
    action: "reply_world",
    outcome: "shadow",
    reason: null,
    probabilities: {
      react: 0.14,
      reply_world: 0.78,
      reply_memory: 0.08,
      reply_social: 0.11,
    },
    latencyMs: 41,
    modelVariant: "rumodernbert-base",
    createdAt: Date.now() - 120_000,
    ...overrides,
  };
}

function createHarness(options?: {
  settings?: Partial<RuntimeSettings>;
  dataOverrides?: Partial<ScreenContext["data"]>;
  errors?: Record<string, string>;
  renderMode?: "proactive" | "home";
}) {
  const loadCalls: Array<{
    force: boolean | undefined;
    filter: ProactiveTriggerFilter | undefined;
  }> = [];
  let clearCalls = 0;
  let flushSaveCalls = 0;
  let root: MockElement | undefined;

  const renderFn = () =>
    options?.renderMode === "home"
      ? (renderHomeScreen(ctx) as unknown as MockElement)
      : (renderProactiveScreen(ctx) as unknown as MockElement);

  const { ctx, navigations, updates } = createMockScreenContext({
    settings: options?.settings,
    errors: options?.errors,
    data: {
      mcpServers: [],
      mcpServersLoaded: true,
      reminders: [],
      proactiveSummary: makeSummary(),
      proactiveLoaded: true,
      ...options?.dataOverrides,
    },
    onRerender: () => {
      root = renderFn();
    },
    overrides: {
      flushSave: () => {
        flushSaveCalls += 1;
      },
      loadProactiveTriggers: async (force, loadOpts) => {
        loadCalls.push({ force, filter: loadOpts?.filter });
        if (loadOpts?.filter) {
          ctx.data.proactiveFilter = loadOpts.filter;
          root = renderFn();
        }
      },
      clearProactiveTriggers: async () => {
        clearCalls += 1;
        return true;
      },
    },
  });

  root = renderFn();
  return {
    ctx,
    get root() {
      return root!;
    },
    navigations,
    updateCalls: updates,
    loadCalls,
    get clearCalls() {
      return clearCalls;
    },
    get flushSaveCalls() {
      return flushSaveCalls;
    },
  };
}

function getProactiveNavRow(root: MockElement): MockElement {
  const agentSection = findSectionByHeader(root, "Agent")!;
  return agentSection
    .querySelectorAll("button")
    .find(
      (btn) =>
        btn.querySelector(".tg-row-label")?.textContent === "Proactive Mode",
    )!;
}

function getThresholdRowSubtitles(root: MockElement): Array<string | null> {
  const section = findSectionByHeader(root, "Trigger Heads & Thresholds")!;
  return [
    "proactiveReactThreshold",
    "proactiveWorldThreshold",
    "proactiveMemoryThreshold",
    "proactiveSocialThreshold",
  ].map((key) => {
    const input = findInputByFieldKey(section, key);
    const row = input.parentNode?.parentNode;
    return row?.querySelector(".tg-row-subtitle")?.textContent ?? null;
  });
}

describe("Home screen Proactive Mode row", () => {
  test("shows Off, No Sidecar, Error, Shadow count, and Shadow states with matching tones", () => {
    const offH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "off" },
    });
    const offRow = getProactiveNavRow(offH.root);
    const offVal = offRow.querySelector(".tg-row-value")!;
    expect(offVal.textContent).toBe("Off");
    expect(offVal.classList.contains("tg-row-value--accent")).toBe(false);
    offRow.click();
    expect(offH.navigations).toEqual([{ name: "proactive" }]);

    const noSidecarH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "shadow" },
      dataOverrides: {
        proactiveSummary: makeSummary({ configured: false }),
      },
    });
    const noSidecarVal = getProactiveNavRow(noSidecarH.root).querySelector(
      ".tg-row-value",
    )!;
    expect(noSidecarVal.textContent).toBe("No Sidecar");
    expect(noSidecarVal.classList.contains("tg-row-value--warn")).toBe(true);

    const errH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "shadow" },
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 2,
          triggeredCount: 0,
          errorCount: 2,
        }),
      },
    });
    const errVal = getProactiveNavRow(errH.root).querySelector(
      ".tg-row-value",
    )!;
    expect(errVal.textContent).toBe("Error");
    expect(errVal.classList.contains("tg-row-value--destructive")).toBe(true);

    const countH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "shadow" },
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 5,
          triggeredCount: 4,
          errorCount: 1,
        }),
      },
    });
    const countVal = getProactiveNavRow(countH.root).querySelector(
      ".tg-row-value",
    )!;
    expect(countVal.textContent).toBe("Shadow · 4");
    expect(countVal.classList.contains("tg-row-value--accent")).toBe(true);

    const idleShadowH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "shadow" },
      dataOverrides: {
        proactiveSummary: makeSummary({ configured: true }),
      },
    });
    const idleShadowVal = getProactiveNavRow(idleShadowH.root).querySelector(
      ".tg-row-value",
    )!;
    expect(idleShadowVal.textContent).toBe("Shadow");
    expect(idleShadowVal.classList.contains("tg-row-value--accent")).toBe(true);

    const idleLiveH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "live" },
      dataOverrides: {
        proactiveSummary: makeSummary({ configured: true }),
      },
    });
    const idleLiveVal = getProactiveNavRow(idleLiveH.root).querySelector(
      ".tg-row-value",
    )!;
    expect(idleLiveVal.textContent).toBe("Live");
    expect(idleLiveVal.classList.contains("tg-row-value--ok")).toBe(true);

    const actedLiveH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "live" },
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 6,
          triggeredCount: 5,
          actedCount: 3,
        }),
      },
    });
    const actedLiveVal = getProactiveNavRow(actedLiveH.root).querySelector(
      ".tg-row-value",
    )!;
    expect(actedLiveVal.textContent).toBe("Live · 3");
    expect(actedLiveVal.classList.contains("tg-row-value--ok")).toBe(true);

    const liveErrH = createHarness({
      renderMode: "home",
      settings: { proactiveMode: "live" },
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 2,
          triggeredCount: 0,
          actedCount: 0,
          errorCount: 2,
        }),
      },
    });
    const liveErrVal = getProactiveNavRow(liveErrH.root).querySelector(
      ".tg-row-value",
    )!;
    expect(liveErrVal.textContent).toBe("Error");
    expect(liveErrVal.classList.contains("tg-row-value--destructive")).toBe(
      true,
    );
  });
});

describe("renderProactiveScreen", () => {
  test("hides Trigger Heads, Cooldowns, and Logging when mode is Off and reveals them when switching to Shadow or Live Mode", () => {
    const h = createHarness({ settings: { proactiveMode: "off" } });
    expect(findSectionByHeader(h.root, "Mode")).toBeDefined();
    expect(findSectionByHeader(h.root, "Classifier Service")).toBeDefined();
    expect(
      findSectionByHeader(h.root, "Trigger Heads & Thresholds"),
    ).toBeUndefined();
    expect(findSectionByHeader(h.root, "Cooldowns")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Logging")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Recent Trigger Log")).toBeDefined();

    // Switch radio to Shadow Mode
    let modeSection = findSectionByHeader(h.root, "Mode")!;
    const shadowRadio = modeSection
      .querySelectorAll('[role="radio"]')
      .find(
        (btn) =>
          btn.querySelector(".tg-row-label")?.textContent === "Shadow Mode",
      )!;
    shadowRadio.click();

    expect(h.ctx.data.draft.proactiveMode).toBe("shadow");
    expect(
      findSectionByHeader(h.root, "Trigger Heads & Thresholds"),
    ).toBeDefined();
    expect(findSectionByHeader(h.root, "Cooldowns")).toBeDefined();
    expect(findSectionByHeader(h.root, "Logging")).toBeDefined();

    // Switch radio to Live Mode
    modeSection = findSectionByHeader(h.root, "Mode")!;
    const liveRadio = modeSection
      .querySelectorAll('[role="radio"]')
      .find(
        (btn) =>
          btn.querySelector(".tg-row-label")?.textContent === "Live Mode",
      )!;
    liveRadio.click();
    expect(h.ctx.data.draft.proactiveMode).toBe("live");
  });

  test("renders Classifier Service health states (checking, not configured, connected, unavailable)", () => {
    const checkingH = createHarness({
      dataOverrides: {
        proactiveLoaded: false,
        proactiveLoading: true,
        proactiveHealth: null,
      },
    });
    expect(
      findInfoRowValue(
        findSectionByHeader(checkingH.root, "Classifier Service")!,
        "Status",
      )?.textContent,
    ).toBe("Checking…");

    const unconfiguredH = createHarness({
      dataOverrides: {
        proactiveSummary: makeSummary({ configured: false }),
        proactiveHealth: {
          configured: false,
          available: false,
          variant: null,
          latencyMs: null,
          error: null,
        },
      },
    });
    const unconfSection = findSectionByHeader(
      unconfiguredH.root,
      "Classifier Service",
    )!;
    expect(findInfoRowValue(unconfSection, "Status")?.textContent).toBe(
      "Not configured",
    );
    expect(
      unconfSection.querySelector(".tg-section-footer")?.textContent,
    ).toContain("PROACTIVE_TRIGGER_URL");

    const connectedHealth: ProactiveHealthStatus = {
      configured: true,
      available: true,
      variant: "rumodernbert-base",
      latencyMs: 38,
      error: null,
    };
    const connectedH = createHarness({
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 5,
          triggeredCount: 4,
        }),
        proactiveHealth: connectedHealth,
      },
    });
    const connSection = findSectionByHeader(
      connectedH.root,
      "Classifier Service",
    )!;
    const connStatus = findInfoRowValue(connSection, "Status")!;
    expect(connStatus.textContent).toBe("Connected");
    expect(connStatus.classList.contains("tg-row-value--ok")).toBe(true);
    expect(findInfoRowValue(connSection, "Model Variant")?.textContent).toBe(
      "rumodernbert-base",
    );
    expect(findInfoRowValue(connSection, "Health Latency")?.textContent).toBe(
      "38 ms",
    );
    expect(findInfoRowValue(connSection, "Logged Triggers")?.textContent).toBe(
      "4 triggered · 5 logged",
    );

    const actedH = createHarness({
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 6,
          triggeredCount: 5,
          actedCount: 2,
        }),
        proactiveHealth: connectedHealth,
      },
    });
    expect(
      findInfoRowValue(
        findSectionByHeader(actedH.root, "Classifier Service")!,
        "Logged Triggers",
      )?.textContent,
    ).toBe("2 acted · 5 triggered · 6 logged");

    const unavailableH = createHarness({
      dataOverrides: {
        proactiveSummary: makeSummary({ configured: true }),
        proactiveHealth: {
          configured: true,
          available: false,
          variant: null,
          latencyMs: 2_000,
          error: "Connection refused",
        },
      },
    });
    const unavailSection = findSectionByHeader(
      unavailableH.root,
      "Classifier Service",
    )!;
    const unavailStatus = findInfoRowValue(unavailSection, "Status")!;
    expect(unavailStatus.textContent).toBe("Unavailable");
    expect(unavailStatus.classList.contains("tg-row-value--destructive")).toBe(
      true,
    );
    expect(unavailSection.textContent).toContain("Connection refused");

    // Refresh button triggers force reload
    unavailSection
      .querySelector(".tg-section-header")!
      .querySelector("button")!
      .click();
    expect(unavailableH.loadCalls).toEqual([
      { force: true, filter: undefined },
    ]);
  });

  test("supports direct 1% numeric threshold inputs, blur flushSave, invalid/NaN handling, toggling heads, and silent logging", () => {
    const h = createHarness({
      settings: { proactiveMode: "shadow" },
    });

    let headsSection = findSectionByHeader(
      h.root,
      "Trigger Heads & Thresholds",
    )!;
    expect(headsSection.querySelectorAll(".tg-stepper")).toHaveLength(0);
    expect(headsSection.querySelectorAll(".tg-inline-input")).toHaveLength(4);
    expect(
      headsSection.querySelector(".tg-section-footer")?.textContent,
    ).toContain("(5–99%)");

    const thresholdCases = [
      { key: "proactiveReactThreshold", value: "29", expected: 29 },
      { key: "proactiveWorldThreshold", value: "45", expected: 45 },
      { key: "proactiveMemoryThreshold", value: "61", expected: 61 },
      { key: "proactiveSocialThreshold", value: "73", expected: 73 },
    ] as const;

    for (const tc of thresholdCases) {
      const input = findInputByFieldKey(headsSection, tc.key);
      expect(input.inputMode).toBe("numeric");
      expect(
        input.parentNode?.querySelector(".tg-input-unit")?.textContent,
      ).toBe("%");
      input.value = tc.value;
      input.dispatch("input");
      expect(h.ctx.data.draft[tc.key]).toBe(tc.expected);
      input.dispatch("blur");
    }
    expect(h.flushSaveCalls).toBe(4);

    // Invalid and empty inputs produce NaN
    const reactInput = findInputByFieldKey(
      headsSection,
      "proactiveReactThreshold",
    );
    reactInput.value = "";
    reactInput.dispatch("input");
    expect(Number.isNaN(h.ctx.data.draft.proactiveReactThreshold)).toBe(true);
    reactInput.value = "abc";
    reactInput.dispatch("input");
    expect(Number.isNaN(h.ctx.data.draft.proactiveReactThreshold)).toBe(true);

    // Toggle Reactions off -> hides its threshold input row
    const reactToggle = findToggleInput(headsSection, "Reactions");
    reactToggle.checked = false;
    reactToggle.dispatch("change");
    expect(h.ctx.data.draft.proactiveReactEnabled).toBe(false);

    headsSection = findSectionByHeader(h.root, "Trigger Heads & Thresholds")!;
    expect(headsSection.querySelectorAll(".tg-inline-input")).toHaveLength(3);

    // Toggle Log Silent Evaluations
    const loggingSection = findSectionByHeader(h.root, "Logging")!;
    const silentToggle = findToggleInput(
      loggingSection,
      "Log Silent Evaluations",
    );
    silentToggle.checked = true;
    silentToggle.dispatch("change");
    expect(h.ctx.data.draft.proactiveLogSilent).toBe(true);

    // Inline error state on threshold input and section footer
    const errH = createHarness({
      settings: {
        proactiveMode: "shadow",
        proactiveWorldThreshold: Number.NaN,
      },
      errors: {
        proactiveWorldThreshold:
          "Proactive world reply threshold must be an integer between 5 and 99.",
      },
    });
    const errHeadsSection = findSectionByHeader(
      errH.root,
      "Trigger Heads & Thresholds",
    )!;
    const worldInput = findInputByFieldKey(
      errHeadsSection,
      "proactiveWorldThreshold",
    );
    expect(worldInput.value).toBe("");
    expect(worldInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(
      errHeadsSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toBe(
      "Proactive world reply threshold must be an integer between 5 and 99.",
    );
  });

  test("supports direct 1-minute numeric cooldown inputs, blur flushSave, and inline error display", () => {
    const h = createHarness({
      settings: { proactiveMode: "live" },
    });

    const cooldownSection = findSectionByHeader(h.root, "Cooldowns")!;
    expect(cooldownSection.querySelectorAll(".tg-stepper")).toHaveLength(0);
    expect(cooldownSection.querySelectorAll(".tg-inline-input")).toHaveLength(
      2,
    );
    expect(
      cooldownSection.querySelector(".tg-section-footer")?.textContent,
    ).toContain("(0–1,440 min; 0 = no cooldown)");

    const reactCooldown = findInputByFieldKey(
      cooldownSection,
      "proactiveReactCooldownMinutes",
    );
    const replyCooldown = findInputByFieldKey(
      cooldownSection,
      "proactiveReplyCooldownMinutes",
    );
    expect(reactCooldown.inputMode).toBe("numeric");
    expect(
      reactCooldown.parentNode?.querySelector(".tg-input-unit")?.textContent,
    ).toBe("min");
    expect(
      replyCooldown.parentNode?.querySelector(".tg-input-unit")?.textContent,
    ).toBe("min");

    for (const [val, expected] of [
      ["0", 0],
      ["1", 1],
      ["12", 12],
    ] as const) {
      reactCooldown.value = val;
      reactCooldown.dispatch("input");
      expect(h.ctx.data.draft.proactiveReactCooldownMinutes).toBe(expected);
    }
    reactCooldown.dispatch("blur");

    replyCooldown.value = "90";
    replyCooldown.dispatch("input");
    expect(h.ctx.data.draft.proactiveReplyCooldownMinutes).toBe(90);
    replyCooldown.dispatch("blur");
    expect(h.flushSaveCalls).toBe(2);

    replyCooldown.value = "";
    replyCooldown.dispatch("input");
    expect(Number.isNaN(h.ctx.data.draft.proactiveReplyCooldownMinutes)).toBe(
      true,
    );

    const errH = createHarness({
      settings: { proactiveMode: "live" },
      errors: {
        proactiveReplyCooldownMinutes:
          "Proactive reply cooldown must be an integer between 0 and 1440.",
      },
    });
    const errCooldownSection = findSectionByHeader(errH.root, "Cooldowns")!;
    const errInput = findInputByFieldKey(
      errCooldownSection,
      "proactiveReplyCooldownMinutes",
    );
    expect(errInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(
      errCooldownSection.querySelector(".tg-section-footer--error")
        ?.textContent,
    ).toBe("Proactive reply cooldown must be an integer between 0 and 1440.");
  });

  test("renders calibrated model default threshold hints when sidecar health provides them and omits them otherwise", () => {
    const calibratedH = createHarness({
      settings: { proactiveMode: "live" },
      dataOverrides: {
        proactiveHealth: {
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
        },
      },
    });
    expect(getThresholdRowSubtitles(calibratedH.root)).toEqual([
      "Model default: 29%",
      "Model default: 45.5%",
      "Model default: 35%",
      "Model default: 45%",
    ]);

    const omittedCases: Array<Partial<ScreenContext["data"]>> = [
      // Unavailable sidecar
      {
        proactiveHealth: {
          configured: true,
          available: false,
          variant: null,
          latencyMs: 2_000,
          error: "Connection refused",
          defaultThresholds: {
            react: 0.29,
            reply_world: 0.455,
            reply_memory: 0.35,
            reply_social: 0.45,
          },
        },
      },
      // Unconfigured sidecar
      {
        proactiveHealth: {
          configured: false,
          available: false,
          variant: null,
          latencyMs: null,
          error: null,
        },
      },
      // Loading initial health
      {
        proactiveLoaded: false,
        proactiveLoading: true,
        proactiveHealth: null,
      },
      // Legacy sidecar without defaultThresholds
      {
        proactiveHealth: {
          configured: true,
          available: true,
          variant: "tiny-v1",
          latencyMs: 12,
          error: null,
        },
      },
      // Stale health alongside proactiveError
      {
        proactiveError: "Request failed with status 502.",
        proactiveHealth: {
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
        },
      },
    ];

    for (const dataOverrides of omittedCases) {
      const h = createHarness({
        settings: { proactiveMode: "shadow" },
        dataOverrides,
      });
      expect(getThresholdRowSubtitles(h.root)).toEqual([
        null,
        null,
        null,
        null,
      ]);
    }
  });

  test("renders trigger log badges/scores, filters Triggered Only vs All Logged, and clears log", () => {
    const h = createHarness({
      settings: { proactiveMode: "shadow" },
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 3,
          triggeredCount: 1,
          errorCount: 1,
        }),
        proactiveTriggers: [
          makeTrigger({
            id: 1,
            action: "reply_world",
            outcome: "shadow",
            messageExcerpt: "How does WAL checkpoint work?",
            probabilities: {
              react: 0.12,
              reply_world: 0.78,
              reply_memory: 0.08,
              reply_social: 0.09,
            },
            latencyMs: 41,
          }),
          makeTrigger({
            id: 2,
            action: "silent",
            outcome: "silent",
            messageExcerpt: "Sounds good",
            probabilities: {
              react: 0.19,
              reply_world: 0.04,
              reply_memory: 0.07,
              reply_social: 0.11,
            },
            latencyMs: 29,
          }),
          makeTrigger({
            id: 3,
            action: "silent",
            outcome: "error",
            reason: "Sidecar timed out",
            messageExcerpt: "Check this out",
            probabilities: {
              react: 0,
              reply_world: 0,
              reply_memory: 0,
              reply_social: 0,
            },
            latencyMs: 2500,
          }),
        ],
      },
    });

    // Default filter is "All Logged" -> 3 entries
    let logSection = findSectionByHeader(h.root, "Recent Trigger Log (3)")!;
    expect(logSection.querySelectorAll(".tg-event-item")).toHaveLength(3);

    const firstItem = logSection.querySelectorAll(".tg-event-item")[0]!;
    expect(firstItem.querySelector(".tg-pill")?.textContent).toBe("World");
    expect(firstItem.querySelector(".tg-event-body")?.textContent).toBe(
      "How does WAL checkpoint work?",
    );
    expect(firstItem.querySelector(".tg-proactive-scores")?.textContent).toBe(
      "react 12% · world 78% · mem 8% · social 9% · 41ms",
    );
    expect(
      firstItem.querySelector(".tg-proactive-score--win")?.textContent,
    ).toBe("world 78%");

    // Error entry renders Error pill and reason body
    const errItem = logSection.querySelectorAll(".tg-event-item")[2]!;
    expect(errItem.querySelector(".tg-pill")?.textContent).toBe("Error");
    expect(errItem.querySelector(".tg-event-body")?.textContent).toBe(
      "Sidecar timed out",
    );

    // Switch chip to "Triggered Only" -> triggers server query with filter: "triggered"
    const triggeredChip = logSection
      .querySelectorAll(".tg-chip")
      .find((chip) => chip.textContent === "Triggered Only")!;
    triggeredChip.click();

    expect(h.loadCalls).toEqual([{ force: false, filter: "triggered" }]);
    logSection = findSectionByHeader(h.root, "Recent Trigger Log (2)")!;
    expect(logSection.querySelectorAll(".tg-event-item")).toHaveLength(2);
    expect(
      logSection.querySelectorAll(".tg-pill").map((p) => p.textContent),
    ).toEqual(["World", "Shadow", "Error"]);

    // Switch back to "All Logged" -> triggers server query with filter: "all"
    const allChip = logSection
      .querySelectorAll(".tg-chip")
      .find((chip) => chip.textContent === "All Logged")!;
    allChip.click();
    expect(h.loadCalls).toEqual([
      { force: false, filter: "triggered" },
      { force: false, filter: "all" },
    ]);

    // Click Clear Trigger Log…
    logSection = findSectionByHeader(h.root, "Recent Trigger Log (3)")!;
    const clearBtn = logSection
      .querySelectorAll(".tg-row--action")
      .find((btn) => btn.textContent === "Clear Trigger Log…")!;
    clearBtn.click();
    expect(h.clearCalls).toBe(1);
  });

  test("surfaces refresh failure when proactiveError is set alongside previously loaded health and triggers", () => {
    const h = createHarness({
      settings: { proactiveMode: "shadow" },
      dataOverrides: {
        proactiveLoaded: true,
        proactiveLoading: false,
        proactiveError: "Request failed with status 502.",
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 1,
          triggeredCount: 1,
        }),
        proactiveHealth: {
          configured: true,
          available: true,
          variant: "rumodernbert-base",
          latencyMs: 32,
          error: null,
        },
        proactiveTriggers: [
          makeTrigger({
            id: 1,
            action: "reply_world",
            outcome: "shadow",
            messageExcerpt: "Cached trigger entry",
          }),
        ],
      },
    });

    // Classifier Service must NOT show stale "Connected" when proactiveError is set
    const serviceSection = findSectionByHeader(h.root, "Classifier Service")!;
    const statusVal = findInfoRowValue(serviceSection, "Status")!;
    expect(statusVal.textContent).toBe("Unavailable");
    expect(statusVal.classList.contains("tg-row-value--destructive")).toBe(
      true,
    );
    expect(serviceSection.textContent).toContain(
      "Request failed with status 502.",
    );

    // Recent Trigger Log surfaces Refresh Failed banner while keeping cached rows visible
    const logSection = findSectionByHeader(h.root, "Recent Trigger Log (1)")!;
    expect(logSection.textContent).toContain("Refresh Failed");
    expect(logSection.textContent).toContain("Request failed with status 502.");
    expect(logSection.querySelectorAll(".tg-event-item")).toHaveLength(1);
  });

  test("renders live outcome pills (Acted, Vetoed, Cooldown, Skipped) and reason text in Recent Trigger Log", () => {
    const h = createHarness({
      settings: { proactiveMode: "live" },
      dataOverrides: {
        proactiveSummary: makeSummary({
          configured: true,
          totalEvaluated: 4,
          triggeredCount: 4,
          actedCount: 1,
        }),
        proactiveTriggers: [
          makeTrigger({
            id: 1,
            action: "react",
            outcome: "acted",
            reason: "🔥",
            messageExcerpt: "Shipped zero-downtime deploy!",
          }),
          makeTrigger({
            id: 2,
            action: "reply_social",
            outcome: "vetoed",
            reason: "LLM chose to stay silent",
            messageExcerpt: "Friday deploy vibes",
          }),
          makeTrigger({
            id: 3,
            action: "react",
            outcome: "cooldown",
            reason: "React cooldown (12m left)",
            messageExcerpt: "Another win",
          }),
          makeTrigger({
            id: 4,
            action: "reply_world",
            outcome: "skipped",
            reason: "Thread cleared",
            messageExcerpt: "Stale question",
          }),
        ],
      },
    });

    const logSection = findSectionByHeader(h.root, "Recent Trigger Log (4)")!;
    const items = logSection.querySelectorAll(".tg-event-item");
    expect(items).toHaveLength(4);

    expect(
      items[0]!.querySelectorAll(".tg-pill").map((p) => p.textContent),
    ).toEqual(["React", "Acted"]);
    expect(
      items[0]!
        .querySelectorAll(".tg-pill")[1]!
        .classList.contains("tg-pill--ok"),
    ).toBe(true);
    expect(items[0]!.querySelector(".tg-proactive-reason")?.textContent).toBe(
      "🔥",
    );

    expect(
      items[1]!.querySelectorAll(".tg-pill").map((p) => p.textContent),
    ).toEqual(["Social", "Vetoed"]);
    expect(
      items[1]!
        .querySelectorAll(".tg-pill")[1]!
        .classList.contains("tg-pill--warn"),
    ).toBe(true);
    expect(items[1]!.querySelector(".tg-proactive-reason")?.textContent).toBe(
      "LLM chose to stay silent",
    );

    expect(
      items[2]!.querySelectorAll(".tg-pill").map((p) => p.textContent),
    ).toEqual(["React", "Cooldown"]);
    expect(items[2]!.querySelector(".tg-proactive-reason")?.textContent).toBe(
      "React cooldown (12m left)",
    );

    expect(
      items[3]!.querySelectorAll(".tg-pill").map((p) => p.textContent),
    ).toEqual(["World", "Skipped"]);
    expect(items[3]!.querySelector(".tg-proactive-reason")?.textContent).toBe(
      "Thread cleared",
    );
  });
});
