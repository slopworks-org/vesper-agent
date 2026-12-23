import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { KarmaEventRecord, KarmaUserState } from "../../../karma-store.ts";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { Route } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import {
  renderKarmaScreen,
  renderKarmaUserScreen,
  resetKarmaScreenState,
} from "./karma.ts";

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

  toggle(name: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.tokens.has(name)) {
        this.tokens.delete(name);
        return false;
      }
      this.tokens.add(name);
      return true;
    }
    if (force) {
      this.tokens.add(name);
      return true;
    }
    this.tokens.delete(name);
    return false;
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
  tabIndex = 0;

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

  get childNodes(): MockElement[] {
    return this.children;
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

  removeAttribute(name: string): void {
    this.attributes.delete(name);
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

  contains(target: unknown): boolean {
    if (target === this) {
      return true;
    }
    return this.children.some((child) => child.contains(target));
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
    this.dispatch("focus");
  }

  scrollIntoView(): void {}

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const parts = selector.split(",").map((s) => s.trim());
    const visit = (node: MockElement): void => {
      for (const child of node.children) {
        if (parts.some((part) => matchesSelector(child, part))) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }
}

function matchesSelector(node: MockElement, selector: string): boolean {
  if (selector.startsWith("button.")) {
    return (
      node.tagName === "button" && node.classList.contains(selector.slice(7))
    );
  }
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

  addEventListener(): void {}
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
  const settings = makeDefaultSettings(options?.settings);
  const navigations: Route[] = [];
  const updateDraftCalls: Array<{
    key: string;
    value: unknown;
    save?: string | undefined;
  }> = [];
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
  const toasts: string[] = [];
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

  const ctx: ScreenContext = {
    data: {
      status: {
        appVersion: "0.1.0",
        bunVersion: "1.4.5",
        startedAt: Date.now() - 100_000,
        uptimeSeconds: 100,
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
      karmaUsersLoaded: true,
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
      mcpServers: null,
      mcpServersLoaded: false,
      mcpServersLoading: false,
      mcpServersError: null,
      reminders: null,
      remindersLoading: false,
      remindersError: null,
      mcpBusy: false,
      mcpTestingId: null,
      reminderBusyId: null,
      proactiveSummary: {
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
      proactiveHealth: null,
      proactiveTriggers: [],
      proactiveFilter: "all",
      proactiveLoaded: false,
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
      updateDraftCalls.push({ key, value, save: opts?.save });
      if (opts?.rerender) {
        root = renderFn();
      }
    },
    updateDraftBatch: () => {},
    flushSave: () => {},
    rerender: () => {
      root = renderFn();
    },
    showToast: (msg) => {
      toasts.push(msg);
    },
    resetAllSettings: async () => {},
    reapplyGroupSettings: async () => {},
    refreshThreads: async () => {},
    compactThread: async () => {},
    clearThread: async () => {},
    loadModelCatalog: async () => {},
    loadTranscriptionModels: async () => {},
    loadModelEndpoints: async () => {},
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
    loadMcpServers: async () => {},
    createMcpServer: async () => ({ ok: false, error: "not mocked" }),
    updateMcpServer: async () => ({ ok: false, error: "not mocked" }),
    deleteMcpServer: async () => false,
    testMcpServer: async () => null,
    loadReminders: async () => {},
    cancelReminder: async () => false,
    loadProactiveTriggers: async () => {},
    clearProactiveTriggers: async () => false,
  };

  root = renderFn();

  return {
    ctx,
    getRoot: () => root!,
    navigations,
    updateDraftCalls,
    adjustCalls,
    resetCalls,
    loadUsersCalls,
    loadDecisionModelCalls,
    loadUserDetailCalls,
    toasts,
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
  resetKarmaScreenState();
});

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
