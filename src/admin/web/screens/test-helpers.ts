import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import {
  cloneRuntimeSettings,
  DEFAULT_RUNTIME_SETTINGS,
  type RuntimeSettings,
} from "../../settings-schema.ts";
import { type AppData, createInitialAppData, type Route } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

type EventListenerFn = (event: Record<string, unknown>) => void;

const asyncNoop = async (): Promise<void> => {};
const asyncFalse = async (): Promise<boolean> => false;
const asyncNull = async (): Promise<null> => null;
const unmockedMcp = async () => ({ ok: false as const, error: "not mocked" });

class MockClassList {
  private readonly tokens = new Set<string>();
  syncFromString(value: string): void {
    this.tokens.clear();
    for (const part of value.split(/\s+/)) if (part) this.tokens.add(part);
  }
  toString(): string {
    return [...this.tokens].join(" ");
  }
  add(...names: string[]): void {
    for (const name of names) if (name) this.tokens.add(name);
  }
  remove(...names: string[]): void {
    for (const name of names) this.tokens.delete(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force ?? !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
}

export class MockNode {
  parentNode: MockElement | null = null;
  constructor(public nodeValue = "") {}
  get textContent(): string {
    return this.nodeValue;
  }
  set textContent(value: string) {
    this.nodeValue = value;
  }
}

export class MockElement extends MockNode {
  readonly tagName: string;
  readonly classList = new MockClassList();
  readonly children: MockElement[] = [];
  readonly childNodes: MockNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  private readonly listeners = new Map<string, EventListenerFn[]>();
  private rawHtml = "";

  id = "";
  type = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  placeholder = "";
  title = "";
  inputMode = "";
  autocapitalize = "";
  autocomplete = "";
  spellcheck = false;
  tabIndex = 0;
  focusCount = 0;

  constructor(
    tagName: string,
    private readonly ownerDoc: MockDocument,
  ) {
    super("");
    this.tagName = tagName.toLowerCase();
  }

  private clearChildren(): void {
    this.children.length = 0;
    this.childNodes.length = 0;
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(value: string) {
    this.classList.syncFromString(value);
  }
  get innerHTML(): string {
    return this.rawHtml;
  }
  set innerHTML(value: string) {
    this.rawHtml = value;
    this.clearChildren();
  }
  override get textContent(): string {
    return this.childNodes.length === 0
      ? this.nodeValue
      : this.nodeValue + this.childNodes.map((c) => c.textContent).join("");
  }
  override set textContent(value: string) {
    this.nodeValue = value;
    this.rawHtml = "";
    this.clearChildren();
  }
  get lastElementChild(): MockElement | null {
    return this.children.at(-1) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class") this.className = value;
    else if (name === "id") this.id = value;
  }
  getAttribute(name: string): string | null {
    const direct = this.attributes.get(name);
    if (direct !== undefined) return direct;
    if (!name.startsWith("data-")) return null;
    const camel = name
      .slice(5)
      .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
    return this.dataset[camel] ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild<T extends MockNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    if (child instanceof MockElement) this.children.push(child);
    return child;
  }
  append(...nodes: Array<MockNode | string>): void {
    for (const node of nodes) {
      this.appendChild(typeof node === "string" ? new MockNode(node) : node);
    }
  }
  replaceChildren(...nodes: Array<MockNode | string>): void {
    this.clearChildren();
    this.nodeValue = "";
    this.rawHtml = "";
    this.append(...nodes);
  }
  insertAdjacentHTML(_position: string, html: string): void {
    this.rawHtml += html;
    const stub = new MockElement("svg", this.ownerDoc);
    const m = /class="([^"]+)"/.exec(html);
    if (m?.[1]) stub.className = m[1];
    this.appendChild(stub);
  }
  contains(target: unknown): boolean {
    return (
      target === this ||
      this.childNodes.some(
        (c) => c === target || (c instanceof MockElement && c.contains(target)),
      )
    );
  }

  addEventListener(
    type: string,
    listener: EventListenerFn,
    options?: { signal?: AbortSignal },
  ): void {
    if (options?.signal?.aborted) return;
    const list = this.listeners.get(type);
    if (list) list.push(listener);
    else this.listeners.set(type, [listener]);
    options?.signal?.addEventListener(
      "abort",
      () => this.removeEventListener(type, listener),
      { once: true },
    );
  }
  removeEventListener(type: string, listener: EventListenerFn): void {
    const list = this.listeners.get(type);
    const idx = list?.indexOf(listener) ?? -1;
    if (idx >= 0) list!.splice(idx, 1);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload: Record<string, unknown> = {
      type,
      target: this,
      currentTarget: this,
      key: "",
      preventDefault() {},
      stopPropagation() {},
      ...event,
    };
    const snapshot = this.listeners.get(type)?.slice() ?? [];
    for (const listener of snapshot) listener(payload);
  }
  dispatchEvent(type: string, event: Record<string, unknown> = {}): void {
    this.dispatch(type, event);
  }
  click(): void {
    if (!this.disabled) this.dispatch("click");
  }
  focus(): void {
    this.focusCount += 1;
    this.ownerDoc.activeElement = this;
    this.dispatch("focus");
  }
  scrollIntoView(): void {}

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): MockElement[] {
    const parts = selector.split(",").map((s) => s.trim());
    return findAll(
      this,
      (node) => node !== this && parts.some((p) => matchesSelector(node, p)),
    );
  }
}

function matchesSelector(node: MockElement, selector: string): boolean {
  if (selector.startsWith("."))
    return node.classList.contains(selector.slice(1));
  const tagClass = /^([a-z]+)\.([a-z0-9_-]+)$/i.exec(selector);
  if (tagClass) {
    return (
      node.tagName === tagClass[1]!.toLowerCase() &&
      node.classList.contains(tagClass[2]!)
    );
  }
  const attr = /^([a-z]+)?\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(selector);
  if (attr) {
    const [, tag, name, expected] = attr;
    if (tag && node.tagName !== tag.toLowerCase()) return false;
    const actual = node.getAttribute(name!);
    return actual !== null && (expected === undefined || actual === expected);
  }
  return node.tagName === selector.toLowerCase();
}

export class MockDocument {
  activeElement: MockElement | null = null;
  private readonly root = new MockElement("document", this);

  createElement = (tag: string): MockElement => new MockElement(tag, this);
  createTextNode = (text: string): MockNode => new MockNode(text);
  addEventListener(
    type: string,
    listener: EventListenerFn,
    options?: { signal?: AbortSignal },
  ): void {
    this.root.addEventListener(type, listener, options);
  }
  removeEventListener(type: string, listener: EventListenerFn): void {
    this.root.removeEventListener(type, listener);
  }
}

export function installMockDom(
  onBeforeEach?: () => void,
  onAfterEach?: () => void,
): MockDocument {
  const doc = new MockDocument();
  const keys = ["document", "window", "Node"] as const;
  const saved: Record<string, unknown> = {};

  beforeAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const k of keys) saved[k] = g[k];
    Object.assign(g, {
      document: doc,
      window: { Telegram: undefined },
      Node: MockNode,
    });
  });
  afterAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const k of keys) {
      if (saved[k] === undefined) delete g[k];
      else g[k] = saved[k];
    }
  });
  beforeEach(() => {
    doc.activeElement = null;
    onBeforeEach?.();
  });
  if (onAfterEach) afterEach(onAfterEach);
  return doc;
}

function findAll(
  root: MockElement,
  pred: (el: MockElement) => boolean,
): MockElement[] {
  const matches: MockElement[] = [];
  const visit = (node: MockElement): void => {
    if (pred(node)) matches.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return matches;
}

function requireEl(
  el: MockElement | null | undefined,
  msg: string,
): MockElement {
  if (!el) throw new Error(msg);
  return el;
}

const rowLabel = (el: MockElement): string | undefined =>
  el.querySelector(".tg-row-label")?.textContent;

export const findByClass = (root: MockElement, cls: string): MockElement[] =>
  findAll(root, (node) => node.classList.contains(cls));

export const findSectionByHeader = (
  root: MockElement,
  headerText: string,
): MockElement | undefined =>
  root.querySelectorAll(".tg-group").find((group) => {
    const h = group.querySelector(".tg-section-header");
    return (
      (h?.querySelector(".tg-section-header-title") ?? h)?.textContent ===
      headerText
    );
  });

export const findRadioButton = (
  section: MockElement,
  labelText: string,
): MockElement =>
  requireEl(
    findAll(
      section,
      (n) => n.getAttribute("role") === "radio" && rowLabel(n) === labelText,
    )[0],
    `Radio row "${labelText}" not found`,
  );

export function findToggleInput(
  section: MockElement,
  labelText: string,
): MockElement {
  const row = requireEl(
    findAll(
      section,
      (n) => n.tagName === "label" && rowLabel(n) === labelText,
    )[0],
    `Toggle row "${labelText}" not found`,
  );
  return requireEl(
    row.querySelector(".tg-switch-input"),
    `Switch input in "${labelText}" not found`,
  );
}

export const findNavRowsByLabel = (
  root: MockElement,
  label: string,
): MockElement[] =>
  root
    .querySelectorAll(".tg-row--interactive")
    .filter((row) => rowLabel(row) === label);

export const findInfoRowValue = (
  section: MockElement,
  labelText: string,
): MockElement | null =>
  section
    .querySelectorAll(".tg-row")
    .find((el) => rowLabel(el) === labelText)
    ?.querySelector(".tg-row-value") ?? null;

export const findInputByFieldKey = (
  root: MockElement,
  key: string,
): MockElement =>
  requireEl(
    root.querySelectorAll("input").find((el) => el.dataset.fieldKey === key),
    `Input with fieldKey "${key}" not found`,
  );

export const findActionButton = (
  root: MockElement,
  label: string,
): MockElement =>
  requireEl(
    root
      .querySelectorAll("button")
      .find((el) => el.textContent.trim() === label),
    `Button "${label}" not found`,
  );

export const makeDefaultSettings = (
  overrides: Partial<RuntimeSettings> = {},
): RuntimeSettings => ({
  ...cloneRuntimeSettings(DEFAULT_RUNTIME_SETTINGS),
  ...overrides,
});

export function createMockScreenContext(options?: {
  settings?: Partial<RuntimeSettings> | undefined;
  data?: Partial<AppData> | undefined;
  errors?: Record<string, string> | undefined;
  onRerender?: (() => void) | undefined;
  overrides?: Partial<ScreenContext> | undefined;
}): {
  ctx: ScreenContext;
  navigations: Route[];
  updates: Array<{ key: string; value: unknown; save?: string | undefined }>;
  toasts: string[];
} {
  const settings = makeDefaultSettings(options?.settings);
  const navigations: Route[] = [];
  const updates: Array<{
    key: string;
    value: unknown;
    save?: string | undefined;
  }> = [];
  const toasts: string[] = [];
  const data = createInitialAppData(
    { settings, defaults: makeDefaultSettings() },
    options?.data,
  );
  const rerender = () => options?.onRerender?.();

  const applyBatch: ScreenContext["updateDraftBatch"] = (patch, opts) => {
    for (const [key, value] of Object.entries(patch)) {
      (ctx.data.draft as unknown as Record<string, unknown>)[key] = value;
      updates.push({ key, value, save: opts?.save });
    }
    if (opts?.rerender) rerender();
  };

  const ctx: ScreenContext = {
    data,
    errors: options?.errors ?? {},
    navigate: (route) => navigations.push(route),
    updateDraft: (key, value, opts) =>
      applyBatch({ [key]: value } as Partial<RuntimeSettings>, opts),
    updateDraftBatch: applyBatch,
    flushSave: () => {},
    rerender,
    showToast: (msg) => toasts.push(msg),
    resetAllSettings: asyncNoop,
    reapplyGroupSettings: asyncNoop,
    refreshThreads: asyncNoop,
    compactThread: asyncNoop,
    clearThread: asyncNoop,
    loadModelCatalog: asyncNoop,
    loadTranscriptionModels: asyncNoop,
    loadModelEndpoints: asyncNoop,
    loadKarmaUsers: asyncNoop,
    loadDecisionModels: asyncNoop,
    loadKarmaUserDetail: asyncNoop,
    adjustKarmaUser: asyncFalse,
    resetKarmaUser: asyncFalse,
    loadMcpServers: asyncNoop,
    createMcpServer: unmockedMcp,
    updateMcpServer: unmockedMcp,
    deleteMcpServer: asyncFalse,
    testMcpServer: asyncNull,
    loadReminders: asyncNoop,
    cancelReminder: asyncFalse,
    loadProactiveTriggers: asyncNoop,
    clearProactiveTriggers: asyncFalse,
    ...options?.overrides,
  };

  return { ctx, navigations, updates, toasts };
}
