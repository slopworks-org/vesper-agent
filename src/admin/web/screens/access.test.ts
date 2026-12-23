import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import { renderAccessScreen, resetAccessScreenState } from "./access.ts";
import type { ScreenContext } from "./context-types.ts";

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
  private readonly listeners = new Map<
    string,
    Array<(event: Record<string, unknown>) => void>
  >();
  private ownText = "";

  type = "";
  value = "";
  checked = false;
  disabled = false;
  placeholder = "";
  inputMode = "";
  autocapitalize = "";
  autocomplete = "";
  spellcheck = false;
  focusCount = 0;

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

  insertAdjacentHTML(_position: string, _html: string): void {
    this.children.push(new MockElement("svg", this.ownerDoc));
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
    this.dispatch("click");
  }

  focus(): void {
    this.focusCount += 1;
    this.ownerDoc.activeElement = this;
  }
}

class MockDocument {
  activeElement: MockElement | null = null;

  createElement(tag: string): MockElement {
    return new MockElement(tag, this);
  }
}

function findAll(
  root: MockElement,
  predicate: (el: MockElement) => boolean,
): MockElement[] {
  const matches: MockElement[] = [];
  const visit = (node: MockElement): void => {
    if (predicate(node)) {
      matches.push(node);
    }
    for (const child of node.children) {
      visit(child);
    }
  };
  visit(root);
  return matches;
}

function findByClass(root: MockElement, cls: string): MockElement[] {
  return findAll(root, (node) => node.classList.contains(cls));
}

function findSectionByHeader(
  root: MockElement,
  headerText: string,
): MockElement | undefined {
  return findByClass(root, "tg-group").find((group) => {
    const header = findByClass(group, "tg-section-header")[0];
    if (!header) {
      return false;
    }
    const title = findByClass(header, "tg-section-header-title")[0];
    return (title ?? header).textContent === headerText;
  });
}

function findRadioButton(section: MockElement, labelText: string): MockElement {
  const match = findAll(
    section,
    (node) =>
      node.getAttribute("role") === "radio" &&
      findByClass(node, "tg-row-label")[0]?.textContent === labelText,
  )[0];
  if (!match) {
    throw new Error(`Radio row "${labelText}" not found`);
  }
  return match;
}

function findToggleInput(section: MockElement, labelText: string): MockElement {
  const row = findAll(
    section,
    (node) =>
      node.tagName === "label" &&
      findByClass(node, "tg-row-label")[0]?.textContent === labelText,
  )[0];
  if (!row) {
    throw new Error(`Toggle row "${labelText}" not found`);
  }
  const input = findByClass(row, "tg-switch-input")[0];
  if (!input) {
    throw new Error(`Switch input in "${labelText}" not found`);
  }
  return input;
}

function makeThread(
  overrides: Partial<ScreenContext["data"]["threads"][number]> & {
    threadKey: string;
    chatId: number;
  },
): ScreenContext["data"]["threads"][number] {
  return {
    topicId: null,
    chatTitle: null,
    epoch: 1,
    startSeq: 1,
    totalEvents: 5,
    activeEvents: 5,
    activeChars: 100,
    maxContextChars: 120_000,
    contextUsagePercent: 1,
    activeImages: 0,
    hasArchive: false,
    activeEpisodeCount: 0,
    isAllowed: true,
    updatedAt: Date.now(),
    ...overrides,
  };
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

interface Harness {
  ctx: ScreenContext;
  root: MockElement;
  rerenderCount: () => number;
  toasts: string[];
  updateDraftCalls: Array<{ key: string; value: unknown }>;
  render: () => MockElement;
}

function createHarness(options?: {
  allowedChatIds?: number[];
  allowedUserIds?: number[];
  threads?: ScreenContext["data"]["threads"];
  knownUsers?: ScreenContext["data"]["knownUsers"];
  errors?: Record<string, string>;
}): Harness {
  const settings = makeDefaultSettings({
    allowedChatIds: options?.allowedChatIds ?? [],
    allowedUserIds: options?.allowedUserIds ?? [],
  });
  const toasts: string[] = [];
  const updateDraftCalls: Array<{ key: string; value: unknown }> = [];
  let rerenders = 0;
  let currentRoot: MockElement | undefined;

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
      threads: options?.threads ?? [],
      knownUsers: options?.knownUsers ?? [],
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
    errors: options?.errors ?? {},
    navigate: () => {},
    updateDraft: (key, value, opts) => {
      ctx.data.draft[key] = value;
      updateDraftCalls.push({ key, value });
      if (opts?.rerender) {
        rerenders += 1;
        currentRoot = renderAccessScreen(ctx) as unknown as MockElement;
      }
    },
    updateDraftBatch: (patch, opts) => {
      for (const [key, value] of Object.entries(patch)) {
        (ctx.data.draft as unknown as Record<string, unknown>)[key] = value;
        updateDraftCalls.push({ key, value });
      }
      if (opts?.rerender) {
        rerenders += 1;
        currentRoot = renderAccessScreen(ctx) as unknown as MockElement;
      }
    },
    flushSave: () => {},
    rerender: () => {
      rerenders += 1;
      currentRoot = renderAccessScreen(ctx) as unknown as MockElement;
    },
    showToast: (message) => {
      toasts.push(message);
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
    loadReminders: async () => {},
    cancelReminder: async () => false,
    loadProactiveTriggers: async () => {},
    clearProactiveTriggers: async () => false,
  };

  const render = (): MockElement => {
    currentRoot = renderAccessScreen(ctx) as unknown as MockElement;
    return currentRoot;
  };

  render();

  return {
    ctx,
    get root() {
      return currentRoot!;
    },
    rerenderCount: () => rerenders,
    toasts,
    updateDraftCalls,
    render,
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
  resetAccessScreenState();
});

describe("renderAccessScreen", () => {
  test("hides allowlist editors when both axes are unrestricted", () => {
    const h = createHarness({
      threads: [
        makeThread({
          threadKey: "-1001",
          chatId: -1001,
          chatTitle: "Core Engineering",
        }),
      ],
      knownUsers: [{ userId: 101, senderName: "Maya", lastSeenAt: Date.now() }],
    });

    const groups = findByClass(h.root, "tg-group");
    expect(groups.length).toBe(2);

    const groupMode = findSectionByHeader(h.root, "Group Access")!;
    const userMode = findSectionByHeader(h.root, "User Access")!;
    expect(groupMode).toBeDefined();
    expect(userMode).toBeDefined();
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Allowed Users")).toBeUndefined();

    // No footers or subtitles on mode cards when unrestricted
    expect(findByClass(groupMode, "tg-section-footer")).toEqual([]);
    expect(findByClass(userMode, "tg-section-footer")).toEqual([]);
    expect(findByClass(groupMode, "tg-row-subtitle")).toEqual([]);
    expect(findByClass(userMode, "tg-row-subtitle")).toEqual([]);

    expect(
      findRadioButton(groupMode, "All Groups").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      findRadioButton(groupMode, "Allowlist Only").getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      findRadioButton(userMode, "All Users").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      findRadioButton(userMode, "Allowlist Only").getAttribute("aria-checked"),
    ).toBe("false");
  });

  test("clicking Allowlist Only works with empty threads and knownUsers, stays non-mutating, and focuses input", async () => {
    const h = createHarness();

    const groupMode = findSectionByHeader(h.root, "Group Access")!;
    findRadioButton(groupMode, "Allowlist Only").click();

    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(h.updateDraftCalls).toEqual([]);

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(allowedGroups).toBeDefined();
    expect(findByClass(allowedGroups, "tg-row--empty")[0]?.textContent).toBe(
      "No groups seen yet. Add a group ID below.",
    );
    expect(
      findByClass(allowedGroups, "tg-section-footer")[0]?.textContent,
    ).toBe("Add at least 1 group to activate — empty allows all.");

    const updatedGroupMode = findSectionByHeader(h.root, "Group Access")!;
    expect(
      findRadioButton(updatedGroupMode, "Allowlist Only").getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    expect(
      findByClass(updatedGroupMode, "tg-row-subtitle")[0]?.textContent,
    ).toBe("Not active yet");

    const groupInput = findByClass(allowedGroups, "tg-inline-input")[0]!;
    await Promise.resolve();
    expect(mockDoc.activeElement).toBe(groupInput);
    expect(groupInput.focusCount).toBe(1);

    // Same for User Access
    const userMode = findSectionByHeader(h.root, "User Access")!;
    findRadioButton(userMode, "Allowlist Only").click();

    expect(h.ctx.data.draft.allowedUserIds).toEqual([]);
    const allowedUsers = findSectionByHeader(h.root, "Allowed Users")!;
    expect(allowedUsers).toBeDefined();
    expect(findByClass(allowedUsers, "tg-row--empty")[0]?.textContent).toBe(
      "No users seen yet. Add a user ID below.",
    );
    expect(findByClass(allowedUsers, "tg-section-footer")[0]?.textContent).toBe(
      "Add at least 1 user to activate — empty allows all.",
    );

    const userInput = findByClass(allowedUsers, "tg-inline-input")[0]!;
    await Promise.resolve();
    expect(mockDoc.activeElement).toBe(userInput);
  });

  test("expands populated groups/users without auto-selecting all, toggles items, and keeps panel open when last item toggled off", () => {
    const now = Date.now();
    const h = createHarness({
      threads: [
        makeThread({
          threadKey: "-1001",
          chatId: -1001,
          chatTitle: "Core Engineering",
          updatedAt: now,
        }),
        makeThread({
          threadKey: "-1001:88",
          chatId: -1001,
          topicId: 88,
          chatTitle: "Core Engineering",
          updatedAt: now,
        }),
        makeThread({
          threadKey: "-1002",
          chatId: -1002,
          updatedAt: now,
        }),
      ],
      knownUsers: [
        { userId: 201, senderName: "Maya", lastSeenAt: now - 120_000 },
        { userId: 202, senderName: null, lastSeenAt: 0 },
      ],
    });

    // Click Allowlist Only on Group Access
    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "Allowlist Only",
    ).click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    // Deduplicated to 2 groups; neither is checked; no Clear button yet
    expect(findByClass(allowedGroups, "tg-switch-input").length).toBe(2);
    expect(findByClass(allowedGroups, "tg-text-btn")).toEqual([]);
    const engSwitch = findToggleInput(allowedGroups, "Core Engineering");
    expect(engSwitch.checked).toBe(false);
    expect(findToggleInput(allowedGroups, "Group -1002").checked).toBe(false);

    // Toggle Core Engineering ON
    engSwitch.checked = true;
    engSwitch.dispatch("change");
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001]);
    expect(
      findByClass(
        findSectionByHeader(h.root, "Group Access")!,
        "tg-row-subtitle",
      )[0]?.textContent,
    ).toBe("1 allowed");
    const activeGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(findByClass(activeGroups, "tg-text-btn")[0]?.textContent).toBe(
      "Clear",
    );
    expect(findByClass(activeGroups, "tg-section-footer")).toEqual([]);

    // Toggle Core Engineering OFF -> panel stays open with Not active yet
    const engSwitchActive = findToggleInput(activeGroups, "Core Engineering");
    engSwitchActive.checked = false;
    engSwitchActive.dispatch("change");
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeDefined();
    expect(
      findByClass(
        findSectionByHeader(h.root, "Group Access")!,
        "tg-row-subtitle",
      )[0]?.textContent,
    ).toBe("Not active yet");

    // User Access: expand, verify subtitle + active footer
    findRadioButton(
      findSectionByHeader(h.root, "User Access")!,
      "Allowlist Only",
    ).click();
    expect(h.ctx.data.draft.allowedUserIds).toEqual([]);
    const allowedUsers = findSectionByHeader(h.root, "Allowed Users")!;
    const mayaSwitch = findToggleInput(allowedUsers, "Maya");
    expect(mayaSwitch.checked).toBe(false);
    expect(findToggleInput(allowedUsers, "User 202").checked).toBe(false);

    mayaSwitch.checked = true;
    mayaSwitch.dispatch("change");
    expect(h.ctx.data.draft.allowedUserIds).toEqual([201]);
    expect(
      findByClass(
        findSectionByHeader(h.root, "Allowed Users")!,
        "tg-section-footer",
      )[0]?.textContent,
    ).toBe(
      "All group messages still enter context; only listed users can trigger replies. Anonymous admins and channel posts can't match.",
    );
  });

  test("validates manual IDs, reports errors, handles duplicates and 500-item limit", () => {
    const h = createHarness({
      allowedChatIds: [-1001],
      allowedUserIds: [101],
    });

    // Invalid group ID format
    let groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    let groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    groupInput.value = "12345";
    groupInput.dispatch("input");
    findByClass(groupsCard, "tg-primary-btn-sm")[0]!.click();

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    expect(groupInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(groupInput.value).toBe("12345");
    expect(
      findByClass(groupsCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Enter a negative group ID (e.g. -1001234567890).");

    // Unsafe integer group ID
    groupInput.value = "-9007199254740992";
    groupInput.dispatch("input");
    groupInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    expect(groupInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(
      findByClass(groupsCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Group ID is out of safe integer range.");

    // Duplicate group ID -> toast
    groupInput.value = " -1001 ";
    groupInput.dispatch("input");
    findByClass(groupsCard, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("Group already in allowlist");
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001]);

    // Valid new group ID via Enter
    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    groupInput.value = "-100999";
    groupInput.dispatch("input");
    groupInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001, -100999]);
    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(
      findByClass(groupsCard, "tg-inline-input")[0]!.classList.contains(
        "tg-inline-input--error",
      ),
    ).toBe(false);

    // Invalid user ID format
    let usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    let userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "-55";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();

    usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    expect(
      findByClass(usersCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Enter a positive user ID (e.g. 123456789).");

    // Unsafe integer user ID
    userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "9007199254740992";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();

    usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    expect(
      findByClass(usersCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("User ID is out of safe integer range.");

    // Duplicate user ID -> toast
    userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "101";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("User already in allowlist");

    // 500-item limit: duplicate still shows toast, new 501st ID shows limit error
    const maxUsers = Array.from({ length: 500 }, (_, i) => i + 1);
    const maxHarness = createHarness({ allowedUserIds: maxUsers });
    let maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    let maxInput = findByClass(maxCard, "tg-inline-input")[0]!;
    maxInput.value = "500";
    maxInput.dispatch("input");
    findByClass(maxCard, "tg-primary-btn-sm")[0]!.click();
    expect(maxHarness.toasts).toContain("User already in allowlist");

    maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    maxInput = findByClass(maxCard, "tg-inline-input")[0]!;
    maxInput.value = "999999";
    maxInput.dispatch("input");
    findByClass(maxCard, "tg-primary-btn-sm")[0]!.click();

    expect(maxHarness.ctx.data.draft.allowedUserIds.length).toBe(500);
    maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    expect(
      findByClass(maxCard, "tg-inline-input")[0]!.classList.contains(
        "tg-inline-input--error",
      ),
    ).toBe(true);
    expect(
      findByClass(maxCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("At most 500 allowed user IDs are supported.");
  });

  test("Clear keeps panel open while All Groups / All Users clears and collapses", () => {
    const h = createHarness({
      allowedChatIds: [-1001, -1002],
      allowedUserIds: [101],
    });

    // Clear on Allowed Groups keeps panel open
    const groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    findByClass(groupsCard, "tg-text-btn")[0]!.click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeDefined();
    expect(
      findByClass(
        findSectionByHeader(h.root, "Group Access")!,
        "tg-row-subtitle",
      )[0]?.textContent,
    ).toBe("Not active yet");

    // Clicking All Groups now collapses the empty expanded panel
    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "All Groups",
    ).click();
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeUndefined();

    // Clicking All Users directly clears draft and collapses panel
    findRadioButton(
      findSectionByHeader(h.root, "User Access")!,
      "All Users",
    ).click();
    expect(h.ctx.data.draft.allowedUserIds).toEqual([]);
    expect(findSectionByHeader(h.root, "Allowed Users")).toBeUndefined();
  });

  test("resetAccessScreenState clears expanded state, drafts, and errors", () => {
    const h = createHarness();

    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "Allowlist Only",
    ).click();
    let groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    const groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    groupInput.value = "bad";
    groupInput.dispatch("input");
    findByClass(groupsCard, "tg-primary-btn-sm")[0]!.click();

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(
      findByClass(groupsCard, "tg-section-footer--error")[0]?.textContent,
    ).toBeDefined();

    resetAccessScreenState();
    const freshRoot = h.render();

    // Collapsed again because draft is empty and expanded state was reset
    expect(findSectionByHeader(freshRoot, "Allowed Groups")).toBeUndefined();

    // Re-expanding shows clean empty draft and no error
    findRadioButton(
      findSectionByHeader(freshRoot, "Group Access")!,
      "Allowlist Only",
    ).click();
    const reopenedCard = findSectionByHeader(h.root, "Allowed Groups")!;
    const reopenedInput = findByClass(reopenedCard, "tg-inline-input")[0]!;
    expect(reopenedInput.value).toBe("");
    expect(reopenedInput.classList.contains("tg-inline-input--error")).toBe(
      false,
    );
    expect(findByClass(reopenedCard, "tg-section-footer--error")).toEqual([]);
  });
});
