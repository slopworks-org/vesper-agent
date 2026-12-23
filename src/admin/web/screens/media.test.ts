import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminModelInfo } from "../../types.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import { cleanupMediaScreen, renderMediaScreen } from "./media.ts";

class MockClassList {
  private readonly items = new Set<string>();

  add(...tokens: string[]): void {
    for (const token of tokens) {
      if (token) {
        this.items.add(token);
      }
    }
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) {
      this.items.delete(token);
    }
  }

  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.items.has(token)) {
        this.items.delete(token);
        return false;
      }
      this.items.add(token);
      return true;
    }
    if (force) {
      this.items.add(token);
    } else {
      this.items.delete(token);
    }
    return force;
  }

  contains(token: string): boolean {
    return this.items.has(token);
  }

  setFromString(value: string): void {
    this.items.clear();
    for (const token of value.split(/\s+/)) {
      if (token) {
        this.items.add(token);
      }
    }
  }

  toString(): string {
    return [...this.items].join(" ");
  }
}

class MockNode {
  parentNode: MockElement | null = null;
  nodeValue: string;

  constructor(value = "") {
    this.nodeValue = value;
  }

  get textContent(): string {
    return this.nodeValue;
  }

  set textContent(value: string) {
    this.nodeValue = value;
  }
}

class MockElement extends MockNode {
  readonly tagName: string;
  readonly classList = new MockClassList();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: MockNode[] = [];
  private readonly listeners = new Map<
    string,
    Array<(event: MockEvent) => void>
  >();
  id = "";
  type = "";
  value = "";
  placeholder = "";
  checked = false;
  disabled = false;
  hidden = false;
  autocomplete = "";
  autocapitalize = "";
  spellcheck = false;
  inputMode = "";
  tabIndex = 0;
  private rawHtml = "";

  constructor(tagName: string) {
    super("");
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(value: string) {
    this.classList.setFromString(value);
  }

  get innerHTML(): string {
    return this.rawHtml;
  }

  set innerHTML(value: string) {
    this.rawHtml = value;
    this.children.length = 0;
  }

  override get textContent(): string {
    if (this.children.length === 0) {
      return this.nodeValue;
    }
    return this.children.map((child) => child.textContent).join("");
  }

  override set textContent(value: string) {
    this.children.length = 0;
    this.rawHtml = "";
    this.nodeValue = value;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class") {
      this.className = value;
    } else if (name === "id") {
      this.id = value;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild<T extends MockNode>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: Array<MockNode | string>): void {
    for (const node of nodes) {
      this.appendChild(typeof node === "string" ? new MockNode(node) : node);
    }
  }

  replaceChildren(...nodes: Array<MockNode | string>): void {
    this.children.length = 0;
    this.nodeValue = "";
    this.rawHtml = "";
    this.append(...nodes);
  }

  insertAdjacentHTML(_position: string, html: string): void {
    this.rawHtml += html;
  }

  contains(target: unknown): boolean {
    if (target === this) {
      return true;
    }
    for (const child of this.children) {
      if (child === target) {
        return true;
      }
      if (child instanceof MockElement && child.contains(target)) {
        return true;
      }
    }
    return false;
  }

  addEventListener(
    type: string,
    handler: (event: MockEvent) => void,
    options?: { signal?: AbortSignal },
  ): void {
    if (options?.signal?.aborted) {
      return;
    }
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
    options?.signal?.addEventListener(
      "abort",
      () => {
        const current = this.listeners.get(type);
        if (!current) {
          return;
        }
        const idx = current.indexOf(handler);
        if (idx >= 0) {
          current.splice(idx, 1);
        }
      },
      { once: true },
    );
  }

  dispatch(type: string, event: Partial<MockEvent> = {}): void {
    const mockEvent: MockEvent = {
      type,
      target: this,
      currentTarget: this,
      key: "",
      preventDefault() {},
      stopPropagation() {},
      ...event,
    };
    const snapshot = Array.from(this.listeners.get(type) ?? []);
    for (const handler of snapshot) {
      handler(mockEvent);
    }
  }

  click(): void {
    this.dispatch("click");
  }

  focus(): void {
    this.dispatch("focus");
  }

  scrollIntoView(): void {}

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const visit = (node: MockElement): void => {
      for (const child of node.children) {
        if (child instanceof MockElement) {
          if (matchesSelector(child, selector)) {
            results.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }
}

interface MockEvent {
  type: string;
  target: unknown;
  currentTarget: unknown;
  relatedTarget?: unknown;
  key: string;
  preventDefault(): void;
  stopPropagation(): void;
}

function matchesSelector(el: MockElement, selector: string): boolean {
  if (selector.startsWith(".")) {
    return el.classList.contains(selector.slice(1));
  }
  const tagClassMatch = /^([a-z]+)\.([a-z0-9_-]+)$/i.exec(selector);
  if (tagClassMatch) {
    return (
      el.tagName === tagClassMatch[1]!.toUpperCase() &&
      el.classList.contains(tagClassMatch[2]!)
    );
  }
  const attrMatch = /^([a-z]+)?\[([a-z0-9_-]+)="([^"]+)"\]$/i.exec(selector);
  if (attrMatch) {
    const [, tag, attr, val] = attrMatch;
    if (tag && el.tagName !== tag.toUpperCase()) {
      return false;
    }
    if (attr === "data-field-key") {
      return el.dataset.fieldKey === val;
    }
    return el.getAttribute(attr!) === val;
  }
  return el.tagName === selector.toUpperCase();
}

const origDocument = globalThis.document;
const origNode = globalThis.Node;
const origWindow = globalThis.window;

beforeEach(() => {
  const docRoot = new MockElement("document");
  (globalThis as unknown as { Node: unknown }).Node = MockNode;
  (globalThis as unknown as { window: unknown }).window = {};
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new MockElement(tag),
    createTextNode: (text: string) => new MockNode(text),
    addEventListener: docRoot.addEventListener.bind(docRoot),
  };
});

afterEach(() => {
  cleanupMediaScreen();
  (globalThis as unknown as { document: unknown }).document = origDocument;
  (globalThis as unknown as { Node: unknown }).Node = origNode;
  (globalThis as unknown as { window: unknown }).window = origWindow;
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
  modelCatalogStatus?: "idle" | "loading" | "ready" | "unavailable";
  transcriptionModels?: AdminModelInfo[];
  transcriptionModelsStatus?: "idle" | "loading" | "ready" | "unavailable";
}) {
  const settings = makeSettings(options?.settings);
  const updates: Array<{
    key: string;
    value: unknown;
    save?: string | undefined;
  }> = [];
  const loadModelCatalogCalls: Array<{ force?: boolean } | undefined> = [];
  const loadTranscriptionModelsCalls: Array<{ force?: boolean } | undefined> =
    [];
  let root: MockElement = new MockElement("div");

  const ctx: ScreenContext = {
    data: {
      status: {
        appVersion: "0.1.0",
        bunVersion: "1.5.0",
        startedAt: 0,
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
      modelCatalogStatus: options?.modelCatalogStatus ?? "ready",
      transcriptionModels: options?.transcriptionModels ?? [],
      transcriptionModelsStatus: options?.transcriptionModelsStatus ?? "ready",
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
    errors: {},
    navigate: () => {},
    rerender: () => {
      root = renderMediaScreen(ctx) as unknown as MockElement;
    },
    updateDraft: (key, value, opts) => {
      ctx.data.draft[key] = value;
      updates.push({ key, value, save: opts?.save });
      if (opts?.rerender) {
        root = renderMediaScreen(ctx) as unknown as MockElement;
      }
    },
    updateDraftBatch: () => {},
    flushSave: () => {},
    showToast: () => {},
    resetAllSettings: async () => {},
    reapplyGroupSettings: async () => {},
    refreshThreads: async () => {},
    compactThread: async () => {},
    clearThread: async () => {},
    loadModelCatalog: async (opts) => {
      loadModelCatalogCalls.push(opts);
    },
    loadTranscriptionModels: async (opts) => {
      loadTranscriptionModelsCalls.push(opts);
    },
    loadModelEndpoints: async () => {},
    loadKarmaUsers: async () => {},
    loadDecisionModels: async () => {},
    loadKarmaUserDetail: async () => {},
    adjustKarmaUser: async () => false,
    resetKarmaUser: async () => false,
    loadMcpServers: async () => {},
    createMcpServer: async () => ({ ok: false, error: "noop" }),
    updateMcpServer: async () => ({ ok: false, error: "noop" }),
    deleteMcpServer: async () => false,
    testMcpServer: async () => null,
    loadReminders: async () => {},
    cancelReminder: async () => false,
    loadProactiveTriggers: async () => {},
    clearProactiveTriggers: async () => false,
  };

  root = renderMediaScreen(ctx) as unknown as MockElement;
  return {
    ctx,
    getRoot: () => root,
    updates,
    loadModelCatalogCalls,
    loadTranscriptionModelsCalls,
  };
}

describe("renderMediaScreen voice messages section", () => {
  test("merges dedicated STT models and audio-capable general models while excluding text-only models", () => {
    const h = createHarness({
      modelCatalog: [
        {
          id: "deepseek/deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          contextLength: 128_000,
          supportsImages: false,
          inputModalities: ["text"],
        },
        {
          id: "google/gemini-3.1-flash-lite",
          name: "Google: Gemini 3.1 Flash Lite",
          contextLength: 1_048_576,
          supportsImages: true,
          inputModalities: ["text", "image", "audio"],
        },
      ],
      transcriptionModels: [
        {
          id: "openai/gpt-4o-mini-transcribe",
          name: "OpenAI: GPT-4o Mini Transcribe",
          contextLength: 16_000,
          supportsImages: false,
          inputModalities: ["audio"],
        },
      ],
    });

    const input = h
      .getRoot()
      .querySelector('input[data-field-key="transcriptionModel"]');
    expect(input).not.toBeNull();
    expect(input?.value).toBe("google/gemini-3.1-flash-lite");

    // Clear and open suggestions to inspect all merged audio/STT options
    input!.value = "";
    input!.dispatch("input");
    const options = h.getRoot().querySelectorAll("button.tg-model-option");
    const optionIds = options.map(
      (opt) => opt.querySelector(".tg-model-option-id")?.textContent,
    );
    expect(optionIds).toEqual([
      "openai/gpt-4o-mini-transcribe",
      "google/gemini-3.1-flash-lite",
    ]);

    // Dedicated STT model displays STT tag
    expect(options[0]?.textContent).toContain("STT");

    // Clicking STT option saves immediately
    options[0]!.click();
    expect(h.ctx.data.draft.transcriptionModel).toBe(
      "openai/gpt-4o-mini-transcribe",
    );
    expect(h.updates.at(-1)).toEqual({
      key: "transcriptionModel",
      value: "openai/gpt-4o-mini-transcribe",
      save: "immediate",
    });
    // Passive Voice Lookback row has top separator styling below the combobox
    const lookbackRow = h
      .getRoot()
      .querySelectorAll(".tg-row")
      .find((row) => row.textContent.includes("Passive Voice Lookback"));
    expect(lookbackRow?.classList.contains("tg-model-provider-row")).toBe(true);
  });

  test("avoids false catalog warning while one catalog is loading or unavailable and shows Retry for partial failures", () => {
    const audioGeneralModel: AdminModelInfo = {
      id: "google/gemini-3.1-flash-lite",
      name: "Google: Gemini 3.1 Flash Lite",
      contextLength: 1_048_576,
      supportsImages: true,
      inputModalities: ["text", "image", "audio"],
    };
    const sttModel: AdminModelInfo = {
      id: "openai/gpt-4o-mini-transcribe",
      name: "OpenAI: GPT-4o Mini Transcribe",
      contextLength: 16_000,
      supportsImages: false,
      inputModalities: ["audio"],
    };

    // 1. General catalog ready, dedicated STT catalog still loading -> no false warning, no Retry row
    const loadingPartial = createHarness({
      settings: { transcriptionModel: "openai/gpt-4o-mini-transcribe" },
      modelCatalog: [audioGeneralModel],
      modelCatalogStatus: "ready",
      transcriptionModels: [],
      transcriptionModelsStatus: "loading",
    });
    const loadingMeta = loadingPartial
      .getRoot()
      .querySelector(".tg-model-meta");
    expect(loadingMeta?.hidden).toBe(true);
    expect(loadingMeta?.textContent).not.toContain(
      "Not in current OpenRouter catalog",
    );
    expect(
      loadingPartial.getRoot().querySelector("button.tg-model-retry-btn"),
    ).toBeNull();

    // 2. General catalog ready, dedicated STT catalog unavailable -> no false warning, Retry reloads only STT catalog
    const sttFailed = createHarness({
      settings: { transcriptionModel: "openai/gpt-4o-mini-transcribe" },
      modelCatalog: [audioGeneralModel],
      modelCatalogStatus: "ready",
      transcriptionModels: [],
      transcriptionModelsStatus: "unavailable",
    });
    const sttFailedMeta = sttFailed.getRoot().querySelector(".tg-model-meta");
    expect(sttFailedMeta?.hidden).toBe(true);
    expect(sttFailedMeta?.textContent).not.toContain(
      "Not in current OpenRouter catalog",
    );
    const sttRetryRow = sttFailed
      .getRoot()
      .querySelector(".tg-section-footer-row");
    expect(sttRetryRow).not.toBeNull();
    expect(sttRetryRow?.textContent).toContain("dedicated STT");
    const sttRetryBtn = sttFailed
      .getRoot()
      .querySelector("button.tg-model-retry-btn");
    expect(sttRetryBtn).not.toBeNull();
    sttRetryBtn!.click();
    expect(sttFailed.loadModelCatalogCalls).toEqual([]);
    expect(sttFailed.loadTranscriptionModelsCalls).toEqual([{ force: true }]);

    // 3. General catalog unavailable, dedicated STT catalog ready -> Retry reloads only general catalog
    const generalFailed = createHarness({
      settings: { transcriptionModel: "google/gemini-3.1-flash-lite" },
      modelCatalog: [],
      modelCatalogStatus: "unavailable",
      transcriptionModels: [sttModel],
      transcriptionModelsStatus: "ready",
    });
    const generalFailedMeta = generalFailed
      .getRoot()
      .querySelector(".tg-model-meta");
    expect(generalFailedMeta?.hidden).toBe(true);
    const generalRetryRow = generalFailed
      .getRoot()
      .querySelector(".tg-section-footer-row");
    expect(generalRetryRow?.textContent).toContain("general model catalog");
    const generalRetryBtn = generalFailed
      .getRoot()
      .querySelector("button.tg-model-retry-btn");
    expect(generalRetryBtn).not.toBeNull();
    generalRetryBtn!.click();
    expect(generalFailed.loadModelCatalogCalls).toEqual([{ force: true }]);
    expect(generalFailed.loadTranscriptionModelsCalls).toEqual([]);

    // 4. Both catalogs ready and saved model missing from both -> shows catalog warning
    const completeMissing = createHarness({
      settings: { transcriptionModel: "legacy/removed-stt-model" },
      modelCatalog: [audioGeneralModel],
      modelCatalogStatus: "ready",
      transcriptionModels: [sttModel],
      transcriptionModelsStatus: "ready",
    });
    const completeMeta = completeMissing
      .getRoot()
      .querySelector(".tg-model-meta");
    expect(completeMeta?.hidden).toBe(false);
    expect(completeMeta?.textContent).toBe("Not in current OpenRouter catalog");
  });

  test("summarizes Vision and Voice states on the Home screen Media & Vision row", () => {
    const h = createHarness({
      settings: { imagesEnabled: true, audioEnabled: true },
    });
    const homeBothOn = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeBothOn.textContent).toContain("Img · Voice");

    h.ctx.data.draft.audioEnabled = false;
    const homeImagesOnly = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeImagesOnly.textContent).toContain("Media & VisionImages");

    h.ctx.data.draft.imagesEnabled = false;
    h.ctx.data.draft.audioEnabled = true;
    const homeVoiceOnly = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeVoiceOnly.textContent).toContain("Media & VisionVoice");

    h.ctx.data.draft.audioEnabled = false;
    const homeBothOff = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeBothOff.textContent).toContain("Media & VisionOff");
  });
});
