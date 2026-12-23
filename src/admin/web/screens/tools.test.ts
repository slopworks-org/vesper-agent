import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminMcpServer, AdminReminder } from "../../types.ts";
import type { Route } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import { renderToolsScreen, resetToolsScreenState } from "./tools.ts";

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

function makeServer(
  overrides: Partial<AdminMcpServer> & { id: string; name: string },
): AdminMcpServer {
  return {
    url: "https://mcp.example/v1",
    authHeaderName: null,
    hasAuthHeader: false,
    authHeaderMasked: null,
    enabled: true,
    timeoutMs: 15_000,
    toolAccessMode: "all",
    toolList: [],
    discoveredTools: [],
    activeToolCount: 0,
    lastStatus: "unknown",
    lastError: null,
    lastCheckedAt: null,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_000_000,
    ...overrides,
  };
}

function makeReminder(
  overrides: Partial<AdminReminder> & { id: number; message: string },
): AdminReminder {
  return {
    threadKey: "-1001",
    chatId: -1001,
    topicId: null,
    createdByName: "Maya",
    dueAt: Date.now() + 7_200_000,
    createdAt: Date.now() - 60_000,
    ...overrides,
  };
}

function createHarness(options?: {
  settings?: Partial<RuntimeSettings>;
  dataOverrides?: Partial<ScreenContext["data"]>;
  renderMode?: "tools" | "home";
}) {
  const settings = makeDefaultSettings(options?.settings);
  const navigations: Route[] = [];
  const toasts: string[] = [];
  const updateCalls: Array<{ key: string; value: unknown }> = [];
  const cancelCalls: number[] = [];
  const loadRemindersCalls: Array<boolean | undefined> = [];
  let root: MockElement | undefined;

  const renderFn = () =>
    options?.renderMode === "home"
      ? (renderHomeScreen(ctx) as unknown as MockElement)
      : (renderToolsScreen(ctx) as unknown as MockElement);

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
        enabled: settings.toolsEnabled,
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
    errors: {},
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
    loadReminders: async (force) => {
      loadRemindersCalls.push(force);
    },
    cancelReminder: async (id) => {
      cancelCalls.push(id);
      return true;
    },
    loadProactiveTriggers: async () => {},
    clearProactiveTriggers: async () => false,
  };

  root = renderFn();

  return {
    ctx,
    get root() {
      return root!;
    },
    navigations,
    toasts,
    updateCalls,
    cancelCalls,
    loadRemindersCalls,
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
  resetToolsScreenState();
});

function getToolsNavRow(root: MockElement): MockElement {
  const agentSection = findSectionByHeader(root, "Agent")!;
  return agentSection
    .querySelectorAll("button")
    .find(
      (btn) =>
        btn.querySelector(".tg-row-label")?.textContent === "Tools & MCP",
    )!;
}

describe("Home screen Tools & MCP row", () => {
  test("shows Off, MCP error, built-in + MCP, built-in only, and None active states", () => {
    const offH = createHarness({
      renderMode: "home",
      settings: { toolsEnabled: false },
    });
    const offRow = getToolsNavRow(offH.root);
    expect(offRow.querySelector(".tg-row-value")?.textContent).toBe("Off");
    offRow.click();
    expect(offH.navigations).toEqual([{ name: "tools" }]);

    const errH = createHarness({
      renderMode: "home",
      dataOverrides: {
        mcpServers: [
          makeServer({
            id: "s1",
            name: "Linear",
            enabled: true,
            lastStatus: "error",
            lastError: "Timeout",
          }),
        ],
      },
    });
    expect(
      getToolsNavRow(errH.root).querySelector(".tg-row-value")?.textContent,
    ).toBe("MCP error");

    const comboH = createHarness({
      renderMode: "home",
      dataOverrides: {
        mcpServers: [
          makeServer({
            id: "s1",
            name: "GitHub",
            enabled: true,
            lastStatus: "ok",
            activeToolCount: 2,
          }),
        ],
      },
    });
    expect(
      getToolsNavRow(comboH.root).querySelector(".tg-row-value")?.textContent,
    ).toBe("3 built-in · 1 MCP");

    const builtinOnlyH = createHarness({
      renderMode: "home",
      settings: { toolRemindersEnabled: false },
    });
    expect(
      getToolsNavRow(builtinOnlyH.root).querySelector(".tg-row-value")
        ?.textContent,
    ).toBe("2 built-in");

    const noneH = createHarness({
      renderMode: "home",
      settings: {
        toolWebSearchEnabled: false,
        toolUrlFetchEnabled: false,
        toolRemindersEnabled: false,
      },
    });
    expect(
      getToolsNavRow(noneH.root).querySelector(".tg-row-value")?.textContent,
    ).toBe("None active");
  });
});

describe("renderToolsScreen", () => {
  test("hides all detail sections when toolsEnabled is false", () => {
    const h = createHarness({ settings: { toolsEnabled: false } });
    expect(findSectionByHeader(h.root, "Tool Use")).toBeDefined();
    expect(findSectionByHeader(h.root, "Execution Limits")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Built-in Tools")).toBeUndefined();
    expect(findSectionByHeader(h.root, "MCP Servers")).toBeUndefined();

    // Toggling on reveals all sections
    const toggle = findToggleInput(
      findSectionByHeader(h.root, "Tool Use")!,
      "Enable Tool Use",
    );
    toggle.checked = true;
    toggle.dispatch("change");
    expect(h.ctx.data.draft.toolsEnabled).toBe(true);
    expect(findSectionByHeader(h.root, "Execution Limits")).toBeDefined();
    expect(findSectionByHeader(h.root, "Built-in Tools")).toBeDefined();
    expect(findSectionByHeader(h.root, "MCP Servers")).toBeDefined();
  });

  test("renders OpenRouter Web Search and URL Fetch UI without Search Provider picker and manages URL Fetch domain lists", () => {
    const h = createHarness();
    const builtin = findSectionByHeader(h.root, "Built-in Tools")!;
    const providerRow = builtin
      .querySelectorAll("button")
      .find(
        (btn) =>
          btn.querySelector(".tg-row-label")?.textContent === "Search Provider",
      );
    expect(providerRow).toBeUndefined();

    const subtitles = builtin
      .querySelectorAll(".tg-row-subtitle")
      .map((el) => el.textContent);
    expect(subtitles).toContain(
      "Search the web via OpenRouter for current information",
    );
    expect(subtitles).toContain("Fetch web pages and PDFs via OpenRouter");

    // Allowed Domains: footer copy, reject invalid, normalize valid, reject duplicate, remove
    let allowedSection = findSectionByHeader(h.root, "Allowed Domains")!;
    expect(
      allowedSection.querySelector(".tg-section-footer")?.textContent,
    ).toBe("Leave empty to allow all public domains via OpenRouter web fetch.");
    let allowedInput = allowedSection.querySelector(".tg-inline-input")!;
    allowedInput.value = "localhost";
    allowedInput.dispatch("input");
    allowedSection.querySelector(".tg-primary-btn-sm")!.click();

    allowedSection = findSectionByHeader(h.root, "Allowed Domains")!;
    expect(
      allowedSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toContain("valid hostname");

    allowedInput = allowedSection.querySelector(".tg-inline-input")!;
    allowedInput.value = "  Docs.GitHub.COM ";
    allowedInput.dispatch("input");
    allowedSection.querySelector(".tg-primary-btn-sm")!.click();
    expect(h.ctx.data.draft.toolUrlFetchAllowedDomains).toEqual([
      "docs.github.com",
    ]);

    // Duplicate toast
    allowedSection = findSectionByHeader(h.root, "Allowed Domains (1)")!;
    allowedInput = allowedSection.querySelector(".tg-inline-input")!;
    allowedInput.value = "docs.github.com";
    allowedInput.dispatch("input");
    allowedSection.querySelector(".tg-primary-btn-sm")!.click();
    expect(h.toasts).toContain("Domain already in allowlist");

    // Remove item
    allowedSection = findSectionByHeader(h.root, "Allowed Domains (1)")!;
    const removeBtn = allowedSection.querySelector(
      '[aria-label="Remove docs.github.com"]',
    )!;
    removeBtn.click();
    expect(h.ctx.data.draft.toolUrlFetchAllowedDomains).toEqual([]);
  });

  test("renders MCP servers with statuses, navigates on tap/+ Add, and cancels pending reminders", () => {
    const h = createHarness({
      dataOverrides: {
        mcpServers: [
          makeServer({
            id: "gh-1",
            name: "GitHub Docs",
            url: "https://mcp.github.example/v1",
            enabled: true,
            lastStatus: "ok",
            activeToolCount: 2,
          }),
          makeServer({
            id: "lin-1",
            name: "Linear",
            url: "https://mcp.linear.example/mcp",
            enabled: true,
            lastStatus: "error",
            lastError: "Connection timed out",
          }),
          makeServer({
            id: "paused-1",
            name: "Staging",
            enabled: false,
            lastStatus: "ok",
          }),
        ],
        reminders: [
          makeReminder({
            id: 42,
            message: "Check Q3 deploy metrics",
            createdByName: "Maya",
          }),
        ],
      },
    });

    const mcpSection = findSectionByHeader(h.root, "MCP Servers (3)")!;
    const addBtn = mcpSection.querySelector(".tg-text-btn")!;
    expect(addBtn.textContent).toBe("+ Add");
    addBtn.click();
    expect(h.navigations).toEqual([{ name: "mcp-server", serverId: "new" }]);

    const serverButtons = mcpSection
      .querySelectorAll("button")
      .filter((btn) => btn.classList.contains("tg-row--interactive"));
    expect(serverButtons).toHaveLength(3);
    expect(serverButtons[0]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Active",
    );
    expect(serverButtons[1]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Error",
    );
    expect(serverButtons[2]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Paused",
    );

    serverButtons[0]!.click();
    expect(h.navigations.at(-1)).toEqual({
      name: "mcp-server",
      serverId: "gh-1",
    });

    const remSection = findSectionByHeader(h.root, "Pending Reminders (1)")!;
    const refreshBtn = remSection.querySelector(
      ".tg-section-header .tg-text-btn",
    );
    const headerButtons = remSection
      .querySelector(".tg-section-header")!
      .querySelectorAll("button");
    headerButtons[0]!.click();
    expect(h.loadRemindersCalls).toEqual([true]);
    expect(refreshBtn).toBeNull(); // header uses flat query in mock; verify direct header button worked

    const cancelBtn = remSection.querySelector(
      '[aria-label="Cancel reminder #42"]',
    )!;
    cancelBtn.click();
    expect(h.cancelCalls).toEqual([42]);
  });
});
