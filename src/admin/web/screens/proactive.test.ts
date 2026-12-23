import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { ProactiveHealthStatus } from "../../../proactive-trigger.ts";
import type { RuntimeSettings } from "../../settings-store.ts";
import type {
  AdminProactiveSummary,
  AdminProactiveTriggerRecord,
} from "../../types.ts";
import type { ProactiveTriggerFilter, Route } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import { renderProactiveScreen } from "./proactive.ts";

class MockClassList {
  private readonly tokens = new Set<string>();

  syncFromString(value: string): void {
    this.tokens.clear();
    for (const part of value.split(/\s+/)) {
      if (part) {
        this.tokens.add(part);
      }
    }
  }

  toString(): string {
    return [...this.tokens].join(" ");
  }

  add(...names: string[]): void {
    for (const name of names) {
      if (name) {
        this.tokens.add(name);
      }
    }
  }

  remove(...names: string[]): void {
    for (const name of names) {
      this.tokens.delete(name);
    }
  }

  contains(name: string): boolean {
    return this.tokens.has(name);
  }
}

class MockElement {
  readonly tagName: string;
  readonly classList = new MockClassList();
  readonly children: MockElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  private readonly listeners = new Map<
    string,
    Array<(event: Record<string, unknown>) => void>
  >();
  private ownText = "";

  type = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  placeholder = "";
  inputMode = "";
  autocapitalize = "";
  autocomplete = "";
  spellcheck = false;

  constructor(
    tagName: string,
    private readonly ownerDoc: MockDocument,
  ) {
    this.tagName = tagName.toLowerCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(value: string) {
    this.classList.syncFromString(value);
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this.ownText;
    }
    return (
      this.ownText + this.children.map((child) => child.textContent).join("")
    );
  }

  set textContent(value: string) {
    this.ownText = value;
    this.children.length = 0;
  }

  get lastElementChild(): MockElement | null {
    return this.children.at(-1) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: MockElement): MockElement {
    this.children.push(child);
    return child;
  }

  append(...nodes: MockElement[]): void {
    for (const node of nodes) {
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: MockElement[]): void {
    this.children.length = 0;
    this.ownText = "";
    this.append(...nodes);
  }

  insertAdjacentHTML(_position: string, html: string): void {
    const classMatch = /class="([^"]+)"/.exec(html);
    const node = new MockElement("svg", this.ownerDoc);
    if (classMatch?.[1]) {
      node.className = classMatch[1];
    }
    this.children.push(node);
  }

  addEventListener(
    type: string,
    listener: (event: Record<string, unknown>) => void,
  ): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  click(): void {
    this.dispatch("click", { preventDefault() {} });
  }

  focus(): void {
    this.ownerDoc.activeElement = this;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const visit = (node: MockElement): void => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSelector(node: MockElement, selector: string): boolean {
  if (selector.startsWith(".")) {
    return node.classList.contains(selector.slice(1));
  }
  const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attrMatch) {
    const attrName = attrMatch[1]!;
    const expected = attrMatch[2];
    const actual = node.getAttribute(attrName);
    if (actual === null) {
      return false;
    }
    return expected === undefined ? true : actual === expected;
  }
  return node.tagName === selector.toLowerCase();
}

class MockDocument {
  activeElement: MockElement | null = null;

  createElement(tag: string): MockElement {
    return new MockElement(tag, this);
  }

  createTextNode(text: string): MockElement {
    const node = new MockElement("#text", this);
    node.textContent = text;
    return node;
  }
}

function findSectionByHeader(
  root: MockElement,
  headerText: string,
): MockElement | undefined {
  return root.querySelectorAll(".tg-group").find((group) => {
    const header = group.querySelector(".tg-section-header");
    if (!header) {
      return false;
    }
    const title = header.querySelector(".tg-section-header-title");
    return (title ?? header).textContent === headerText;
  });
}

function findToggleInput(section: MockElement, labelText: string): MockElement {
  const row = section
    .querySelectorAll("label")
    .find(
      (node) => node.querySelector(".tg-row-label")?.textContent === labelText,
    );
  if (!row) {
    throw new Error(`Toggle row "${labelText}" not found`);
  }
  const input = row.querySelector(".tg-switch-input");
  if (!input) {
    throw new Error(`Switch input for "${labelText}" not found`);
  }
  return input;
}

function findInfoRowValue(
  section: MockElement,
  labelText: string,
): MockElement | undefined {
  const row = section
    .querySelectorAll(".tg-row")
    .find(
      (node) => node.querySelector(".tg-row-label")?.textContent === labelText,
    );
  return row?.querySelector(".tg-row-value") ?? undefined;
}

function makeDefaultSettings(
  overrides: Partial<RuntimeSettings> = {},
): RuntimeSettings {
  return {
    model: "deepseek/deepseek-v4.1-flash",
    modelProvider: null,
    modelProviderAllowFallbacks: true,
    modelReasoningEffort: null,
    modelServiceTier: "auto",
    compactionModel: null,
    compactionProvider: null,
    compactionProviderAllowFallbacks: true,
    compactionReasoningEffort: "none",
    compactionServiceTier: "auto",
    customInstructions: "",
    repliesEnabled: true,
    allowedChatIds: [],
    allowedUserIds: [],
    maxContextChars: 120_000,
    retainContextPercent: 50,
    maxSummaryPercent: 25,
    maxRecentSummaries: 4,
    maxActiveImages: 10,
    imageContextCharWeight: 4_000,
    imagesEnabled: true,
    imageDetail: "auto",
    maxImagesPerRequest: 4,
    maxImageBytes: 5_242_880,
    maxTotalImageBytesPerRequest: 15_728_640,
    maxPhotoDimension: 1_536,
    mediaGroupDebounceMs: 650,
    mediaGroupMaxWaitMs: 2_500,
    audioEnabled: true,
    transcriptionModel: "google/gemini-3.1-flash-lite",
    passiveAudioLookbackCount: 2,
    karmaEnabled: true,
    karmaModel: "google/gemini-decision-2",
    karmaWarningThreshold: 35,
    karmaCooldownThreshold: 15,
    karmaCooldownMinutes: 15,
    karmaRecoveryPerDay: 2,
    karmaRecoveryPauseHours: 24,
    karmaPenaltyMild: 10,
    karmaPenaltyModerate: 18,
    karmaPenaltySevere: 35,
    karmaFirstBlockDays: 7,
    karmaSecondBlockDays: 30,
    karmaProbationScore: 40,
    karmaConfidenceThreshold: 75,
    toolsEnabled: true,
    toolsMaxSteps: 5,
    toolsTimeoutMs: 15_000,
    toolsMaxOutputChars: 8_000,
    toolWebSearchEnabled: true,
    toolWebSearchMaxResults: 5,
    toolUrlFetchEnabled: true,
    toolUrlFetchAllowedDomains: [],
    toolUrlFetchBlockedDomains: [],
    toolRemindersEnabled: true,
    toolRemindersMaxPerChat: 10,
    proactiveMode: "off",
    proactiveReactEnabled: true,
    proactiveReactThreshold: 40,
    proactiveWorldEnabled: true,
    proactiveWorldThreshold: 50,
    proactiveMemoryEnabled: true,
    proactiveMemoryThreshold: 40,
    proactiveSocialEnabled: true,
    proactiveSocialThreshold: 35,
    proactiveLogSilent: false,
    ...overrides,
  };
}

function makeSummary(
  overrides: Partial<AdminProactiveSummary> = {},
): AdminProactiveSummary {
  return {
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
    ...overrides,
  };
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
  const settings = makeDefaultSettings(options?.settings);
  const navigations: Route[] = [];
  const updateCalls: Array<{ key: string; value: unknown }> = [];
  const loadCalls: Array<{
    force: boolean | undefined;
    filter: ProactiveTriggerFilter | undefined;
  }> = [];
  let clearCalls = 0;
  let root: MockElement | undefined;

  const renderFn = () =>
    options?.renderMode === "home"
      ? (renderHomeScreen(ctx) as unknown as MockElement)
      : (renderProactiveScreen(ctx) as unknown as MockElement);

  const ctx: ScreenContext = {
    data: {
      status: {
        appVersion: "0.1.0",
        bunVersion: "1.4.5",
        startedAt: Date.now() - 10_000,
        uptimeSeconds: 10,
        ownerId: 1,
        webAppUrl: "https://demo.vesper.local",
        databasePath: ":memory:",
        dbSizeBytes: 1024,
        bot: {
          id: 99,
          username: "vesper_bot",
          firstName: "Vesper",
          canJoinGroups: true,
          canReadAllGroupMessages: true,
        },
        stats: {
          threadCount: 0,
          eventCount: 0,
          attachmentCount: 0,
          activeCompactionCount: 0,
        },
      },
      saved: { ...settings },
      draft: settings,
      defaults: makeDefaultSettings(),
      overriddenKeys: [],
      coreInstructions: "",
      threads: [],
      knownUsers: [],
      threadDetails: new Map(),
      modelCatalog: [],
      modelCatalogStatus: "idle",
      transcriptionModels: [],
      transcriptionModelsStatus: "idle",
      modelEndpointsByModel: new Map(),
      karmaSummary: {
        trackedCount: 0,
        warningCount: 0,
        cooldownCount: 0,
        blockedCount: 0,
      },
      karmaUsers: [],
      karmaUsersLoaded: false,
      karmaUsersLoading: false,
      karmaUsersError: null,
      decisionModels: [],
      decisionModelsAvailable: false,
      decisionModelsLoading: false,
      karmaUserDetails: {},
      karmaUserDetailLoading: null,
      karmaUserDetailError: null,
      karmaUserBusy: false,
      toolsSummary: {
        enabled: true,
        activeBuiltinCount: 3,
        mcpServerCount: 0,
        activeMcpServerCount: 0,
        activeMcpToolCount: 0,
        mcpErrorCount: 0,
        pendingReminderCount: 0,
      },
      mcpServers: [],
      mcpServersLoaded: true,
      mcpServersLoading: false,
      mcpServersError: null,
      reminders: [],
      remindersLoading: false,
      remindersError: null,
      mcpBusy: false,
      mcpTestingId: null,
      reminderBusyId: null,
      proactiveSummary: makeSummary(),
      proactiveHealth: null,
      proactiveTriggers: [],
      proactiveFilter: "all",
      proactiveLoaded: true,
      proactiveLoading: false,
      proactiveError: null,
      proactiveBusy: false,
      ...options?.dataOverrides,
    },
    errors: options?.errors ?? {},
    navigate: (route) => {
      navigations.push(route);
    },
    updateDraft: (key, value, opts) => {
      ctx.data.draft[key] = value;
      updateCalls.push({ key, value });
      if (opts?.rerender) {
        root = renderFn();
      }
    },
    updateDraftBatch: () => {},
    flushSave: () => {},
    rerender: () => {
      root = renderFn();
    },
    showToast: () => {},
    resetAllSettings: async () => {},
    reapplyGroupSettings: async () => {},
    refreshThreads: async () => {},
    compactThread: async () => {},
    clearThread: async () => {},
    loadModelCatalog: async () => {},
    loadTranscriptionModels: async () => {},
    loadModelEndpoints: async () => {},
    loadKarmaUsers: async () => {},
    loadDecisionModels: async () => {},
    loadKarmaUserDetail: async () => {},
    adjustKarmaUser: async () => true,
    resetKarmaUser: async () => true,
    loadMcpServers: async () => {},
    createMcpServer: async () => ({ ok: false, error: "not mocked" }),
    updateMcpServer: async () => ({ ok: false, error: "not mocked" }),
    deleteMcpServer: async () => false,
    testMcpServer: async () => null,
    loadReminders: async () => {},
    cancelReminder: async () => true,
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
  };

  root = renderFn();

  return {
    ctx,
    get root() {
      return root!;
    },
    navigations,
    updateCalls,
    loadCalls,
    get clearCalls() {
      return clearCalls;
    },
  };
}

const mockDoc = new MockDocument();
let prevDocument: unknown;
let prevWindow: unknown;

beforeAll(() => {
  prevDocument = globalThis.document;
  prevWindow = globalThis.window;
  globalThis.document = mockDoc as unknown as Document;
  globalThis.window = { Telegram: undefined } as unknown as Window &
    typeof globalThis;
});

afterAll(() => {
  globalThis.document = prevDocument as Document;
  globalThis.window = prevWindow as Window & typeof globalThis;
});

beforeEach(() => {
  mockDoc.activeElement = null;
});

function getProactiveNavRow(root: MockElement): MockElement {
  const agentSection = findSectionByHeader(root, "Agent")!;
  return agentSection
    .querySelectorAll("button")
    .find(
      (btn) =>
        btn.querySelector(".tg-row-label")?.textContent === "Proactive Mode",
    )!;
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
  });
});

describe("renderProactiveScreen", () => {
  test("hides Trigger Heads and Logging when mode is Off and reveals them when switching to Shadow Mode", () => {
    const h = createHarness({ settings: { proactiveMode: "off" } });
    expect(findSectionByHeader(h.root, "Mode")).toBeDefined();
    expect(findSectionByHeader(h.root, "Classifier Service")).toBeDefined();
    expect(
      findSectionByHeader(h.root, "Trigger Heads & Thresholds"),
    ).toBeUndefined();
    expect(findSectionByHeader(h.root, "Logging")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Recent Trigger Log")).toBeDefined();

    // Switch radio to Shadow Mode
    const modeSection = findSectionByHeader(h.root, "Mode")!;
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
    expect(findSectionByHeader(h.root, "Logging")).toBeDefined();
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

  test("toggles trigger heads, adjusts thresholds via steppers, and toggles silent logging", () => {
    const h = createHarness({
      settings: { proactiveMode: "shadow" },
    });

    let headsSection = findSectionByHeader(
      h.root,
      "Trigger Heads & Thresholds",
    )!;
    expect(headsSection.querySelectorAll(".tg-stepper")).toHaveLength(4);

    // Step Reactions threshold up by 5%
    const plusBtn = headsSection.querySelector(
      '[aria-label="Increase Reactions Threshold"]',
    )!;
    plusBtn.click();
    expect(h.ctx.data.draft.proactiveReactThreshold).toBe(45);

    // Toggle Reactions off -> hides its stepper
    headsSection = findSectionByHeader(h.root, "Trigger Heads & Thresholds")!;
    const reactToggle = findToggleInput(headsSection, "Reactions");
    reactToggle.checked = false;
    reactToggle.dispatch("change");
    expect(h.ctx.data.draft.proactiveReactEnabled).toBe(false);

    headsSection = findSectionByHeader(h.root, "Trigger Heads & Thresholds")!;
    expect(headsSection.querySelectorAll(".tg-stepper")).toHaveLength(3);

    // Toggle Log Silent Evaluations
    const loggingSection = findSectionByHeader(h.root, "Logging")!;
    const silentToggle = findToggleInput(
      loggingSection,
      "Log Silent Evaluations",
    );
    silentToggle.checked = true;
    silentToggle.dispatch("change");
    expect(h.ctx.data.draft.proactiveLogSilent).toBe(true);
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
    ).toEqual(["World", "Error"]);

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
});
