import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminModelInfo } from "../../types.ts";
import type { ModelEndpointsEntry } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import { cleanupModelScreen, renderModelScreen } from "./model.ts";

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

class MockTextNode {
  textContent: string;

  constructor(text: string) {
    this.textContent = text;
  }
}

class MockElement {
  readonly tagName: string;
  readonly classList = new MockClassList();
  readonly children: MockElement[] = [];
  readonly childNodes: Array<MockElement | MockTextNode> = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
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
  title = "";
  autocapitalize = "";
  autocomplete = "";
  spellcheck = false;
  tabIndex = 0;

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(value: string) {
    this.classList.syncFromString(value);
  }

  get textContent(): string {
    if (this.childNodes.length === 0) {
      return this.ownText;
    }
    return (
      this.ownText + this.childNodes.map((child) => child.textContent).join("")
    );
  }

  set textContent(value: string) {
    this.ownText = value;
    this.children.length = 0;
    this.childNodes.length = 0;
  }

  get lastElementChild(): MockElement | null {
    return this.children.at(-1) ?? null;
  }

  appendChild<T extends MockElement | MockTextNode>(child: T): T {
    this.childNodes.push(child);
    if (child instanceof MockElement) {
      this.children.push(child);
    }
    return child;
  }

  append(...nodes: Array<MockElement | MockTextNode>): void {
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  replaceChildren(...nodes: Array<MockElement | MockTextNode>): void {
    this.children.length = 0;
    this.childNodes.length = 0;
    this.ownText = "";
    this.append(...nodes);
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

  insertAdjacentHTML(_position: string, html: string): void {
    const classMatch = /class="([^"]+)"/.exec(html);
    const stub = new MockElement("svg");
    if (classMatch?.[1]) {
      stub.className = classMatch[1];
    }
    this.appendChild(stub);
  }

  addEventListener(
    type: string,
    listener: (event: Record<string, unknown>) => void,
  ): void {
    const existing = this.listeners.get(type);
    if (existing) {
      existing.push(listener);
    } else {
      this.listeners.set(type, [listener]);
    }
  }

  dispatchEvent(type: string, event: Record<string, unknown> = {}): void {
    const payload = {
      target: this,
      preventDefault() {},
      ...event,
    };
    for (const listener of this.listeners.get(type) ?? []) {
      listener(payload);
    }
  }

  click(): void {
    if (this.disabled) {
      return;
    }
    this.dispatchEvent("click");
  }

  focus(): void {
    mockDocument.activeElement = this;
  }

  contains(target: unknown): boolean {
    if (target === this) {
      return true;
    }
    return this.children.some((child) => child.contains(target));
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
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

const mockDocument = {
  activeElement: null as MockElement | null,
  createElement(tag: string): MockElement {
    return new MockElement(tag);
  },
  createTextNode(text: string): MockTextNode {
    return new MockTextNode(text);
  },
  addEventListener(): void {},
  removeEventListener(): void {},
};

const originalDocument = (globalThis as Record<string, unknown>).document;
const originalWindow = (globalThis as Record<string, unknown>).window;

beforeAll(() => {
  (globalThis as Record<string, unknown>).document = mockDocument;
  (globalThis as Record<string, unknown>).window = {};
});

afterEach(() => {
  cleanupModelScreen();
});

afterAll(() => {
  if (originalDocument === undefined) {
    delete (globalThis as Record<string, unknown>).document;
  } else {
    (globalThis as Record<string, unknown>).document = originalDocument;
  }
  if (originalWindow === undefined) {
    delete (globalThis as Record<string, unknown>).window;
  } else {
    (globalThis as Record<string, unknown>).window = originalWindow;
  }
});

function makeSettings(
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

function createHarness(options?: {
  settings?: Partial<RuntimeSettings>;
  modelCatalog?: AdminModelInfo[];
  modelEndpointsByModel?: Map<string, ModelEndpointsEntry>;
}) {
  const settings = makeSettings(options?.settings);
  const updates: Array<{
    key: string;
    value: unknown;
    save?: string | undefined;
  }> = [];
  const toasts: string[] = [];
  let root: MockElement = new MockElement("div");

  const ctx: ScreenContext = {
    data: {
      status: {
        appVersion: "0.1.0",
        bunVersion: "1.4.0",
        startedAt: Date.now(),
        uptimeSeconds: 10,
        ownerId: 1,
        webAppUrl: "https://example.com",
        databasePath: ":memory:",
        dbSizeBytes: null,
        bot: {
          id: 1,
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
      draft: { ...settings },
      defaults: makeSettings(),
      overriddenKeys: [],
      coreInstructions: "",
      threads: [],
      knownUsers: [],
      threadDetails: new Map(),
      modelCatalog: options?.modelCatalog ?? [],
      modelCatalogStatus: "ready",
      transcriptionModels: [],
      transcriptionModelsStatus: "idle",
      modelEndpointsByModel: options?.modelEndpointsByModel ?? new Map(),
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
    },
    errors: {},
    navigate: () => {},
    rerender: () => {
      root = renderModelScreen(ctx) as unknown as MockElement;
    },
    updateDraft: (key, value, opts) => {
      updates.push({ key, value, save: opts?.save });
      (ctx.data.draft as unknown as Record<string, unknown>)[key] = value;
      if (opts?.rerender) {
        root = renderModelScreen(ctx) as unknown as MockElement;
      }
    },
    updateDraftBatch: (patch, opts) => {
      for (const [key, value] of Object.entries(patch)) {
        updates.push({ key, value, save: opts?.save });
        (ctx.data.draft as unknown as Record<string, unknown>)[key] = value;
      }
      if (opts?.rerender) {
        root = renderModelScreen(ctx) as unknown as MockElement;
      }
    },
    flushSave: () => {},
    resetAllSettings: async () => {},
    loadModelCatalog: async () => {},
    loadTranscriptionModels: async () => {},
    loadModelEndpoints: async () => {},
    loadKarmaUsers: async () => {},
    loadDecisionModels: async () => {},
    loadKarmaUserDetail: async () => {},
    adjustKarmaUser: async () => false,
    resetKarmaUser: async () => false,
    loadMcpServers: async () => {},
    createMcpServer: async () => ({ ok: false, error: "not mocked" }),
    updateMcpServer: async () => ({ ok: false, error: "not mocked" }),
    deleteMcpServer: async () => false,
    testMcpServer: async () => null,
    loadReminders: async () => {},
    cancelReminder: async () => false,
    loadProactiveTriggers: async () => {},
    clearProactiveTriggers: async () => false,
    refreshThreads: async () => {},
    compactThread: async () => {},
    clearThread: async () => {},
    reapplyGroupSettings: async () => {},
    showToast: (message) => {
      toasts.push(message);
    },
  };

  root = renderModelScreen(ctx) as unknown as MockElement;
  return { ctx, getRoot: () => root, updates, toasts };
}

function findNavRowsByLabel(root: MockElement, label: string): MockElement[] {
  return root
    .querySelectorAll(".tg-row--interactive")
    .filter((row) => row.querySelector(".tg-row-label")?.textContent === label);
}

describe("admin model screen reasoning effort and service tier pickers", () => {
  test("renders default Reasoning Effort and Service Tier rows for primary and compaction models", () => {
    const h = createHarness();
    const root = h.getRoot();

    const effortRows = findNavRowsByLabel(root, "Reasoning Effort");
    expect(effortRows).toHaveLength(2);
    expect(effortRows[0]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Default",
    );
    expect(effortRows[1]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Off",
    );

    const tierRows = findNavRowsByLabel(root, "Service Tier");
    expect(tierRows).toHaveLength(2);
    expect(tierRows[0]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Auto",
    );
    expect(tierRows[1]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Auto",
    );
  });

  test("opens Reasoning Effort sheet for primary model and saves selected effort immediately", () => {
    const h = createHarness();
    const primaryEffortRow = findNavRowsByLabel(
      h.getRoot(),
      "Reasoning Effort",
    )[0]!;
    primaryEffortRow.click();

    const dialog = h.getRoot().querySelector("dialog");
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-label")).toBe("Reasoning Effort");

    const options = dialog!.querySelectorAll('[role="radio"]');
    expect(options).toHaveLength(8);
    expect(options[0]!.getAttribute("aria-checked")).toBe("true");

    const highOption = options.find(
      (opt) => opt.querySelector(".tg-row-label")?.textContent === "High",
    );
    expect(highOption).toBeDefined();
    highOption!.click();

    expect(h.ctx.data.draft.modelReasoningEffort).toBe("high");
    expect(h.updates).toContainEqual({
      key: "modelReasoningEffort",
      value: "high",
      save: "immediate",
    });
    expect(h.getRoot().querySelector("dialog")).toBeNull();
    expect(
      findNavRowsByLabel(h.getRoot(), "Reasoning Effort")[0]!.querySelector(
        ".tg-row-value",
      )?.textContent,
    ).toBe("High");
  });

  test("opens Service Tier sheet for primary and compaction models and saves immediately", () => {
    const h = createHarness();

    // Primary service tier -> Priority
    const primaryTierRow = findNavRowsByLabel(h.getRoot(), "Service Tier")[0]!;
    primaryTierRow.click();
    const primaryDialog = h.getRoot().querySelector("dialog")!;
    expect(primaryDialog.getAttribute("aria-label")).toBe("Service Tier");

    const priorityOption = primaryDialog
      .querySelectorAll('[role="radio"]')
      .find(
        (opt) => opt.querySelector(".tg-row-label")?.textContent === "Priority",
      );
    expect(priorityOption).toBeDefined();
    priorityOption!.click();

    expect(h.ctx.data.draft.modelServiceTier).toBe("priority");
    expect(h.updates).toContainEqual({
      key: "modelServiceTier",
      value: "priority",
      save: "immediate",
    });
    expect(
      findNavRowsByLabel(h.getRoot(), "Service Tier")[0]!.querySelector(
        ".tg-row-value",
      )?.textContent,
    ).toBe("Priority");

    // Compaction service tier -> Flex
    const compactionTierRow = findNavRowsByLabel(
      h.getRoot(),
      "Service Tier",
    )[1]!;
    compactionTierRow.click();
    const compactionDialog = h.getRoot().querySelector("dialog")!;
    expect(compactionDialog.getAttribute("aria-label")).toBe("Compaction Tier");

    const flexOption = compactionDialog
      .querySelectorAll('[role="radio"]')
      .find(
        (opt) => opt.querySelector(".tg-row-label")?.textContent === "Flex",
      );
    expect(flexOption).toBeDefined();
    flexOption!.click();

    expect(h.ctx.data.draft.compactionServiceTier).toBe("flex");
    expect(
      findNavRowsByLabel(h.getRoot(), "Service Tier")[1]!.querySelector(
        ".tg-row-value",
      )?.textContent,
    ).toBe("Flex");

    // Compaction effort -> Low
    const compactionEffortRow = findNavRowsByLabel(
      h.getRoot(),
      "Reasoning Effort",
    )[1]!;
    compactionEffortRow.click();
    const effortDialog = h.getRoot().querySelector("dialog")!;
    expect(effortDialog.getAttribute("aria-label")).toBe("Compaction Effort");

    const lowOption = effortDialog
      .querySelectorAll('[role="radio"]')
      .find((opt) => opt.querySelector(".tg-row-label")?.textContent === "Low");
    expect(lowOption).toBeDefined();
    lowOption!.click();

    expect(h.ctx.data.draft.compactionReasoningEffort).toBe("low");
    expect(
      findNavRowsByLabel(h.getRoot(), "Reasoning Effort")[1]!.querySelector(
        ".tg-row-value",
      )?.textContent,
    ).toBe("Low");
  });

  test("summarizes non-default effort and service tier on the Home screen AI & Model row", () => {
    const h = createHarness({
      settings: {
        modelReasoningEffort: "high",
        modelServiceTier: "priority",
      },
    });
    const home = renderHomeScreen(h.ctx) as unknown as MockElement;
    const modelRow = findNavRowsByLabel(home, "AI & Model")[0]!;
    expect(modelRow.querySelector(".tg-row-subtitle")?.textContent).toBe(
      "High effort · Priority",
    );

    h.ctx.data.draft.modelProvider = "parasail/fast";
    h.ctx.data.draft.modelReasoningEffort = "none";
    h.ctx.data.draft.modelServiceTier = "auto";
    const homeWithProvider = renderHomeScreen(h.ctx) as unknown as MockElement;
    const modelRowWithProvider = findNavRowsByLabel(
      homeWithProvider,
      "AI & Model",
    )[0]!;
    expect(
      modelRowWithProvider.querySelector(".tg-row-subtitle")?.textContent,
    ).toBe("parasail/fast · Reasoning off");
  });

  test("filters Reasoning Effort and Service Tier pickers to the selected model's capabilities", () => {
    const modelCatalog: AdminModelInfo[] = [
      {
        id: "deepseek/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        contextLength: 128_000,
        supportsImages: false,
        reasoning: {
          mandatory: false,
          defaultEnabled: true,
          defaultEffort: "high",
          supportedEfforts: ["none", "low", "high", "max"],
        },
      },
      {
        id: "deepseek/deepseek-r1",
        name: "DeepSeek R1",
        contextLength: 163_840,
        supportsImages: false,
        reasoning: {
          mandatory: true,
          defaultEnabled: true,
          defaultEffort: "high",
          supportedEfforts: ["low", "high"],
        },
      },
      {
        id: "meta-llama/llama-4-maverick",
        name: "Llama 4 Maverick",
        contextLength: 1_048_576,
        supportsImages: true,
        reasoning: null,
      },
    ];
    const modelEndpointsByModel = new Map<string, ModelEndpointsEntry>([
      [
        "deepseek/deepseek-v4.1-flash",
        {
          status: "ready",
          cachedAt: 1,
          endpoints: [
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
              tag: "parasail/fast",
              providerName: "Parasail",
              quantization: "fp8",
              serviceTier: "priority",
              contextLength: 1_048_576,
              promptPricePerMillion: 0.45,
              completionPricePerMillion: 1.8,
              latencyMsP50: 550,
              throughputTpsP50: 162,
              uptimePercent: 100,
              status: 0,
            },
          ],
        },
      ],
      [
        "meta-llama/llama-4-maverick",
        {
          status: "ready",
          cachedAt: 1,
          endpoints: [
            {
              tag: "deepinfra/fp8",
              providerName: "DeepInfra",
              quantization: "fp8",
              serviceTier: null,
              contextLength: 1_048_576,
              promptPricePerMillion: 0.15,
              completionPricePerMillion: 0.6,
              latencyMsP50: 400,
              throughputTpsP50: 120,
              uptimePercent: 99.9,
              status: 0,
            },
          ],
        },
      ],
    ]);

    const h = createHarness({
      modelCatalog,
      modelEndpointsByModel,
    });

    // Primary effort row displays model's concrete default ("Default (High)")
    const primaryEffortRow = findNavRowsByLabel(
      h.getRoot(),
      "Reasoning Effort",
    )[0]!;
    expect(primaryEffortRow.querySelector(".tg-row-value")?.textContent).toBe(
      "Default (High)",
    );

    primaryEffortRow.click();
    const effortLabels = h
      .getRoot()
      .querySelector("dialog")!
      .querySelectorAll('[role="radio"]')
      .map((opt) => opt.querySelector(".tg-row-label")?.textContent);
    expect(effortLabels).toEqual([
      "Default (High)",
      "Off",
      "Low",
      "High",
      "Max",
    ]);

    // Dismiss by picking High, then check Service Tier sheet only offers Auto, Standard, Priority
    h.getRoot()
      .querySelector("dialog")!
      .querySelectorAll('[role="radio"]')[3]!
      .click();
    const primaryTierRow = findNavRowsByLabel(h.getRoot(), "Service Tier")[0]!;
    primaryTierRow.click();
    const tierLabels = h
      .getRoot()
      .querySelector("dialog")!
      .querySelectorAll('[role="radio"]')
      .map((opt) => opt.querySelector(".tg-row-label")?.textContent);
    expect(tierLabels).toEqual(["Auto", "Standard", "Priority"]);

    // Non-reasoning + standard-only model renders informational rows instead of pickers
    const nonReasoning = createHarness({
      settings: {
        model: "meta-llama/llama-4-maverick",
        modelReasoningEffort: null,
        compactionReasoningEffort: null,
      },
      modelCatalog,
      modelEndpointsByModel,
    });
    const infoRows = nonReasoning.getRoot().querySelectorAll(".tg-row");
    const effortInfo = infoRows.find(
      (row) =>
        row.querySelector(".tg-row-label")?.textContent === "Reasoning Effort",
    );
    expect(effortInfo?.querySelector(".tg-row-value")?.textContent).toBe(
      "Not supported",
    );
    const tierInfo = infoRows.find(
      (row) =>
        row.querySelector(".tg-row-label")?.textContent === "Service Tier",
    );
    expect(tierInfo?.querySelector(".tg-row-value")?.textContent).toBe(
      "Standard only",
    );

    // Mandatory reasoning model flags unsupported compaction "Off" and hides Off from allowed options
    const mandatory = createHarness({
      settings: {
        model: "deepseek/deepseek-r1",
        compactionReasoningEffort: "none",
      },
      modelCatalog,
      modelEndpointsByModel,
    });
    const compactionEffortRow = findNavRowsByLabel(
      mandatory.getRoot(),
      "Reasoning Effort",
    )[1]!;
    expect(
      compactionEffortRow.querySelector(".tg-row-value")?.textContent,
    ).toBe("Off · Unsupported");
    compactionEffortRow.click();
    const mandatoryLabels = mandatory
      .getRoot()
      .querySelector("dialog")!
      .querySelectorAll('[role="radio"]')
      .map((opt) => opt.querySelector(".tg-row-label")?.textContent);
    expect(mandatoryLabels).toEqual([
      "Default (High)",
      "Low",
      "High",
      "Off (Unsupported)",
    ]);
  });

  test("resets incompatible reasoning effort when switching to a model that does not support it", () => {
    const modelCatalog: AdminModelInfo[] = [
      {
        id: "openai/gpt-5.4",
        name: "GPT-5.4",
        contextLength: 400_000,
        supportsImages: true,
        reasoning: {
          mandatory: false,
          defaultEnabled: false,
          defaultEffort: "medium",
          supportedEfforts: ["none", "low", "medium", "high", "xhigh"],
        },
      },
      {
        id: "deepseek/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        contextLength: 128_000,
        supportsImages: false,
        reasoning: {
          mandatory: false,
          defaultEnabled: true,
          defaultEffort: "high",
          supportedEfforts: ["none", "low", "high", "max"],
        },
      },
    ];

    const h = createHarness({
      settings: {
        model: "openai/gpt-5.4",
        modelReasoningEffort: "medium",
      },
      modelCatalog,
    });

    // Clear and search in primary combobox, then pick DeepSeek V4.1 Flash (which does not support "medium")
    const clearBtn = h.getRoot().querySelector(".tg-model-clear-btn")!;
    clearBtn.click();
    const deepseekOption = h
      .getRoot()
      .querySelectorAll('[role="option"]')
      .find((opt) => opt.textContent.includes("deepseek/deepseek-v4.1-flash"));
    expect(deepseekOption).toBeDefined();
    deepseekOption!.click();

    expect(h.ctx.data.draft.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(h.ctx.data.draft.modelReasoningEffort).toBeNull();
    expect(h.toasts).toEqual(["Reasoning effort reset for new model"]);
  });

  test("renders trailing modality icons, icon legend, and two-line closed summary with supportsImages fallback", () => {
    const modelCatalog: AdminModelInfo[] = [
      {
        id: "google/gemini-2.5-pro",
        name: "Google: Gemini 2.5 Pro",
        contextLength: 1_048_576,
        supportsImages: true,
        inputModalities: ["text", "file", "video", "image", "audio"],
      },
      {
        id: "anthropic/claude-sonnet-4.6",
        name: "Anthropic: Claude Sonnet 4.6",
        contextLength: 1_000_000,
        supportsImages: true,
        inputModalities: ["text", "image", "file"],
      },
      {
        id: "vendor/legacy-vision",
        name: "Legacy Vision Model",
        contextLength: 128_000,
        supportsImages: true,
      },
      {
        id: "vendor/text-only",
        name: "Text Only Model",
        contextLength: 64_000,
        supportsImages: false,
        inputModalities: ["text"],
      },
      {
        id: "vendor/custom-modality",
        name: "Custom Modality Model",
        contextLength: 64_000,
        supportsImages: false,
        inputModalities: ["text", "sensor"],
      },
    ];

    // Closed summary includes model name, "<ctx> ctx", and non-text modalities in canonical order
    const geminiHarness = createHarness({
      settings: { model: "google/gemini-2.5-pro" },
      modelCatalog,
    });
    const geminiMeta = geminiHarness.getRoot().querySelector(".tg-model-meta")!;
    expect(geminiMeta.hidden).toBe(false);
    expect(geminiMeta.getAttribute("aria-live")).toBe("polite");
    expect(geminiMeta.querySelector(".tg-model-meta-name")?.textContent).toBe(
      "Google: Gemini 2.5 Pro",
    );
    expect(geminiMeta.querySelector(".tg-model-meta-ctx")?.textContent).toBe(
      "1.0M ctx",
    );
    expect(
      geminiMeta.querySelector(".tg-model-meta-details")?.textContent,
    ).toBe("Vision · Audio · Video · Files");

    // Legend is hidden while dropdown is closed
    const primaryLegend = geminiHarness
      .getRoot()
      .querySelector(".tg-model-legend")!;
    expect(primaryLegend.hidden).toBe(true);

    // Closed summary falls back to supportsImages when inputModalities is omitted
    const legacyHarness = createHarness({
      settings: { model: "vendor/legacy-vision" },
      modelCatalog,
    });
    const legacyMeta = legacyHarness.getRoot().querySelector(".tg-model-meta")!;
    expect(legacyMeta.querySelector(".tg-model-meta-name")?.textContent).toBe(
      "Legacy Vision Model",
    );
    expect(legacyMeta.querySelector(".tg-model-meta-ctx")?.textContent).toBe(
      "128k ctx",
    );
    expect(
      legacyMeta.querySelector(".tg-model-meta-details")?.textContent,
    ).toBe("Vision");

    // Closed summary renders "Text only" for models without non-text modalities
    const textOnlyHarness = createHarness({
      settings: { model: "vendor/text-only" },
      modelCatalog,
    });
    const textOnlyMeta = textOnlyHarness
      .getRoot()
      .querySelector(".tg-model-meta")!;
    expect(textOnlyMeta.querySelector(".tg-model-meta-name")?.textContent).toBe(
      "Text Only Model",
    );
    expect(textOnlyMeta.querySelector(".tg-model-meta-ctx")?.textContent).toBe(
      "64k ctx",
    );
    expect(
      textOnlyMeta.querySelector(".tg-model-meta-details")?.textContent,
    ).toBe("Text only");

    // Focusing input opens dropdown with selected checkmark in title and visible legend
    const primaryInput = geminiHarness
      .getRoot()
      .querySelector('[role="combobox"]')!;
    primaryInput.dispatchEvent("focus");
    expect(primaryLegend.hidden).toBe(false);
    expect(
      primaryLegend
        .querySelectorAll(".tg-model-legend-item")
        .map((item) => item.textContent),
    ).toEqual(["Vision", "Audio", "Video", "Files"]);
    expect(
      primaryLegend.querySelectorAll(".tg-model-modality-icon"),
    ).toHaveLength(4);

    const focusedSelectedOpt = geminiHarness
      .getRoot()
      .querySelectorAll('[role="option"]')
      .find(
        (opt) =>
          opt.querySelector(".tg-model-option-id")?.textContent ===
          "google/gemini-2.5-pro",
      )!;
    expect(focusedSelectedOpt.getAttribute("aria-selected")).toBe("true");
    expect(
      focusedSelectedOpt
        .querySelector(".tg-model-option-title")
        ?.querySelector(".tg-model-option-check"),
    ).not.toBeNull();

    // Clear input so all catalog models render in dropdown
    const clearBtn = geminiHarness
      .getRoot()
      .querySelector(".tg-model-clear-btn")!;
    clearBtn.click();
    expect(primaryLegend.hidden).toBe(false);

    const options = geminiHarness.getRoot().querySelectorAll('[role="option"]');
    const findOption = (id: string) =>
      options.find(
        (opt) => opt.querySelector(".tg-model-option-id")?.textContent === id,
      )!;

    // Gemini option: context length on top right, monospace id, all 4 monochrome icons
    const geminiOpt = findOption("google/gemini-2.5-pro");
    expect(geminiOpt.querySelector(".tg-model-option-name")?.textContent).toBe(
      "Google: Gemini 2.5 Pro",
    );
    expect(geminiOpt.querySelector(".tg-model-option-ctx")?.textContent).toBe(
      "1.0M",
    );
    expect(geminiOpt.querySelector(".tg-model-option-id")?.textContent).toBe(
      "google/gemini-2.5-pro",
    );
    const geminiIcons = geminiOpt.querySelector(".tg-model-option-icons")!;
    expect(geminiIcons.getAttribute("role")).toBe("img");
    expect(geminiIcons.getAttribute("aria-label")).toBe(
      "Vision, Audio, Video, Files",
    );
    expect(
      geminiIcons.querySelectorAll(".tg-model-modality-icon"),
    ).toHaveLength(4);
    expect(
      geminiIcons.querySelector(".tg-model-modality-icon--image"),
    ).not.toBeNull();
    expect(
      geminiIcons.querySelector(".tg-model-modality-icon--audio"),
    ).not.toBeNull();
    expect(
      geminiIcons.querySelector(".tg-model-modality-icon--video"),
    ).not.toBeNull();
    expect(
      geminiIcons.querySelector(".tg-model-modality-icon--file"),
    ).not.toBeNull();
    expect(geminiOpt.querySelector(".tg-model-option-check")).toBeNull();

    // Claude option: Vision + Files icons
    const claudeOpt = findOption("anthropic/claude-sonnet-4.6");
    expect(claudeOpt.querySelector(".tg-model-option-ctx")?.textContent).toBe(
      "1M",
    );
    const claudeIcons = claudeOpt.querySelector(".tg-model-option-icons")!;
    expect(claudeIcons.getAttribute("aria-label")).toBe("Vision, Files");
    expect(
      claudeIcons.querySelectorAll(".tg-model-modality-icon"),
    ).toHaveLength(2);
    expect(
      claudeIcons.querySelector(".tg-model-modality-icon--image"),
    ).not.toBeNull();
    expect(
      claudeIcons.querySelector(".tg-model-modality-icon--file"),
    ).not.toBeNull();

    // Legacy option (omitted inputModalities, supportsImages: true): falls back to Vision icon
    const legacyOpt = findOption("vendor/legacy-vision");
    expect(legacyOpt.querySelector(".tg-model-option-ctx")?.textContent).toBe(
      "128k",
    );
    const legacyIcons = legacyOpt.querySelector(".tg-model-option-icons")!;
    expect(legacyIcons.getAttribute("aria-label")).toBe("Vision");
    expect(
      legacyIcons.querySelectorAll(".tg-model-modality-icon"),
    ).toHaveLength(1);
    expect(
      legacyIcons.querySelector(".tg-model-modality-icon--image"),
    ).not.toBeNull();

    // Text-only option: empty icon container with aria-label="Text only"
    const textOnlyOpt = findOption("vendor/text-only");
    expect(textOnlyOpt.querySelector(".tg-model-option-ctx")?.textContent).toBe(
      "64k",
    );
    const textOnlyIcons = textOnlyOpt.querySelector(".tg-model-option-icons")!;
    expect(textOnlyIcons.getAttribute("aria-label")).toBe("Text only");
    expect(
      textOnlyIcons.querySelectorAll(".tg-model-modality-icon"),
    ).toHaveLength(0);

    // Unknown future modality renders monochrome text fallback inside icon container
    const customOpt = findOption("vendor/custom-modality");
    const customIcons = customOpt.querySelector(".tg-model-option-icons")!;
    expect(customIcons.getAttribute("aria-label")).toBe("Sensor");
    expect(
      customIcons
        .querySelectorAll(".tg-model-modality-fallback")
        .map((el) => el.textContent),
    ).toEqual(["Sensor"]);

    // Legend hides when search returns no matches, and stays hidden after Escape closes dropdown
    primaryInput.value = "nonexistent/model-xyz";
    primaryInput.dispatchEvent("input");
    expect(primaryLegend.hidden).toBe(true);

    primaryInput.dispatchEvent("keydown", { key: "Escape" });
    expect(primaryLegend.hidden).toBe(true);
  });

  test("renders catalog warning in closed summary for unknown saved model ID", () => {
    const modelCatalog: AdminModelInfo[] = [
      {
        id: "google/gemini-2.5-pro",
        name: "Google: Gemini 2.5 Pro",
        contextLength: 1_048_576,
        supportsImages: true,
        inputModalities: ["text", "image", "audio", "video", "file"],
      },
    ];

    const h = createHarness({
      settings: { model: "custom/not-in-catalog" },
      modelCatalog,
    });
    const meta = h.getRoot().querySelector(".tg-model-meta")!;
    expect(meta.hidden).toBe(false);
    expect(meta.textContent).toBe("Not in current OpenRouter catalog");
  });
});
