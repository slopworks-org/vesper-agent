import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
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
    ...overrides,
  };
}

function createHarness(settingsOverrides?: Partial<RuntimeSettings>) {
  const settings = makeSettings(settingsOverrides);
  const updates: Array<{
    key: string;
    value: unknown;
    save?: string | undefined;
  }> = [];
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
      modelCatalog: [],
      modelCatalogStatus: "ready",
      modelEndpointsByModel: new Map(),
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
    loadModelEndpoints: async () => {},
    refreshThreads: async () => {},
    compactThread: async () => {},
    clearThread: async () => {},
    reapplyGroupSettings: async () => {},
    showToast: () => {},
  };

  root = renderModelScreen(ctx) as unknown as MockElement;
  return { ctx, getRoot: () => root, updates };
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
      modelReasoningEffort: "high",
      modelServiceTier: "priority",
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
});
