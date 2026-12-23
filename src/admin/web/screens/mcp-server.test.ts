import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type {
  AdminMcpServer,
  AdminMcpServerCreateInput,
  AdminMcpServerUpdateInput,
} from "../../types.ts";
import type { Route } from "../state.ts";
import type {
  McpServerMutationResult,
  ScreenContext,
} from "./context-types.ts";
import {
  renderMcpServerScreen,
  resetMcpServerScreenState,
} from "./mcp-server.ts";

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

function findInputByFieldKey(root: MockElement, key: string): MockElement {
  const input = root
    .querySelectorAll("input")
    .find((el) => el.dataset.fieldKey === key);
  if (!input) {
    throw new Error(`Input with fieldKey "${key}" not found`);
  }
  return input;
}

function findActionButton(root: MockElement, label: string): MockElement {
  const btn = root
    .querySelectorAll(".tg-row--action")
    .find((el) => el.textContent === label);
  if (!btn) {
    throw new Error(`Action button "${label}" not found`);
  }
  return btn;
}

function makeDefaultSettings(): RuntimeSettings {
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
  };
}

function makeServer(overrides: Partial<AdminMcpServer> = {}): AdminMcpServer {
  return {
    id: "github-docs-a1b2c3",
    name: "GitHub Docs",
    url: "https://mcp.github.example/v1",
    authHeaderName: "Authorization",
    hasAuthHeader: true,
    authHeaderMasked: "••••abcd",
    enabled: true,
    timeoutMs: 15_000,
    toolAccessMode: "allowlist",
    toolList: ["search_docs"],
    discoveredTools: [
      { name: "search_docs", description: "Search docs" },
      { name: "list_issues", description: "List issues" },
    ],
    activeToolCount: 1,
    lastStatus: "ok",
    lastError: null,
    lastCheckedAt: Date.now() - 120_000,
    createdAt: Date.now() - 600_000,
    updatedAt: Date.now() - 120_000,
    ...overrides,
  };
}

function createHarness(options: {
  serverId: string;
  servers?: AdminMcpServer[];
  onCreate?: (
    input: AdminMcpServerCreateInput,
  ) => Promise<McpServerMutationResult>;
  onUpdate?: (
    id: string,
    patch: AdminMcpServerUpdateInput,
  ) => Promise<McpServerMutationResult>;
}) {
  const settings = makeDefaultSettings();
  const createCalls: AdminMcpServerCreateInput[] = [];
  const updateCalls: Array<{ id: string; patch: AdminMcpServerUpdateInput }> =
    [];
  const deleteCalls: string[] = [];
  const testCalls: string[] = [];
  const navigations: Route[] = [];
  const toasts: string[] = [];
  let activeServerId = options.serverId;
  let rerenderCount = 0;
  let root: MockElement | undefined;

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
        mcpServerCount: options.servers?.length ?? 0,
        activeMcpServerCount: options.servers?.length ?? 0,
        activeMcpToolCount: 0,
        mcpErrorCount: 0,
        pendingReminderCount: 0,
      },
      mcpServers: options.servers ?? [],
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
    },
    errors: {},
    navigate: (route) => {
      navigations.push(route);
    },
    updateDraft: () => {},
    updateDraftBatch: () => {},
    flushSave: () => {},
    rerender: () => {
      rerenderCount += 1;
      root = renderMcpServerScreen(
        ctx,
        activeServerId,
      ) as unknown as MockElement;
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
    createMcpServer: async (input) => {
      createCalls.push(input);
      if (options.onCreate) {
        return options.onCreate(input);
      }
      return {
        ok: true,
        server: makeServer({
          id: "created-1",
          name: input.name,
          url: input.url,
          toolAccessMode: input.toolAccessMode ?? "all",
          toolList: input.toolList ?? [],
        }),
      };
    },
    updateMcpServer: async (id, patch) => {
      updateCalls.push({ id, patch });
      if (options.onUpdate) {
        return options.onUpdate(id, patch);
      }
      const existing =
        ctx.data.mcpServers?.find((s) => s.id === id) ?? makeServer({ id });
      return {
        ok: true,
        server: {
          ...existing,
          name: patch.name ?? existing.name,
          url: patch.url ?? existing.url,
          updatedAt: existing.updatedAt + 1_000,
        },
      };
    },
    deleteMcpServer: async (id) => {
      deleteCalls.push(id);
      return true;
    },
    testMcpServer: async (id) => {
      testCalls.push(id);
      return ctx.data.mcpServers?.find((s) => s.id === id) ?? null;
    },
    loadReminders: async () => {},
    cancelReminder: async () => true,
    loadProactiveTriggers: async () => {},
    clearProactiveTriggers: async () => false,
  };

  root = renderMcpServerScreen(ctx, options.serverId) as unknown as MockElement;

  return {
    ctx,
    get root() {
      return root!;
    },
    get rerenderCount() {
      return rerenderCount;
    },
    renderServer(nextServerId: string) {
      activeServerId = nextServerId;
      root = renderMcpServerScreen(
        ctx,
        activeServerId,
      ) as unknown as MockElement;
      return root;
    },
    createCalls,
    updateCalls,
    deleteCalls,
    testCalls,
    navigations,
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
  resetMcpServerScreenState();
});

describe("renderMcpServerScreen", () => {
  test("validates and creates a new MCP server", async () => {
    const h = createHarness({ serverId: "new" });
    expect(h.root.querySelector(".tg-subscreen-heading")?.textContent).toBe(
      "Add MCP Server",
    );
    expect(findSectionByHeader(h.root, "Danger Zone")).toBeUndefined();

    // Clicking Add Server with empty fields surfaces validation error
    findActionButton(h.root, "Add Server").click();
    await Promise.resolve();
    expect(h.createCalls).toHaveLength(0);
    const connSection = findSectionByHeader(h.root, "Connection")!;
    expect(
      connSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toContain("Server name");

    // Fill valid fields and submit
    const nameInput = findInputByFieldKey(h.root, "mcp.name");
    nameInput.value = "Docs MCP";
    nameInput.dispatch("input");

    const urlInput = findInputByFieldKey(h.root, "mcp.url");
    urlInput.value = "https://mcp.docs.example/v1";
    urlInput.dispatch("input");

    const headerName = findInputByFieldKey(h.root, "mcp.authHeaderName");
    headerName.value = "X-API-Key";
    headerName.dispatch("input");

    const headerVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    headerVal.value = "secret-key-123";
    headerVal.dispatch("input");

    findActionButton(h.root, "Add Server").click();
    await Promise.resolve();

    expect(h.createCalls).toEqual([
      {
        name: "Docs MCP",
        url: "https://mcp.docs.example/v1",
        enabled: true,
        timeoutMs: 15_000,
        toolAccessMode: "all",
        toolList: [],
        authHeaderName: "X-API-Key",
        authHeaderValue: "secret-key-123",
      },
    ]);
  });

  test("edits existing server, preserves masked secret unless cleared, manages tool allowlist, tests, and deletes", async () => {
    const server = makeServer();
    const h = createHarness({
      serverId: server.id,
      servers: [server],
    });

    // Header value input is password type with masked placeholder and empty value
    const authValueInput = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    expect(authValueInput.type).toBe("password");
    expect(authValueInput.value).toBe("");
    expect(authValueInput.placeholder).toBe("Saved (••••abcd)");

    // Discovered tools section shows Active & Filtered pills
    const discoveredSection = findSectionByHeader(
      h.root,
      "Discovered Tools (2)",
    )!;
    expect(discoveredSection).toBeDefined();
    const pills = discoveredSection
      .querySelectorAll(".tg-pill")
      .map((p) => p.textContent);
    expect(pills).toEqual(["Active", "Filtered"]);

    // Add a manual tool to allowlist
    let allowedToolsSection = findSectionByHeader(h.root, "Allowed Tools (1)")!;
    const manualInput = allowedToolsSection.querySelector(".tg-inline-input")!;
    manualInput.value = "custom_tool";
    manualInput.dispatch("input");
    allowedToolsSection.querySelector(".tg-primary-btn-sm")!.click();

    allowedToolsSection = findSectionByHeader(h.root, "Allowed Tools (2)")!;
    expect(allowedToolsSection).toBeDefined();

    // Save without touching authHeaderValue -> omits authHeaderValue so secret is preserved
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0]!.patch.toolList).toEqual([
      "search_docs",
      "custom_tool",
    ]);
    expect("authHeaderValue" in h.updateCalls[0]!.patch).toBe(false);

    // Clear Saved Header sends authHeaderName: null, authHeaderValue: null on save
    findActionButton(h.root, "Clear Saved Header").click();
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(2);
    expect(h.updateCalls[1]!.patch.authHeaderName).toBeNull();
    expect(h.updateCalls[1]!.patch.authHeaderValue).toBeNull();

    // Test & Sync Tools triggers testMcpServer
    findActionButton(h.root, "Test & Sync Tools").click();
    expect(h.testCalls).toEqual([server.id]);

    // Remove Server triggers deleteMcpServer
    findActionButton(h.root, "Remove Server…").click();
    expect(h.deleteCalls).toEqual([server.id]);
  });

  test("displays last error when server connection failed", () => {
    const broken = makeServer({
      id: "linear-1",
      name: "Linear Workspace",
      lastStatus: "error",
      lastError: "Connection timed out after 10000ms",
      discoveredTools: [],
      activeToolCount: 0,
      hasAuthHeader: false,
      authHeaderName: null,
      authHeaderMasked: null,
      toolAccessMode: "all",
      toolList: [],
    });
    const h = createHarness({
      serverId: broken.id,
      servers: [broken],
    });
    const actionsSection = findSectionByHeader(h.root, "Actions")!;
    expect(
      actionsSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toContain("Connection timed out after 10000ms");
  });

  test("rejects reserved HTTP and MCP header names case-insensitively", async () => {
    const reservedHeaders = [
      "Content-Type",
      "Mcp-Session-Id",
      "HOST",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "Accept",
      "Mcp-Protocol-Version",
    ];

    for (const header of reservedHeaders) {
      resetMcpServerScreenState();
      const h = createHarness({ serverId: "new" });

      const nameInput = findInputByFieldKey(h.root, "mcp.name");
      nameInput.value = "Docs MCP";
      nameInput.dispatch("input");

      const urlInput = findInputByFieldKey(h.root, "mcp.url");
      urlInput.value = "https://mcp.docs.example/v1";
      urlInput.dispatch("input");

      const headerName = findInputByFieldKey(h.root, "mcp.authHeaderName");
      headerName.value = header;
      headerName.dispatch("input");

      const headerVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
      headerVal.value = "secret-value";
      headerVal.dispatch("input");

      findActionButton(h.root, "Add Server").click();
      await Promise.resolve();

      expect(h.createCalls).toHaveLength(0);
      const authSection = findSectionByHeader(
        h.root,
        "Authentication (Optional)",
      )!;
      expect(
        authSection.querySelector(".tg-section-footer--error")?.textContent,
      ).toContain("reserved");
    }
  });

  test("keeps Clear Saved Header consistent until a non-empty Header Value is entered", async () => {
    const server = makeServer();
    const h = createHarness({
      serverId: server.id,
      servers: [server],
    });

    // Click Clear Saved Header
    findActionButton(h.root, "Clear Saved Header").click();
    let authSection = findSectionByHeader(h.root, "Authentication (Optional)")!;
    expect(authSection.querySelector(".tg-section-footer")?.textContent).toBe(
      "Saved authentication header will be cleared when you save.",
    );

    // Typing into Header Name while Header Value is empty keeps clearAuthHeader true & footer consistent
    const rerendersBeforeName = h.rerenderCount;
    const headerName = findInputByFieldKey(h.root, "mcp.authHeaderName");
    headerName.value = "X-API-Key";
    headerName.dispatch("input");
    expect(h.rerenderCount).toBe(rerendersBeforeName);
    authSection = findSectionByHeader(h.root, "Authentication (Optional)")!;
    expect(authSection.querySelector(".tg-section-footer")?.textContent).toBe(
      "Saved authentication header will be cleared when you save.",
    );

    // Saving now still clears the saved header (matching the footer)
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0]!.patch.authHeaderName).toBeNull();
    expect(h.updateCalls[0]!.patch.authHeaderValue).toBeNull();

    // Now click Clear Saved Header again, type Header Name, whitespace Header Value, then non-empty value
    findActionButton(h.root, "Clear Saved Header").click();
    const nameInput2 = findInputByFieldKey(h.root, "mcp.authHeaderName");
    nameInput2.value = "X-API-Key";
    nameInput2.dispatch("input");

    const rerendersBeforeWhitespace = h.rerenderCount;
    const valInput = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    valInput.value = "   ";
    valInput.dispatch("input");
    expect(h.rerenderCount).toBe(rerendersBeforeWhitespace);

    // Entering a non-empty Header Value flips clearAuthHeader off and rerenders UI
    valInput.value = "new-secret-99";
    valInput.dispatch("input");
    expect(h.rerenderCount).toBe(rerendersBeforeWhitespace + 1);

    authSection = findSectionByHeader(h.root, "Authentication (Optional)")!;
    expect(
      authSection.querySelector(".tg-section-footer")?.textContent,
    ).not.toContain("will be cleared");
    expect(findInputByFieldKey(h.root, "mcp.authHeaderName").value).toBe(
      "X-API-Key",
    );
    expect(findInputByFieldKey(h.root, "mcp.authHeaderValue").value).toBe(
      "new-secret-99",
    );

    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(2);
    expect(h.updateCalls[1]!.patch.authHeaderName).toBe("X-API-Key");
    expect(h.updateCalls[1]!.patch.authHeaderValue).toBe("new-secret-99");
  });

  test("ignores stale in-flight save completion after navigating away or switching servers", async () => {
    const serverA = makeServer({
      id: "server-a",
      name: "Server A",
      updatedAt: 1_000,
    });
    const serverB = makeServer({
      id: "server-b",
      name: "Server B",
      updatedAt: 1_000,
    });

    let resolveUpdate!: (result: McpServerMutationResult) => void;
    const h = createHarness({
      serverId: serverA.id,
      servers: [serverA, serverB],
      onUpdate: () =>
        new Promise<McpServerMutationResult>((resolve) => {
          resolveUpdate = resolve;
        }),
    });

    // Start saving Server A
    findActionButton(h.root, "Save Server").click();
    expect(h.updateCalls).toHaveLength(1);

    // Simulate navigating away and switching to Server B while save is still in flight
    resetMcpServerScreenState();
    h.renderServer(serverB.id);
    const serverBNameInput = findInputByFieldKey(h.root, "mcp.name");
    serverBNameInput.value = "Server B Edited";
    serverBNameInput.dispatch("input");

    const rerendersBeforeResolve = h.rerenderCount;

    // Resolve stale in-flight save for Server A with an error
    resolveUpdate({ ok: false, error: "Stale error for Server A" });
    await Promise.resolve();
    await Promise.resolve();

    // Must NOT rerender or clobber Server B's draft or errors
    expect(h.rerenderCount).toBe(rerendersBeforeResolve);
    h.renderServer(serverB.id);
    expect(findInputByFieldKey(h.root, "mcp.name").value).toBe(
      "Server B Edited",
    );
    expect(
      findSectionByHeader(h.root, "Connection")!.querySelector(
        ".tg-section-footer--error",
      ),
    ).toBeNull();
  });

  test("ignores stale in-flight create completion after navigating away", async () => {
    const serverB = makeServer({
      id: "server-b",
      name: "Server B",
      updatedAt: 1_000,
    });

    let resolveCreate!: (result: McpServerMutationResult) => void;
    const h = createHarness({
      serverId: "new",
      servers: [serverB],
      onCreate: () =>
        new Promise<McpServerMutationResult>((resolve) => {
          resolveCreate = resolve;
        }),
    });

    const nameInput = findInputByFieldKey(h.root, "mcp.name");
    nameInput.value = "New Server";
    nameInput.dispatch("input");

    const urlInput = findInputByFieldKey(h.root, "mcp.url");
    urlInput.value = "https://mcp.new.example/v1";
    urlInput.dispatch("input");

    findActionButton(h.root, "Add Server").click();
    expect(h.createCalls).toHaveLength(1);

    // Navigate away to Server B while create is still in flight
    resetMcpServerScreenState();
    h.renderServer(serverB.id);
    const serverBNameInput = findInputByFieldKey(h.root, "mcp.name");
    serverBNameInput.value = "Server B Still Intact";
    serverBNameInput.dispatch("input");

    const rerendersBeforeResolve = h.rerenderCount;
    resolveCreate({ ok: true, server: makeServer({ id: "created-late" }) });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.rerenderCount).toBe(rerendersBeforeResolve);
    h.renderServer(serverB.id);
    expect(findInputByFieldKey(h.root, "mcp.name").value).toBe(
      "Server B Still Intact",
    );
  });

  test("syncs draft on updated server without plaintext flash or duplicate rerender", async () => {
    const server = makeServer({
      id: "server-sync",
      name: "Sync Server",
      updatedAt: 1_000,
    });

    const h = createHarness({
      serverId: server.id,
      servers: [server],
      onUpdate: async (id, patch) => {
        const updated: AdminMcpServer = {
          ...server,
          id,
          name: patch.name ?? server.name,
          authHeaderName: patch.authHeaderName ?? server.authHeaderName,
          hasAuthHeader: true,
          authHeaderMasked: "••••9999",
          updatedAt: 2_000,
        };
        h.ctx.data.mcpServers = [updated];
        // Simulates main.ts handleUpdateMcpServer's single scroll-preserving rerender
        h.ctx.rerender();
        return { ok: true, server: updated };
      },
    });

    const authVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    authVal.value = "plaintext-secret-9999";
    authVal.dispatch("input");

    const rerendersBeforeSave = h.rerenderCount;
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    await Promise.resolve();

    // Only the single rerender from updateMcpServer ran (no second handleSave rerender)
    expect(h.rerenderCount).toBe(rerendersBeforeSave + 1);
    const updatedAuthVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    expect(updatedAuthVal.value).toBe("");
    expect(updatedAuthVal.placeholder).toBe("Saved (••••9999)");
  });
});
