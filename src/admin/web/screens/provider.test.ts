import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminModelEndpointInfo } from "../../types.ts";
import type { ModelEndpointsEntry, ProviderTarget } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderProviderScreen, resetProviderScreenState } from "./provider.ts";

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
  title = "";
  autocapitalize = "";
  autocomplete = "";
  spellcheck = false;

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

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  insertAdjacentHTML(_position: string, html: string): void {
    const classMatch = /class="([^"]+)"/.exec(html);
    const node = new MockElement("svg");
    if (classMatch?.[1]) {
      node.className = classMatch[1];
    }
    this.children.push(node);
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

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  click(): void {
    this.dispatch("click", { preventDefault() {} });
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
  createElement(tag: string): MockElement {
    return new MockElement(tag);
  },
};

const originalDocument = (globalThis as Record<string, unknown>).document;
const originalWindow = (globalThis as Record<string, unknown>).window;

beforeAll(() => {
  (globalThis as Record<string, unknown>).document = mockDocument;
  (globalThis as Record<string, unknown>).window = {};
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

beforeEach(() => {
  resetProviderScreenState();
});

const SAMPLE_ENDPOINTS: AdminModelEndpointInfo[] = [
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
    tag: "particle-ai",
    providerName: "Particle AI",
    quantization: "fp8",
    serviceTier: null,
    contextLength: 1_048_576,
    promptPricePerMillion: 0.15,
    completionPricePerMillion: 0.45,
    latencyMsP50: 4_000,
    throughputTpsP50: 44,
    uptimePercent: 98.2,
    status: 0,
  },
];

function makeSettings(
  overrides: Partial<RuntimeSettings> = {},
): RuntimeSettings {
  return {
    model: "deepseek/deepseek-v4.1-flash",
    modelProvider: null,
    modelProviderAllowFallbacks: false,
    compactionModel: null,
    compactionProvider: null,
    compactionProviderAllowFallbacks: false,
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
    ...overrides,
  };
}

function createHarness(options?: {
  target?: ProviderTarget;
  settings?: Partial<RuntimeSettings>;
  endpointsEntry?: ModelEndpointsEntry;
}) {
  const target = options?.target ?? "primary";
  const settings = makeSettings(options?.settings);
  const endpointsMap = new Map<string, ModelEndpointsEntry>();
  if (options?.endpointsEntry) {
    const modelId =
      target === "compaction"
        ? (settings.compactionModel ?? settings.model)
        : settings.model;
    endpointsMap.set(modelId, options.endpointsEntry);
  }

  const updateCalls: Array<{ key: string; value: unknown }> = [];
  const loadCalls: Array<{ model: string; force?: boolean | undefined }> = [];
  let root: MockElement | undefined;

  const ctx: ScreenContext = {
    data: {
      status: {
        appVersion: "0.1.0",
        bunVersion: "1.4.5",
        startedAt: 0,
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
      defaults: makeSettings(),
      overriddenKeys: [],
      coreInstructions: "",
      threads: [],
      knownUsers: [],
      threadDetails: new Map(),
      modelCatalog: [],
      modelCatalogStatus: "idle",
      modelEndpointsByModel: endpointsMap,
    },
    errors: {},
    navigate: () => {},
    updateDraft: (key, value, opts) => {
      ctx.data.draft[key] = value;
      updateCalls.push({ key, value });
      if (opts?.rerender) {
        root = renderProviderScreen(ctx, target) as unknown as MockElement;
      }
    },
    updateDraftBatch: (patch, opts) => {
      for (const [key, value] of Object.entries(patch)) {
        (ctx.data.draft as unknown as Record<string, unknown>)[key] = value;
        updateCalls.push({ key, value });
      }
      if (opts?.rerender) {
        root = renderProviderScreen(ctx, target) as unknown as MockElement;
      }
    },
    flushSave: () => {},
    rerender: () => {
      root = renderProviderScreen(ctx, target) as unknown as MockElement;
    },
    showToast: () => {},
    resetAllSettings: async () => {},
    reapplyGroupSettings: async () => {},
    refreshThreads: async () => {},
    compactThread: async () => {},
    clearThread: async () => {},
    loadModelCatalog: async () => {},
    loadModelEndpoints: async (model, opts) => {
      loadCalls.push({ model, force: opts?.force });
    },
  };

  root = renderProviderScreen(ctx, target) as unknown as MockElement;
  return {
    ctx,
    getRoot: () => root!,
    updateCalls,
    loadCalls,
  };
}

describe("renderProviderScreen", () => {
  test("keeps partial prices aligned and omits empty telemetry", () => {
    const empty = {
      ...SAMPLE_ENDPOINTS[0]!,
      latencyMsP50: null,
      throughputTpsP50: null,
      promptPricePerMillion: null,
      completionPricePerMillion: null,
      uptimePercent: null,
      status: -1,
    };
    const h = createHarness({
      endpointsEntry: {
        endpoints: [
          empty,
          { ...empty, tag: "other", completionPricePerMillion: 0 },
        ],
        status: "ready",
        cachedAt: Date.now(),
      },
    });
    const rows = h.getRoot().querySelectorAll(".tg-endpoint-row");
    expect(rows[0]!.textContent).toContain("Degraded");
    expect(rows[0]!.querySelector(".tg-endpoint-stats")).toBeNull();
    expect(rows[0]!.querySelector(".tg-endpoint-latency")).toBeNull();
    expect(rows[1]!.querySelectorAll(".tg-endpoint-missing")).toHaveLength(3);
    expect(rows[1]!.textContent).toContain("Output / 1M$0");
  });

  test("lists endpoints with TTFT latency, pins endpoint on tap, reveals Allow Fallbacks toggle, and resets to Automatic", () => {
    const h = createHarness({
      endpointsEntry: {
        endpoints: SAMPLE_ENDPOINTS,
        status: "ready",
        cachedAt: Date.now(),
      },
    });

    const endpointRows = h.getRoot().querySelectorAll(".tg-endpoint-row");
    expect(endpointRows).toHaveLength(2);
    expect(endpointRows[0]!.textContent).toContain("ModelRun");
    expect(endpointRows[0]!.textContent).toContain("0.45s");
    expect(endpointRows[1]!.textContent).toContain("Particle AI");
    expect(endpointRows[1]!.textContent).toContain("4s");

    expect(
      endpointRows[0]!.querySelector(".tg-row-subtitle")?.textContent,
    ).toBe("modelrun/fp8");
    expect(
      endpointRows[0]!
        .querySelector(".tg-endpoint-stats")
        ?.children.map((cell) => cell.textContent),
    ).toEqual([
      "tok/s148",
      "Input / 1M$0.14",
      "Output / 1M$0.42",
      "Uptime100%",
    ]);
    expect(
      endpointRows[0]!.querySelector(".tg-endpoint-latency--ok")?.textContent,
    ).toBe("0.45s");
    expect(
      endpointRows[1]!.querySelector(".tg-endpoint-latency--warn")?.textContent,
    ).toBe("4s");

    // Allow Fallbacks toggle is hidden while Automatic
    expect(h.getRoot().querySelectorAll('[role="switch"]')).toHaveLength(0);

    // Pin ModelRun
    endpointRows[0]!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("modelrun/fp8");
    expect(h.updateCalls).toContainEqual({
      key: "modelProvider",
      value: "modelrun/fp8",
    });

    // Allow Fallbacks toggle is now visible and toggles allowFallbacks
    const switches = h.getRoot().querySelectorAll('[role="switch"]');
    expect(switches).toHaveLength(1);
    switches[0]!.checked = true;
    switches[0]!.dispatch("change");
    expect(h.ctx.data.draft.modelProviderAllowFallbacks).toBe(true);

    // Selecting Automatic clears provider pin
    const autoRow = h
      .getRoot()
      .querySelectorAll('[role="radio"]')
      .find((row) => row.textContent.includes("Automatic"));
    expect(autoRow).toBeDefined();
    autoRow!.click();
    expect(h.ctx.data.draft.modelProvider).toBeNull();
  });

  test("supports pinning a custom base provider slug and validates whitespace", () => {
    const h = createHarness({
      endpointsEntry: {
        endpoints: SAMPLE_ENDPOINTS,
        status: "ready",
        cachedAt: Date.now(),
      },
    });

    const input = h.getRoot().querySelector("input");
    const pinBtn = h.getRoot().querySelector(".tg-primary-btn-sm");
    expect(input).not.toBeNull();
    expect(pinBtn).not.toBeNull();

    // Whitespace rejected
    input!.value = "bad slug";
    input!.dispatch("input");
    pinBtn!.click();
    expect(h.ctx.data.draft.modelProvider).toBeNull();
    expect(h.getRoot().textContent).toContain("must not contain spaces");

    // Valid base slug accepted and displayed with Provider pill
    const nextInput = h.getRoot().querySelector("input");
    const nextPinBtn = h.getRoot().querySelector(".tg-primary-btn-sm");
    nextInput!.value = "modelrun";
    nextInput!.dispatch("input");
    nextPinBtn!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("modelrun");
    expect(h.getRoot().textContent).toContain("Pinned base provider");
  });

  test("shows Retry action when endpoints are unavailable and inheritance notice for inherited compaction", () => {
    const unavailable = createHarness({
      endpointsEntry: {
        endpoints: [],
        status: "unavailable",
        cachedAt: null,
      },
    });
    expect(unavailable.getRoot().textContent).toContain(
      "OpenRouter endpoints are unavailable.",
    );
    const retryBtn = unavailable.getRoot().querySelector(".tg-model-retry-btn");
    expect(retryBtn).not.toBeNull();
    retryBtn!.click();
    expect(unavailable.loadCalls).toEqual([
      { model: "deepseek/deepseek-v4.1-flash", force: true },
    ]);

    const inherited = createHarness({
      target: "compaction",
      settings: { compactionModel: null, modelProvider: "modelrun/fp8" },
    });
    expect(inherited.getRoot().textContent).toContain(
      "Compaction currently inherits deepseek/deepseek-v4.1-flash (modelrun/fp8).",
    );
  });
});
