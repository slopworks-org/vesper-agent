import type { RuntimeSettingKey, RuntimeSettings } from "../settings-store.ts";
import type {
  AdminKarmaUserDetailResponse,
  AdminMcpServer,
  AdminMcpServerCreateInput,
  AdminMcpServerUpdateInput,
  AdminModelEndpointInfo,
  AdminModelsResponse,
} from "../types.ts";
import { adminApi, ApiError } from "./api.ts";
import {
  type AutosaveSnapshot,
  type AutosaveStatus,
  createAutosaveController,
} from "./autosave.ts";
import { createIconSvg, createSection, el } from "./components.ts";
import {
  buildNavStackForRoute,
  buildRouteUrl,
  parseRouteFromSearch,
  routesEqual,
} from "./routing.ts";
import {
  renderAccessChatScreen,
  renderAccessScreen,
  resetAccessChatScreenState,
  resetAccessScreenState,
} from "./screens/access.ts";
import {
  renderAliasesScreen,
  resetAliasesScreenState,
} from "./screens/aliases.ts";
import { renderContextScreen } from "./screens/context.ts";
import type {
  DraftSaveMode,
  McpServerMutationResult,
  ScreenContext,
} from "./screens/context-types.ts";
import {
  renderDiagnosticsScreen,
  setReapplyingGroupSettings,
} from "./screens/diagnostics.ts";
import { renderHomeScreen } from "./screens/home.ts";
import {
  cleanupKarmaScreen,
  renderKarmaScreen,
  renderKarmaUserScreen,
  resetKarmaScreenState,
} from "./screens/karma.ts";
import {
  renderMcpServerScreen,
  resetMcpServerScreenState,
} from "./screens/mcp-server.ts";
import { cleanupMediaScreen, renderMediaScreen } from "./screens/media.ts";
import { cleanupModelScreen, renderModelScreen } from "./screens/model.ts";
import { renderProactiveScreen } from "./screens/proactive.ts";
import { renderPromptScreen } from "./screens/prompt.ts";
import {
  renderProviderScreen,
  resetProviderScreenState,
} from "./screens/provider.ts";
import {
  renderThreadDetailScreen,
  renderThreadsScreen,
  setThreadBusyAction,
  setThreadDetailLoading,
} from "./screens/threads.ts";
import { renderToolsScreen, resetToolsScreenState } from "./screens/tools.ts";
import {
  type AppData,
  cloneRuntimeSettings,
  computeToolsSummary,
  createInitialAppData,
  getValidTranscriptionModelIds as resolveValidTranscriptionModelIds,
  type ProactiveTriggerFilter,
  type Route,
  validateDraftSettings,
} from "./state.ts";
import {
  bindBackButton,
  haptics,
  initTelegramWebApp,
  setClosingConfirmation,
  showDestructiveConfirm,
  showNativeAlert,
  showNativeConfirm,
  syncBackButton,
} from "./tg.ts";

const appEl = document.getElementById("app") as HTMLElement;
const saveStatusEl = document.getElementById("save-status") as HTMLElement;
const toastEl = document.getElementById("toast") as HTMLElement;

const SAVING_PILL_DELAY_MS = 150;
const SAVED_PILL_DURATION_MS = 1_400;
const SCROLL_CANCEL_EVENTS = [
  "wheel",
  "touchstart",
  "pointerdown",
  "keydown",
] as const;

const SAVE_CHECK_SVG = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>`;
const SAVE_WARN_SVG = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="7.5"/><path d="M10 6.5v4"/><circle cx="10" cy="13.5" r="0.6" fill="currentColor"/></svg>`;

const SIMPLE_SCREENS = {
  home: renderHomeScreen,
  model: renderModelScreen,
  prompt: renderPromptScreen,
  aliases: renderAliasesScreen,
  access: renderAccessScreen,
  context: renderContextScreen,
  media: renderMediaScreen,
  threads: renderThreadsScreen,
  karma: renderKarmaScreen,
  tools: renderToolsScreen,
  proactive: renderProactiveScreen,
  diagnostics: renderDiagnosticsScreen,
} as const;

const PARENT_CHILD_ROUTES: Readonly<
  Partial<Record<Route["name"], Route["name"]>>
> = {
  "thread-detail": "threads",
  provider: "model",
  "karma-user": "karma",
  "mcp-server": "tools",
  "access-chat": "access",
};

let data: AppData | null = null;
let serverErrors: Record<string, string> = {};
let validModelIds: ReadonlySet<string> | null = null;
let validDecisionModelIds: ReadonlySet<string> | null = null;
const inFlightLoads = new Map<string, Promise<void>>();
let proactiveRequestId = 0;
let proactiveInFlightFilter: ProactiveTriggerFilter | null = null;
let proactiveLoadedFilter: ProactiveTriggerFilter | null = null;
let isResetting = false;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let savingDelayTimer: ReturnType<typeof setTimeout> | undefined;
let savedHideTimer: ReturnType<typeof setTimeout> | undefined;
let prevSaveStatusKind: AutosaveStatus["kind"] = "idle";

interface NavEntry {
  route: Route;
  scrollY: number;
  historyBacked: boolean;
}
interface AdminHistoryState {
  adminSession: string;
  historyIndex: number;
}
interface RerenderOptions {
  preserveFocus?: boolean;
  skipIfDialogOpen?: boolean;
  syncChromeAfter?: boolean;
}

const HISTORY_SESSION_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const navStack: NavEntry[] = [
  { route: { name: "home" }, scrollY: 0, historyBacked: false },
];
let currentHistoryIndex = 0;
let pendingHistoryBacks = 0;
let threadDetailRequestId = 0;
let karmaUserDetailRequestId = 0;
let pendingScrollRaf: number | null = null;
let focusScrollTimer: ReturnType<typeof setTimeout> | undefined;
let detachScrollCancelListeners: (() => void) | null = null;

const getErrorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const currentRoute = (): Route => navStack.at(-1)?.route ?? { name: "home" };

const isAdminHistoryState = (value: unknown): value is AdminHistoryState =>
  typeof value === "object" &&
  value !== null &&
  "adminSession" in value &&
  value.adminSession === HISTORY_SESSION_ID &&
  "historyIndex" in value &&
  typeof value.historyIndex === "number";

function syncHistory(mode: "replace" | "push", route: Route): boolean {
  const nextIndex =
    mode === "push" ? currentHistoryIndex + 1 : currentHistoryIndex;
  try {
    const state: AdminHistoryState = {
      adminSession: HISTORY_SESSION_ID,
      historyIndex: nextIndex,
    };
    const url = buildRouteUrl(window.location, route);
    if (mode === "push") {
      window.history.pushState(state, "", url);
      currentHistoryIndex = nextIndex;
    } else {
      window.history.replaceState(state, "", url);
    }
    return true;
  } catch {
    return false;
  }
}

function resetNavStack(
  target: Route,
  homeScrollY = 0,
  historyBackedLast = false,
): void {
  const rebuilt = buildNavStackForRoute(target);
  navStack.splice(
    0,
    navStack.length,
    ...rebuilt.map((route, i) => ({
      route,
      scrollY: i === 0 && route.name === "home" ? homeScrollY : 0,
      historyBacked: i === rebuilt.length - 1 ? historyBackedLast : false,
    })),
  );
}

function cancelPendingScrollReset(): void {
  if (pendingScrollRaf !== null) {
    cancelAnimationFrame(pendingScrollRaf);
    pendingScrollRaf = null;
  }
  detachScrollCancelListeners?.();
  detachScrollCancelListeners = null;
}

const getScrollY = (): number =>
  Math.max(
    window.scrollY,
    document.documentElement.scrollTop,
    document.body?.scrollTop ?? 0,
  );

function applyScrollTop(top: number): void {
  window.scrollTo({ top, left: 0, behavior: "instant" });
  window.scrollTo(0, top);
  document.documentElement.scrollTop = top;
  if (document.body) document.body.scrollTop = top;
}

function scrollAfterTransition(top: number): void {
  cancelPendingScrollReset();
  applyScrollTop(top);
  for (const ev of SCROLL_CANCEL_EVENTS) {
    window.addEventListener(ev, cancelPendingScrollReset, { passive: true });
  }
  detachScrollCancelListeners = () => {
    for (const ev of SCROLL_CANCEL_EVENTS) {
      window.removeEventListener(ev, cancelPendingScrollReset);
    }
  };
  pendingScrollRaf = requestAnimationFrame(() => {
    pendingScrollRaf = null;
    detachScrollCancelListeners?.();
    detachScrollCancelListeners = null;
    applyScrollTop(top);
  });
}

function blurActiveElement(): void {
  clearTimeout(focusScrollTimer);
  focusScrollTimer = undefined;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) active.blur();
}

function cleanupActiveComboboxScreens(keep?: Route["name"]): void {
  if (keep !== "model") cleanupModelScreen();
  if (keep !== "media") cleanupMediaScreen();
  if (keep !== "karma") cleanupKarmaScreen();
}

function resetAllScreenStates(): void {
  resetAccessScreenState();
  resetAliasesScreenState();
  resetProviderScreenState();
  resetKarmaScreenState();
  resetToolsScreenState();
  resetMcpServerScreenState();
  resetProactiveFilterState();
}

function syncScreenResets(from: Route | undefined, to: Route): void {
  if (
    (from?.name === "access" || from?.name === "access-chat") &&
    to.name !== "access" &&
    to.name !== "access-chat"
  ) {
    resetAccessScreenState();
  }
  if (
    from?.name === "access-chat" &&
    (to.name !== "access-chat" || to.chatId !== from.chatId)
  ) {
    resetAccessChatScreenState();
  }
  if (from?.name === "aliases" && to.name !== "aliases") {
    resetAliasesScreenState();
  }
  if (
    from?.name === "provider" &&
    (to.name !== "provider" || to.target !== from.target)
  ) {
    resetProviderScreenState();
  }
  if (
    (from?.name === "karma" || from?.name === "karma-user") &&
    to.name !== "karma" &&
    to.name !== "karma-user"
  ) {
    resetKarmaScreenState();
  }
  if (from?.name === "tools" && to.name !== "tools") resetToolsScreenState();
  if (from?.name === "proactive" && to.name !== "proactive") {
    resetProactiveFilterState();
  }
  if (
    from?.name === "mcp-server" &&
    (to.name !== "mcp-server" || to.serverId !== from.serverId)
  ) {
    resetMcpServerScreenState();
  }
}

function rerenderPreservingState(options?: RerenderOptions): void {
  if (options?.skipIfDialogOpen && appEl.querySelector("dialog[open]")) return;
  const active = options?.preserveFocus ? document.activeElement : null;
  const fieldKey =
    active instanceof HTMLInputElement
      ? (active.dataset.fieldKey ?? null)
      : null;
  const selStart =
    active instanceof HTMLInputElement ? active.selectionStart : null;
  const selEnd =
    active instanceof HTMLInputElement ? active.selectionEnd : null;

  const scrollY = getScrollY();
  renderCurrentScreen("none");
  applyScrollTop(scrollY);

  if (fieldKey) {
    const next = appEl.querySelector<HTMLInputElement>(
      `input[data-field-key="${fieldKey}"]`,
    );
    if (next) {
      next.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null) {
        const len = next.value.length;
        try {
          next.setSelectionRange(
            Math.min(selStart, len),
            Math.min(selEnd, len),
          );
        } catch {
          // Input types that disallow selection ranges can ignore this
        }
      }
    }
  }
  if (options?.syncChromeAfter) syncChrome();
}

function rerenderIf(
  routes: readonly Route["name"][],
  options?: RerenderOptions,
): void {
  if (routes.includes(currentRoute().name)) rerenderPreservingState(options);
}

async function alertError(error: unknown, fallback: string): Promise<void> {
  haptics.error();
  await showNativeAlert(getErrorMessage(error, fallback));
}

function showToast(message: string): void {
  if (prevSaveStatusKind === "saved") hideSavePill();
  clearTimeout(toastTimer);
  toastEl.textContent = message;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = undefined;
  }, 1_900);
}

const getValidTranscriptionModelIds = (): ReadonlySet<string> | null =>
  data ? resolveValidTranscriptionModelIds(data) : null;

function getMergedErrors(): Record<string, string> {
  if (!data) return {};
  return {
    ...serverErrors,
    ...validateDraftSettings(data.draft, {
      validModelIds,
      validDecisionModelIds,
      validTranscriptionModelIds: getValidTranscriptionModelIds(),
      saved: data.saved,
    }),
  };
}

function clearSavePillTimers(): void {
  clearTimeout(savingDelayTimer);
  clearTimeout(savedHideTimer);
  savingDelayTimer = undefined;
  savedHideTimer = undefined;
}

function hideSavePill(): void {
  clearSavePillTimers();
  saveStatusEl.hidden = true;
  saveStatusEl.className = "tg-save-pill";
  saveStatusEl.replaceChildren();
}

const isTextEntryFocused = (): boolean => {
  const active = document.activeElement;
  return (
    (active instanceof HTMLInputElement && active.type !== "checkbox") ||
    active instanceof HTMLTextAreaElement
  );
};

function syncInlineErrors(): void {
  const errors = getMergedErrors();
  for (const input of appEl.querySelectorAll<HTMLInputElement>(
    "input[data-field-key]",
  )) {
    const key = input.dataset.fieldKey;
    if (key) {
      input.classList.toggle("tg-inline-input--error", Boolean(errors[key]));
    }
  }

  for (const group of appEl.querySelectorAll<HTMLElement>(
    "section.tg-group[data-error-keys]",
  )) {
    const errKey = (group.dataset.errorKeys ?? "")
      .split(",")
      .map((s) => s.trim())
      .find((key) => key && errors[key]);
    const errMsg = errKey ? errors[errKey] : undefined;
    const nextText = errMsg ?? group.dataset.defaultFooter ?? "";
    const existing = group.querySelector<HTMLElement>(
      ":scope > .tg-section-footer",
    );
    if (!nextText) {
      existing?.remove();
      continue;
    }
    const isErr = Boolean(errMsg);
    if (existing) {
      existing.textContent = nextText;
      existing.classList.toggle("tg-section-footer--error", isErr);
    } else {
      const footer = el(
        "p",
        `tg-section-footer${isErr ? " tg-section-footer--error" : ""}`,
        nextText,
      );
      const card = group.querySelector<HTMLElement>(":scope > .tg-section");
      if (card) card.after(footer);
      else group.appendChild(footer);
    }
  }
}

function setSavePill(
  modifier: string,
  leading: HTMLElement,
  text: string,
  extra?: HTMLElement,
): void {
  saveStatusEl.className = `tg-save-pill tg-save-pill--${modifier}`;
  const label = el("span", "tg-save-pill-text", text);
  saveStatusEl.replaceChildren(
    ...(extra ? [leading, label, extra] : [leading, label]),
  );
  saveStatusEl.hidden = false;
}

function makePillIcon(svg: string): HTMLElement {
  const icon = el("span", "tg-save-pill-icon");
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = svg;
  return icon;
}

function showSavingPill(): void {
  savingDelayTimer = undefined;
  const spinner = el("span", "tg-save-spinner");
  spinner.setAttribute("aria-hidden", "true");
  setSavePill("saving", spinner, "Saving…");
}

function renderSaveStatusPill(
  status: AutosaveStatus,
  prevKind: AutosaveStatus["kind"],
): void {
  const wasVisible = !saveStatusEl.hidden;
  if (status.kind === "idle" || status.kind === "pending")
    return hideSavePill();
  if (status.kind === "saving") {
    if (
      prevKind === "saving" &&
      (savingDelayTimer !== undefined || wasVisible)
    ) {
      return;
    }
    clearSavePillTimers();
    if (wasVisible) showSavingPill();
    else savingDelayTimer = setTimeout(showSavingPill, SAVING_PILL_DELAY_MS);
    return;
  }

  clearSavePillTimers();
  if (status.kind === "saved") {
    setSavePill("saved", makePillIcon(SAVE_CHECK_SVG), "Saved");
    if (prevKind !== "saved") haptics.success();
    savedHideTimer = setTimeout(() => {
      savedHideTimer = undefined;
      if (prevSaveStatusKind === "saved") hideSavePill();
    }, SAVED_PILL_DURATION_MS);
    return;
  }

  if (prevKind !== status.kind) haptics.error();
  if (status.kind === "invalid") {
    syncInlineErrors();
    setSavePill("invalid", makePillIcon(SAVE_WARN_SVG), "Check invalid fields");
    return;
  }

  const msg =
    status.message && status.message.length <= 36
      ? status.message
      : "Couldn't save";
  const retryBtn = el("button", "tg-save-retry", "Retry");
  retryBtn.type = "button";
  retryBtn.addEventListener("click", () => {
    haptics.impactLight();
    autosave.retry();
  });
  setSavePill("error", makePillIcon(SAVE_WARN_SVG), msg, retryBtn);
}

const autosave = createAutosaveController({
  getData: () => data,
  getValidModelIds: () => validModelIds,
  getValidDecisionModelIds: () => validDecisionModelIds,
  getValidTranscriptionModelIds,
  savePatch: (patch) => adminApi.updateSettings(patch),
  getServerErrors: () => serverErrors,
  setServerErrors: (errors) => {
    serverErrors = errors;
  },
  onStateChange: (snapshot: AutosaveSnapshot) => {
    const prevKind = prevSaveStatusKind;
    prevSaveStatusKind = snapshot.status.kind;
    renderSaveStatusPill(snapshot.status, prevKind);
    setClosingConfirmation(data ? snapshot.needsClosingConfirmation : false);
  },
  onSaved: ({ overriddenKeysChanged, botUpdated }) => {
    const route = currentRoute().name;
    if (
      !isTextEntryFocused() &&
      ((route === "home" && (overriddenKeysChanged || botUpdated)) ||
        (route === "diagnostics" && botUpdated))
    ) {
      rerenderPreservingState();
    }
  },
});

function syncChrome(): void {
  syncBackButton(navStack.length > 1);
  if (!data) {
    setClosingConfirmation(false);
    hideSavePill();
    return;
  }
  setClosingConfirmation(autosave.getSnapshot().needsClosingConfirmation);
}

function makeSkeletonBar(w: string, h: string, mb?: string): HTMLElement {
  const bar = el("div", "tg-skeleton-bar");
  bar.style.width = w;
  bar.style.height = h;
  if (mb) bar.style.marginBottom = mb;
  return bar;
}

const makeSkeletonRows = (count: number): HTMLElement[] =>
  Array.from({ length: count }, () => {
    const row = el("div", "tg-row tg-row--has-icon");
    row.append(
      el("div", "tg-skeleton-bar tg-skeleton-icon"),
      makeSkeletonBar("55%", "15px"),
    );
    return row;
  });

function renderSkeleton(): void {
  cleanupActiveComboboxScreens();
  const screen = el("div", "screen");
  const inner = el("div", "screen-inner");
  const header = el("div", "tg-profile-header");
  const avatar = el("div", "tg-skeleton-bar tg-skeleton-avatar");
  avatar.style.marginBottom = "12px";
  header.append(
    avatar,
    makeSkeletonBar("140px", "18px", "8px"),
    makeSkeletonBar("100px", "13px"),
  );
  inner.append(
    header,
    createSection({ rows: makeSkeletonRows(3) }),
    createSection({ rows: makeSkeletonRows(2) }),
  );
  screen.appendChild(inner);
  appEl.replaceChildren(screen);
  syncChrome();
}

function renderStateView(params: {
  icon: "lock" | "alert";
  tone: "danger" | "accent";
  title: string;
  description: string;
  retryLabel?: string | undefined;
  onRetry?: (() => void) | undefined;
}): void {
  cleanupActiveComboboxScreens();
  const view = el("div", "tg-state-view screen--enter-fade");
  const iconWrap = el("div", `tg-state-icon tg-state-icon--${params.tone}`);
  iconWrap.appendChild(createIconSvg(params.icon));
  view.append(
    iconWrap,
    el("h1", "tg-state-title", params.title),
    el("p", "tg-state-desc", params.description),
  );
  if (params.retryLabel && params.onRetry) {
    const btn = el("button", "tg-state-btn", params.retryLabel);
    btn.type = "button";
    btn.addEventListener("click", params.onRetry);
    view.appendChild(btn);
  }
  appEl.replaceChildren(view);
  syncChrome();
}

function runSingleFlight<T>(
  key: string,
  options: {
    coalesceWhenForce?: boolean | undefined;
    force?: boolean | undefined;
    skipIfReady?: boolean | undefined;
    onStart?: ((d: AppData) => void) | undefined;
    fetch: () => Promise<T>;
    onSuccess: (d: AppData, res: T) => void;
    onError?: ((d: AppData, error: unknown) => void) | undefined;
    onFinally: (d: AppData) => void;
  },
): Promise<void> {
  if (!data) return Promise.resolve();
  const existing = inFlightLoads.get(key);
  if (existing && (options.coalesceWhenForce || !options.force))
    return existing;
  if (!options.force && options.skipIfReady) return Promise.resolve();

  const currentData = data;
  options.onStart?.(currentData);

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await options.fetch();
      if (data === currentData) options.onSuccess(currentData, res);
    } catch (error) {
      if (data === currentData) options.onError?.(currentData, error);
    } finally {
      if (inFlightLoads.get(key) === request) inFlightLoads.delete(key);
      if (data === currentData) options.onFinally(currentData);
    }
  })();

  inFlightLoads.set(key, request);
  return request;
}

function runCatalogLoad(options: {
  key: string;
  coalesceWhenForce?: boolean | undefined;
  force?: boolean | undefined;
  skipIfReady: boolean;
  routes: readonly Route["name"][];
  requireModelFieldOnStart?: boolean | undefined;
  skipIfDialogOpen?: boolean | undefined;
  onStart: (d: AppData) => void;
  fetch: () => Promise<AdminModelsResponse>;
  onAvailable: (d: AppData, res: AdminModelsResponse) => void;
  onUnavailable: (d: AppData) => void;
  onDone?: ((d: AppData) => void) | undefined;
}): Promise<void> {
  const rerenderOpts: RerenderOptions = {
    preserveFocus: true,
    ...(options.skipIfDialogOpen ? { skipIfDialogOpen: true } : {}),
  };
  return runSingleFlight(options.key, {
    coalesceWhenForce: options.coalesceWhenForce,
    force: options.force,
    skipIfReady: options.skipIfReady,
    onStart: (d) => {
      options.onStart(d);
      if (
        !options.requireModelFieldOnStart ||
        appEl.querySelector("[data-model-field]")
      ) {
        rerenderIf(options.routes, rerenderOpts);
      }
    },
    fetch: options.fetch,
    onSuccess: (d, res) =>
      res.available ? options.onAvailable(d, res) : options.onUnavailable(d),
    onError: options.onUnavailable,
    onFinally: (d) => {
      options.onDone?.(d);
      rerenderIf(options.routes, rerenderOpts);
      syncInlineErrors();
      syncChrome();
    },
  });
}

async function runGuardedMutation<R>(options: {
  isBusy?: ((d: AppData) => boolean) | undefined;
  confirm?: ((d: AppData) => Promise<boolean>) | undefined;
  setBusy?: ((d: AppData, busy: boolean) => void) | undefined;
  renderStart?: (() => void) | undefined;
  renderEnd?: (() => void) | undefined;
  execute: (d: AppData) => Promise<R>;
  fallbackError: string;
  failValue: R;
}): Promise<R> {
  if (!data || options.isBusy?.(data)) return options.failValue;
  if (options.confirm) {
    const ok = await options.confirm(data);
    if (!ok || !data || options.isBusy?.(data)) return options.failValue;
  }
  const currentData = data;
  options.setBusy?.(currentData, true);
  options.renderStart?.();
  try {
    return await options.execute(currentData);
  } catch (error) {
    await alertError(error, options.fallbackError);
    return options.failValue;
  } finally {
    if (data === currentData) {
      options.setBusy?.(currentData, false);
      options.renderEnd?.();
    }
  }
}

function syncToolsSummary(d: AppData): void {
  d.toolsSummary = computeToolsSummary(
    d.draft,
    d.toolsSummary,
    d.mcpServersLoaded ? d.mcpServers : null,
    d.reminders,
  );
}

function upsertMcpServer(d: AppData, server: AdminMcpServer): void {
  const list = d.mcpServers ?? [];
  d.mcpServers = list.some((item) => item.id === server.id)
    ? list.map((item) => (item.id === server.id ? server : item))
    : [...list, server];
  syncToolsSummary(d);
}

function applyKarmaUserDetail(
  d: AppData,
  userId: number,
  res: AdminKarmaUserDetailResponse,
): void {
  d.karmaUserDetails[userId] = {
    user: res.user,
    tracked: res.tracked,
    events: res.events,
  };
  d.karmaSummary = res.summary;
  if (!res.tracked) {
    d.karmaUsers = d.karmaUsers.filter((u) => u.userId !== res.user.userId);
    return;
  }
  const idx = d.karmaUsers.findIndex((u) => u.userId === res.user.userId);
  if (idx >= 0) d.karmaUsers[idx] = res.user;
  else if (d.karmaUsersLoaded) d.karmaUsers = [res.user, ...d.karmaUsers];
}

function setModelEndpointsEntry(
  d: AppData,
  modelId: string,
  endpoints: AdminModelEndpointInfo[],
  status: "loading" | "ready" | "unavailable",
  cachedAt: number | null,
): void {
  d.modelEndpointsByModel.set(modelId, { endpoints, status, cachedAt });
}

async function handleLoadThreadDetail(
  threadKey: string,
  options?: { skipInitialRender?: boolean },
): Promise<void> {
  if (!data) return;
  const requestId = ++threadDetailRequestId;
  setThreadDetailLoading(threadKey);
  if (!options?.skipInitialRender) renderCurrentScreen("none");
  const isActive = () => {
    const r = currentRoute();
    return r.name === "thread-detail" && r.threadKey === threadKey;
  };
  try {
    const res = await adminApi.getThreadDetail(threadKey);
    data?.threadDetails.set(threadKey, res.thread);
  } catch (error) {
    if (requestId === threadDetailRequestId && isActive()) {
      await alertError(error, "Failed to load thread details.");
    }
  } finally {
    if (requestId === threadDetailRequestId) {
      setThreadDetailLoading(null);
      if (isActive()) renderCurrentScreen("none");
    }
  }
}

function runThreadAction(
  threadKey: string,
  action: "compact" | "clear",
  confirm: () => Promise<boolean>,
  execute: () => Promise<{
    thread: AppData["threadDetails"] extends Map<string, infer T>
      ? T | null
      : never;
    toast: string;
  }>,
  fallbackError: string,
): Promise<void> {
  return runGuardedMutation({
    confirm,
    setBusy: (_, busy) => setThreadBusyAction(busy ? action : null),
    renderStart: () => renderCurrentScreen("none"),
    renderEnd: () => renderCurrentScreen("none"),
    execute: async (d) => {
      const { thread, toast } = await execute();
      if (data !== d) return;
      if (thread) d.threadDetails.set(threadKey, thread);
      d.threads = (await adminApi.listThreads()).threads;
      haptics.success();
      showToast(toast);
    },
    fallbackError,
    failValue: undefined,
  });
}

function runKarmaUserMutation(
  userId: number,
  execute: () => Promise<AdminKarmaUserDetailResponse>,
  toastMessage: (res: AdminKarmaUserDetailResponse) => string,
  fallbackError: string,
  confirm?: () => Promise<boolean>,
): Promise<boolean> {
  return runGuardedMutation({
    isBusy: (d) => d.karmaUserBusy,
    confirm,
    setBusy: (d, busy) => {
      d.karmaUserBusy = busy;
    },
    renderStart: () => renderCurrentScreen("none"),
    renderEnd: () => rerenderPreservingState(),
    execute: async (d) => {
      const res = await execute();
      if (data !== d) return false;
      applyKarmaUserDetail(d, userId, res);
      haptics.success();
      showToast(toastMessage(res));
      return true;
    },
    fallbackError,
    failValue: false,
  });
}

async function runMcpSaveMutation(options: {
  execute: () => Promise<{ server: AdminMcpServer }>;
  onApplied: (d: AppData, server: AdminMcpServer) => void;
  toast: string;
  fallbackError: string;
  renderOnFinally: "full" | "preserve";
  afterFinally?: () => void;
}): Promise<McpServerMutationResult> {
  if (!data || data.mcpBusy) {
    return { ok: false, error: "Another operation is already in progress." };
  }
  const currentData = data;
  currentData.mcpBusy = true;
  rerenderPreservingState();
  try {
    const res = await options.execute();
    if (data !== currentData) return { ok: false, error: "Session changed." };
    options.onApplied(currentData, res.server);
    haptics.success();
    showToast(options.toast);
    return { ok: true, server: res.server };
  } catch (error) {
    haptics.error();
    return error instanceof ApiError
      ? { ok: false, error: error.message, fieldErrors: error.fieldErrors }
      : { ok: false, error: getErrorMessage(error, options.fallbackError) };
  } finally {
    if (data === currentData) {
      currentData.mcpBusy = false;
      if (options.renderOnFinally === "full") renderCurrentScreen("none");
      else rerenderPreservingState();
      options.afterFinally?.();
    }
  }
}

function resetProactiveFilterState(): void {
  if (!data) return;
  const wasNonDefault =
    data.proactiveFilter !== "all" || proactiveInFlightFilter === "triggered";
  data.proactiveFilter = "all";
  if (wasNonDefault) {
    proactiveRequestId += 1;
    inFlightLoads.delete("proactiveTriggers");
    proactiveInFlightFilter = null;
    data.proactiveLoading = false;
  }
}

const SCREEN_ACTIONS: Omit<
  ScreenContext,
  "data" | "errors" | "updateDraft" | "updateDraftBatch"
> = {
  navigate,
  flushSave: () => autosave.flush(),
  rerender: () =>
    rerenderPreservingState({ preserveFocus: true, syncChromeAfter: true }),
  showToast,

  async resetAllSettings() {
    if (!data || isResetting) return;
    const ok = await showDestructiveConfirm({
      title: "Reset Settings?",
      message:
        "All runtime overrides will revert to defaults from environment configuration.",
      confirmText: "Reset",
    });
    if (!ok || !data || isResetting) return;
    isResetting = true;
    try {
      await autosave.cancelAndWaitForIdle();
      const updated = await adminApi.resetSettings();
      data.saved = cloneRuntimeSettings(updated.settings);
      data.draft = cloneRuntimeSettings(updated.settings);
      data.defaults = cloneRuntimeSettings(updated.defaults);
      data.overriddenKeys = updated.overriddenKeys;
      if (updated.bot !== undefined) {
        data.status.bot = updated.bot;
      }
      serverErrors = {};
      resetAllScreenStates();
      syncToolsSummary(data);
      haptics.success();
      renderCurrentScreen("none");
      syncChrome();
      showToast("Settings reset to defaults");
    } catch (error) {
      autosave.resync();
      syncChrome();
      await alertError(error, "Failed to reset settings.");
    } finally {
      isResetting = false;
    }
  },

  reapplyGroupSettings: () =>
    runGuardedMutation({
      setBusy: (_, busy) => setReapplyingGroupSettings(busy),
      renderStart: () => renderCurrentScreen("none"),
      renderEnd: () => renderCurrentScreen("none"),
      execute: async (d) => {
        const result = await adminApi.reapplyGroupSettings();
        if (data !== d) return;
        d.status.bot = result.bot;
        if (result.bot.guestSettingsWarning) {
          haptics.error();
          showToast(
            result.updated
              ? "Group settings updated; Guest Mode warning"
              : "Guest Mode sync warning",
          );
        } else {
          haptics.success();
          showToast(
            result.updated
              ? "Telegram settings updated"
              : "Telegram settings already active",
          );
        }
      },
      fallbackError: "Failed to re-apply Telegram group settings.",
      failValue: undefined,
    }),

  refreshThreads: () =>
    runGuardedMutation({
      execute: async (d) => {
        const res = await adminApi.listThreads();
        if (data !== d) return;
        d.threads = res.threads;
        renderCurrentScreen("none");
        showToast("Threads refreshed");
      },
      fallbackError: "Failed to refresh threads.",
      failValue: undefined,
    }),

  compactThread: (threadKey) =>
    runThreadAction(
      threadKey,
      "compact",
      () =>
        showNativeConfirm(
          "Summarize older messages in this thread now if it exceeds context budgets?",
        ),
      async () => {
        const res = await adminApi.compactThread(threadKey);
        return {
          thread: res.thread,
          toast: res.result.compacted
            ? `Compacted to epoch e${res.result.epoch ?? "?"}`
            : `No compaction needed (${res.result.reason})`,
        };
      },
      "Compaction failed.",
    ),

  clearThread: (threadKey) =>
    runThreadAction(
      threadKey,
      "clear",
      () =>
        showDestructiveConfirm({
          title: "Clear Thread Memory?",
          message:
            "Delete all stored messages, attachments, and compacted summaries for this thread? This cannot be undone.",
          confirmText: "Clear",
        }),
      async () => {
        const res = await adminApi.clearThread(threadKey);
        return {
          thread: res.thread,
          toast: `Thread cleared (epoch e${res.epoch})`,
        };
      },
      "Failed to clear thread.",
    ),

  loadModelCatalog: (options) =>
    runCatalogLoad({
      key: "modelCatalog",
      coalesceWhenForce: true,
      force: options?.force,
      skipIfReady: data?.modelCatalogStatus === "ready",
      routes: ["model", "media"],
      requireModelFieldOnStart: true,
      skipIfDialogOpen: true,
      onStart: (d) => {
        d.modelCatalogStatus = "loading";
      },
      fetch: () => adminApi.listModels(),
      onAvailable: (d, res) => {
        d.modelCatalog = res.models;
        d.modelCatalogStatus = "ready";
        validModelIds = new Set(res.models.map((m) => m.id));
      },
      onUnavailable: (d) => {
        d.modelCatalog = [];
        d.modelCatalogStatus = "unavailable";
        validModelIds = null;
      },
    }),

  loadTranscriptionModels: (options) =>
    runCatalogLoad({
      key: "transcriptionModels",
      coalesceWhenForce: true,
      force: options?.force,
      skipIfReady: data?.transcriptionModelsStatus === "ready",
      routes: ["media"],
      requireModelFieldOnStart: true,
      skipIfDialogOpen: true,
      onStart: (d) => {
        d.transcriptionModelsStatus = "loading";
      },
      fetch: () =>
        adminApi.listTranscriptionModels(
          options?.force ? { refresh: true } : undefined,
        ),
      onAvailable: (d, res) => {
        d.transcriptionModels = res.models;
        d.transcriptionModelsStatus = "ready";
      },
      onUnavailable: (d) => {
        d.transcriptionModels = [];
        d.transcriptionModelsStatus = "unavailable";
      },
    }),

  loadModelEndpoints(modelId, options) {
    const normalized = modelId.trim();
    if (!normalized || !normalized.includes("/")) return Promise.resolve();
    const existing = data?.modelEndpointsByModel.get(normalized);
    return runSingleFlight(`endpoints:${normalized}`, {
      coalesceWhenForce: true,
      force: options?.force,
      skipIfReady: existing?.status === "ready",
      onStart: (d) => {
        setModelEndpointsEntry(
          d,
          normalized,
          existing?.endpoints ?? [],
          "loading",
          existing?.cachedAt ?? null,
        );
        if (currentRoute().name === "provider") renderCurrentScreen("none");
      },
      fetch: () =>
        adminApi.listModelEndpoints(normalized, { refresh: options?.force }),
      onSuccess: (d, res) =>
        setModelEndpointsEntry(
          d,
          normalized,
          res.available ? res.endpoints : [],
          res.available ? "ready" : "unavailable",
          res.cachedAt,
        ),
      onError: (d) =>
        setModelEndpointsEntry(d, normalized, [], "unavailable", null),
      onFinally: () => {
        const r = currentRoute().name;
        if (r === "provider") rerenderPreservingState();
        else if (r === "model") {
          rerenderPreservingState({
            preserveFocus: true,
            skipIfDialogOpen: true,
          });
        }
      },
    });
  },

  loadKarmaUsers: (force = false) =>
    runSingleFlight("karmaUsers", {
      force,
      skipIfReady: Boolean(data?.karmaUsersLoaded),
      onStart: (d) => {
        d.karmaUsersLoading = true;
        d.karmaUsersError = null;
        rerenderIf(["karma"], { preserveFocus: true });
      },
      fetch: () => adminApi.getKarma(),
      onSuccess: (d, res) => {
        d.karmaSummary = res.summary;
        d.karmaUsers = res.users;
        d.karmaUsersLoaded = true;
        d.karmaUsersError = null;
        if (force) showToast("Tracked users refreshed");
      },
      onError: (d, err) => {
        d.karmaUsersError = getErrorMessage(
          err,
          "Failed to load tracked users.",
        );
      },
      onFinally: (d) => {
        d.karmaUsersLoading = false;
        const r = currentRoute().name;
        if (r === "karma") rerenderPreservingState({ preserveFocus: true });
        else if (r === "home") rerenderPreservingState();
      },
    }),

  loadDecisionModels: (forceRefresh = false) =>
    runCatalogLoad({
      key: "decisionModels",
      force: forceRefresh,
      skipIfReady: Boolean(
        data?.decisionModelsAvailable && data.decisionModels.length > 0,
      ),
      routes: ["karma"],
      onStart: (d) => {
        d.decisionModelsLoading = true;
      },
      fetch: () =>
        adminApi.getKarmaModels(forceRefresh ? { refresh: true } : undefined),
      onAvailable: (d, res) => {
        d.decisionModels = res.models;
        d.decisionModelsAvailable = true;
        validDecisionModelIds =
          res.models.length > 0 ? new Set(res.models.map((m) => m.id)) : null;
        if (forceRefresh) showToast("Decision models refreshed");
      },
      onUnavailable: (d) => {
        d.decisionModels = [];
        d.decisionModelsAvailable = false;
        validDecisionModelIds = null;
      },
      onDone: (d) => {
        d.decisionModelsLoading = false;
      },
    }),

  async loadKarmaUserDetail(userId, force = false) {
    if (!data || (!force && data.karmaUserDetails[userId])) return;
    const currentData = data;
    const requestId = ++karmaUserDetailRequestId;
    currentData.karmaUserDetailLoading = userId;
    currentData.karmaUserDetailError = null;
    const isViewing = () => {
      const r = currentRoute();
      return r.name === "karma-user" && r.userId === userId;
    };
    if (isViewing() && !currentData.karmaUserDetails[userId]) {
      renderCurrentScreen("none");
    }
    try {
      const res = await adminApi.getKarmaUserDetail(userId);
      if (data === currentData) applyKarmaUserDetail(currentData, userId, res);
    } catch (error) {
      if (data === currentData && requestId === karmaUserDetailRequestId) {
        currentData.karmaUserDetailError = getErrorMessage(
          error,
          "Failed to load user karma details.",
        );
      }
    } finally {
      if (data === currentData && requestId === karmaUserDetailRequestId) {
        currentData.karmaUserDetailLoading = null;
        if (isViewing()) rerenderPreservingState();
      }
    }
  },

  adjustKarmaUser: (userId, body) =>
    runKarmaUserMutation(
      userId,
      () => adminApi.adjustKarmaUser(userId, body),
      (res) =>
        body.unblock && body.delta === undefined && body.score === undefined
          ? "User unblocked"
          : `Karma updated to ${res.user.score}`,
      "Failed to update user karma.",
    ),

  resetKarmaUser: (userId) =>
    runKarmaUserMutation(
      userId,
      () => adminApi.resetKarmaUser(userId),
      () => "Karma reset to 100",
      "Failed to reset user karma.",
      () =>
        showDestructiveConfirm({
          title: "Reset User Karma?",
          message:
            "Reset this user's karma score to 100, clear strikes, and lift any active block?",
          confirmText: "Reset",
        }),
    ),

  loadMcpServers: (force = false) =>
    runSingleFlight("mcpServers", {
      force,
      skipIfReady: Boolean(data?.mcpServersLoaded),
      onStart: (d) => {
        d.mcpServersLoading = true;
        d.mcpServersError = null;
        const r = currentRoute();
        if (
          r.name === "tools" ||
          (r.name === "mcp-server" &&
            r.serverId !== "new" &&
            !d.mcpServers?.some((item) => item.id === r.serverId))
        ) {
          rerenderPreservingState();
        }
      },
      fetch: () => adminApi.listMcpServers(),
      onSuccess: (d, res) => {
        d.mcpServers = res.servers;
        d.mcpServersLoaded = true;
        d.mcpServersError = null;
        syncToolsSummary(d);
      },
      onError: (d, err) => {
        d.mcpServersError = getErrorMessage(err, "Failed to load MCP servers.");
      },
      onFinally: (d) => {
        d.mcpServersLoading = false;
        const r = currentRoute();
        if (
          r.name === "tools" ||
          r.name === "home" ||
          (r.name === "mcp-server" &&
            r.serverId !== "new" &&
            !isTextEntryFocused())
        ) {
          rerenderPreservingState();
        }
      },
    }),

  createMcpServer(input: AdminMcpServerCreateInput) {
    let shouldBackfill = false;
    return runMcpSaveMutation({
      execute: () => adminApi.createMcpServer(input),
      onApplied: (d, server) => {
        if (d.mcpServersLoaded) {
          upsertMcpServer(d, server);
        } else {
          d.mcpServers = [server];
          const s = d.toolsSummary;
          d.toolsSummary = {
            ...s,
            mcpServerCount: s.mcpServerCount + 1,
            activeMcpServerCount:
              s.activeMcpServerCount + (server.enabled ? 1 : 0),
            activeMcpToolCount:
              s.activeMcpToolCount +
              (server.enabled ? server.activeToolCount : 0),
            mcpErrorCount:
              s.mcpErrorCount +
              (server.enabled && server.lastStatus === "error" ? 1 : 0),
          };
          shouldBackfill = true;
        }
        const top = navStack.at(-1);
        if (top?.route.name === "mcp-server" && top.route.serverId === "new") {
          top.route = { name: "mcp-server", serverId: server.id };
          syncHistory("replace", currentRoute());
        }
      },
      toast: "MCP server added",
      fallbackError: "Failed to add MCP server.",
      renderOnFinally: "full",
      afterFinally: () => {
        if (shouldBackfill) void SCREEN_ACTIONS.loadMcpServers(true);
      },
    });
  },

  updateMcpServer: (id: string, patch: AdminMcpServerUpdateInput) =>
    runMcpSaveMutation({
      execute: () => adminApi.updateMcpServer(id, patch),
      onApplied: (d, server) => {
        upsertMcpServer(d, server);
        const r = currentRoute();
        if (r.name === "mcp-server" && r.serverId === id) {
          resetMcpServerScreenState();
        }
      },
      toast: "MCP server saved",
      fallbackError: "Failed to save MCP server.",
      renderOnFinally: "preserve",
    }),

  deleteMcpServer(id) {
    let navigatedAway = false;
    return runGuardedMutation({
      isBusy: (d) => d.mcpBusy,
      confirm: (d) => {
        const server = d.mcpServers?.find((item) => item.id === id);
        return showDestructiveConfirm({
          title: "Remove MCP Server?",
          message: server
            ? `Remove "${server.name}" and its cached tools?`
            : "Remove this MCP server and its cached tools?",
          confirmText: "Remove",
        });
      },
      setBusy: (d, busy) => {
        d.mcpBusy = busy;
      },
      renderStart: () => renderCurrentScreen("none"),
      renderEnd: () => {
        if (!navigatedAway) renderCurrentScreen("none");
      },
      execute: async (d) => {
        await adminApi.deleteMcpServer(id);
        if (data !== d) return false;
        d.mcpServers = (d.mcpServers ?? []).filter((item) => item.id !== id);
        syncToolsSummary(d);
        resetMcpServerScreenState();
        haptics.success();
        showToast("MCP server removed");
        d.mcpBusy = false;
        const r = currentRoute();
        if (r.name === "mcp-server" && r.serverId === id) {
          navigatedAway = true;
          if (navStack.length > 1) goBack();
          else navigate({ name: "tools" });
        }
        return true;
      },
      fallbackError: "Failed to remove MCP server.",
      failValue: false,
    });
  },

  testMcpServer: (id) =>
    runGuardedMutation<AdminMcpServer | null>({
      isBusy: (d) => d.mcpTestingId !== null || d.mcpBusy,
      setBusy: (d, busy) => {
        d.mcpTestingId = busy ? id : null;
      },
      renderStart: () => rerenderPreservingState(),
      renderEnd: () => rerenderPreservingState(),
      execute: async (d) => {
        const res = await adminApi.testMcpServer(id);
        if (data !== d) return null;
        upsertMcpServer(d, res.server);
        if (res.server.lastStatus === "ok") {
          haptics.success();
          const n = res.server.discoveredTools.length;
          showToast(
            `Connected · ${n} ${n === 1 ? "tool" : "tools"} discovered`,
          );
        } else {
          haptics.error();
          showToast("Connection check failed");
        }
        return res.server;
      },
      fallbackError: "Failed to test MCP server.",
      failValue: null,
    }),

  loadReminders: (force = false) =>
    runSingleFlight("reminders", {
      force,
      skipIfReady: data?.reminders !== null,
      onStart: (d) => {
        d.remindersLoading = true;
        d.remindersError = null;
        rerenderIf(["tools"]);
      },
      fetch: () => adminApi.listReminders(),
      onSuccess: (d, res) => {
        d.reminders = res.reminders;
        d.remindersError = null;
        syncToolsSummary(d);
        if (force) showToast("Reminders refreshed");
      },
      onError: (d, err) => {
        d.remindersError = getErrorMessage(err, "Failed to load reminders.");
      },
      onFinally: (d) => {
        d.remindersLoading = false;
        rerenderIf(["tools", "mcp-server", "home"]);
      },
    }),

  cancelReminder: (id) =>
    runGuardedMutation({
      isBusy: (d) => d.reminderBusyId !== null,
      setBusy: (d, busy) => {
        d.reminderBusyId = busy ? id : null;
      },
      renderStart: () => rerenderIf(["tools", "mcp-server", "home"]),
      renderEnd: () => rerenderIf(["tools", "mcp-server", "home"]),
      execute: async (d) => {
        await adminApi.cancelReminder(id);
        if (data !== d) return false;
        d.reminders = (d.reminders ?? []).filter((item) => item.id !== id);
        syncToolsSummary(d);
        haptics.success();
        showToast("Reminder cancelled");
        return true;
      },
      fallbackError: "Failed to cancel reminder.",
      failValue: false,
    }),

  async loadProactiveTriggers(force = false, options) {
    if (!data) return;
    const currentData = data;
    const nextFilter = options?.filter ?? currentData.proactiveFilter;
    const filterChanged =
      nextFilter !== proactiveLoadedFilter ||
      nextFilter !== currentData.proactiveFilter;
    const existing = inFlightLoads.get("proactiveTriggers");
    if (existing && !force && proactiveInFlightFilter === nextFilter) {
      return existing;
    }
    if (
      !force &&
      !filterChanged &&
      currentData.proactiveLoaded &&
      currentData.proactiveError === null
    ) {
      return;
    }

    const requestId = ++proactiveRequestId;
    const wasLoaded = currentData.proactiveLoaded;
    currentData.proactiveFilter = nextFilter;
    currentData.proactiveLoading = true;
    currentData.proactiveError = null;
    proactiveInFlightFilter = nextFilter;
    rerenderIf(["proactive"], { preserveFocus: true });

    let request: Promise<void> | undefined;
    request = (async () => {
      try {
        const res = await adminApi.getProactiveTriggers({
          limit: 50,
          triggeredOnly: nextFilter === "triggered",
        });
        if (data !== currentData || requestId !== proactiveRequestId) return;
        currentData.proactiveSummary = res.summary;
        currentData.proactiveHealth = res.health;
        currentData.proactiveTriggers = res.triggers;
        currentData.proactiveLoaded = true;
        currentData.proactiveError = null;
        proactiveLoadedFilter = nextFilter;
        if (force) showToast("Trigger log refreshed");
      } catch (error) {
        if (data !== currentData || requestId !== proactiveRequestId) return;
        const msg = getErrorMessage(
          error,
          "Failed to load proactive trigger log.",
        );
        currentData.proactiveError = msg;
        if ((force || filterChanged) && wasLoaded) {
          haptics.error();
          showToast(msg);
        }
      } finally {
        if (inFlightLoads.get("proactiveTriggers") === request) {
          inFlightLoads.delete("proactiveTriggers");
          proactiveInFlightFilter = null;
        }
        if (data === currentData && requestId === proactiveRequestId) {
          currentData.proactiveLoading = false;
          const r = currentRoute().name;
          if (r === "proactive")
            rerenderPreservingState({ preserveFocus: true });
          else if (r === "home") rerenderPreservingState();
        }
      }
    })();
    inFlightLoads.set("proactiveTriggers", request);
    return request;
  },

  clearProactiveTriggers: () =>
    runGuardedMutation({
      isBusy: (d) => d.proactiveBusy,
      confirm: () =>
        showDestructiveConfirm({
          title: "Clear Trigger Log?",
          message:
            "Delete all logged proactive trigger evaluations? This cannot be undone.",
          confirmText: "Clear",
        }),
      setBusy: (d, busy) => {
        if (busy) {
          inFlightLoads.delete("proactiveTriggers");
          proactiveInFlightFilter = null;
          d.proactiveLoading = false;
        }
        d.proactiveBusy = busy;
      },
      renderStart: () => rerenderIf(["proactive", "home"]),
      renderEnd: () => rerenderIf(["proactive", "home"]),
      execute: async (d) => {
        const clearReqId = ++proactiveRequestId;
        const res = await adminApi.clearProactiveTriggers();
        if (data !== d) return false;
        if (clearReqId === proactiveRequestId) {
          d.proactiveTriggers = [];
          d.proactiveSummary = res.summary;
          d.proactiveLoaded = true;
          d.proactiveError = null;
          proactiveLoadedFilter = d.proactiveFilter;
        }
        haptics.success();
        showToast(
          res.cleared === 1
            ? "Cleared 1 trigger log entry"
            : `Cleared ${res.cleared} trigger log entries`,
        );
        return true;
      },
      fallbackError: "Failed to clear trigger log.",
      failValue: false,
    }),
};

function prefetchForRoute(
  route: Route,
  options?: { skipLoadedThread?: boolean },
): void {
  if (!data) return;
  switch (route.name) {
    case "thread-detail":
      if (
        !options?.skipLoadedThread ||
        !data.threadDetails.has(route.threadKey)
      ) {
        void handleLoadThreadDetail(route.threadKey, {
          skipInitialRender: true,
        });
      }
      break;
    case "model":
      void SCREEN_ACTIONS.loadModelCatalog();
      if (data.draft.model.trim()) {
        void SCREEN_ACTIONS.loadModelEndpoints(data.draft.model);
      }
      if (data.draft.compactionModel?.trim()) {
        void SCREEN_ACTIONS.loadModelEndpoints(data.draft.compactionModel);
      }
      break;
    case "provider":
      void SCREEN_ACTIONS.loadModelEndpoints(
        route.target === "compaction"
          ? (data.draft.compactionModel ?? data.draft.model)
          : data.draft.model,
      );
      break;
    case "media":
      void SCREEN_ACTIONS.loadModelCatalog();
      void SCREEN_ACTIONS.loadTranscriptionModels();
      break;
    case "karma":
      void SCREEN_ACTIONS.loadKarmaUsers();
      void SCREEN_ACTIONS.loadDecisionModels();
      break;
    case "karma-user":
      void SCREEN_ACTIONS.loadKarmaUserDetail(route.userId, true);
      break;
    case "tools":
      void SCREEN_ACTIONS.loadMcpServers();
      if (data.draft.toolRemindersEnabled) void SCREEN_ACTIONS.loadReminders();
      break;
    case "mcp-server":
      if (route.serverId !== "new") void SCREEN_ACTIONS.loadMcpServers();
      break;
    case "proactive":
      void SCREEN_ACTIONS.loadProactiveTriggers();
      break;
    default:
      break;
  }
}

function finishRouteTransition(
  transition: "push" | "pop" | "fade",
  scrollTop: number,
): void {
  blurActiveElement();
  renderCurrentScreen(transition);
  syncChrome();
  scrollAfterTransition(scrollTop);
}

function navigate(route: Route): void {
  autosave.flush();
  const top = navStack.at(-1);
  if (top && routesEqual(top.route, route)) return;
  if (navStack.length >= 2 && routesEqual(navStack.at(-2)!.route, route)) {
    goBack();
    return;
  }
  if (top) top.scrollY = getScrollY();
  pendingHistoryBacks = 0;
  syncScreenResets(top?.route, route);
  navStack.push({
    route,
    scrollY: 0,
    historyBacked: syncHistory("push", route),
  });
  prefetchForRoute(route);
  finishRouteTransition("push", 0);
}

function goBack(): void {
  autosave.flush();
  if (navStack.length <= 1 || pendingHistoryBacks > 0) return;
  haptics.impactLight();
  const top = navStack.at(-1);
  if (top?.historyBacked && currentHistoryIndex > 0) {
    pendingHistoryBacks += 1;
    try {
      window.history.back();
      return;
    } catch {
      pendingHistoryBacks = Math.max(0, pendingHistoryBacks - 1);
    }
  }
  const popped = navStack.pop();
  const target = navStack.at(-1)!;
  syncScreenResets(popped?.route, target.route);
  prefetchForRoute(target.route);
  syncHistory("replace", target.route);
  finishRouteTransition("pop", target.scrollY);
}

function handlePopState(event: PopStateEvent): void {
  autosave.flush();
  pendingHistoryBacks = Math.max(0, pendingHistoryBacks - 1);
  if (!data) return;
  currentHistoryIndex = isAdminHistoryState(event.state)
    ? event.state.historyIndex
    : 0;

  const nextRoute = parseRouteFromSearch(
    window.location.search,
    data.threads[0]?.threadKey,
  );
  if (routesEqual(currentRoute(), nextRoute)) {
    syncHistory("replace", currentRoute());
    return;
  }

  let existingIndex = -1;
  for (let i = navStack.length - 2; i >= 0; i -= 1) {
    if (routesEqual(navStack[i]!.route, nextRoute)) {
      existingIndex = i;
      break;
    }
  }

  const prevTop = navStack.at(-1);
  if (existingIndex >= 0) {
    navStack.splice(existingIndex + 1);
    const target = navStack[existingIndex]!;
    syncScreenResets(prevTop?.route, target.route);
    prefetchForRoute(target.route);
    finishRouteTransition("pop", target.scrollY);
    return;
  }

  if (prevTop) prevTop.scrollY = getScrollY();
  syncScreenResets(prevTop?.route, nextRoute);

  if (prevTop && PARENT_CHILD_ROUTES[nextRoute.name] === prevTop.route.name) {
    navStack.push({
      route: nextRoute,
      scrollY: 0,
      historyBacked: currentHistoryIndex > 0,
    });
  } else {
    const homeScrollY =
      navStack[0]?.route.name === "home" ? navStack[0].scrollY : 0;
    resetNavStack(nextRoute, homeScrollY, currentHistoryIndex > 0);
  }

  prefetchForRoute(nextRoute, { skipLoadedThread: true });
  finishRouteTransition("push", 0);
}

function commitDraftChanges(
  keys: readonly RuntimeSettingKey[],
  options?: { rerender?: boolean; save?: DraftSaveMode },
): void {
  const mode = options?.save ?? (options?.rerender ? "immediate" : "debounced");
  autosave.notifyDraftChanges(keys, mode);
  if (options?.rerender) renderCurrentScreen("none");
  else syncInlineErrors();
  syncChrome();
}

function createScreenContext(): ScreenContext {
  if (!data) throw new Error("App data is not initialized.");
  const currentData = data;
  const updateDraftBatch: ScreenContext["updateDraftBatch"] = (patch, opts) => {
    if (isResetting) return;
    const keys = Object.keys(patch) as RuntimeSettingKey[];
    if (keys.length === 0) return;
    for (const key of keys) {
      (currentData.draft as Record<RuntimeSettingKey, unknown>)[key] =
        patch[key];
    }
    commitDraftChanges(keys, opts);
  };

  return {
    ...SCREEN_ACTIONS,
    data: currentData,
    errors: getMergedErrors(),
    updateDraft: (key, value, opts) =>
      updateDraftBatch({ [key]: value } as Partial<RuntimeSettings>, opts),
    updateDraftBatch,
  };
}

function renderScreenContent(ctx: ScreenContext, route: Route): HTMLElement {
  switch (route.name) {
    case "provider":
      return renderProviderScreen(ctx, route.target);
    case "thread-detail":
      return renderThreadDetailScreen(ctx, route.threadKey);
    case "karma-user":
      return renderKarmaUserScreen(ctx, route.userId);
    case "mcp-server":
      return renderMcpServerScreen(ctx, route.serverId);
    case "access-chat":
      return renderAccessChatScreen(ctx, route.chatId);
    default:
      return SIMPLE_SCREENS[route.name](ctx);
  }
}

function renderCurrentScreen(
  transition: "push" | "pop" | "fade" | "none",
): void {
  if (!data) return;
  const route = currentRoute();
  cleanupActiveComboboxScreens(route.name);
  const screen = el(
    "div",
    `screen${transition === "none" ? "" : ` screen--enter-${transition}`}`,
  );
  screen.appendChild(renderScreenContent(createScreenContext(), route));
  appEl.replaceChildren(screen);
}

const AUTH_ERROR_VIEWS = [
  {
    match: (e: ApiError) => e.status === 403,
    icon: "lock" as const,
    tone: "danger" as const,
    title: "Access Restricted",
    description:
      "Only the configured bot owner can manage Vesper Agent settings.",
  },
  {
    match: (e: ApiError) => e.status === 401 && e.code === "missing_init_data",
    icon: "lock" as const,
    tone: "accent" as const,
    title: "Open in Telegram",
    description:
      "Launch this admin panel from the Vesper Agent bot inside Telegram.",
  },
  {
    match: (e: ApiError) => e.status === 401 && e.code === "expired",
    icon: "alert" as const,
    tone: "accent" as const,
    title: "Session Expired",
    description: "Close this window and reopen the admin panel from the bot.",
  },
] as const;

async function boot(): Promise<void> {
  await autosave.cancelAndWaitForIdle();
  pendingHistoryBacks = 0;
  resetNavStack({ name: "home" });
  renderSkeleton();
  try {
    data = createInitialAppData(await adminApi.getState());
    serverErrors = {};
    validModelIds = null;
    validDecisionModelIds = null;
    inFlightLoads.clear();
    proactiveRequestId += 1;
    proactiveInFlightFilter = null;
    proactiveLoadedFilter = null;
    resetAllScreenStates();
    const initialRoute = parseRouteFromSearch(
      window.location.search,
      data.threads[0]?.threadKey,
    );
    resetNavStack(initialRoute);
    syncHistory("replace", currentRoute());
    prefetchForRoute(initialRoute);
    renderCurrentScreen("fade");
    syncChrome();
    scrollAfterTransition(0);
  } catch (error) {
    data = null;
    const authView =
      error instanceof ApiError
        ? AUTH_ERROR_VIEWS.find((v) => v.match(error))
        : undefined;
    if (authView) return renderStateView(authView);
    renderStateView({
      icon: "alert",
      tone: "danger",
      title: "Could Not Load Settings",
      description: getErrorMessage(
        error,
        "Check your connection and try again.",
      ),
      retryLabel: "Try Again",
      onRetry: () => void boot(),
    });
  }
}

document.addEventListener("focusin", (event) => {
  const target = event.target;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    clearTimeout(focusScrollTimer);
    focusScrollTimer = setTimeout(() => {
      focusScrollTimer = undefined;
      if (target.isConnected) {
        target.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }, 140);
  }
});

try {
  if ("scrollRestoration" in window.history) {
    window.history.scrollRestoration = "manual";
  }
} catch {
  // Restricted WebViews may disallow mutating scrollRestoration
}
window.addEventListener("popstate", handlePopState);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") autosave.flush();
});
window.addEventListener("pagehide", () => autosave.flush());

initTelegramWebApp();
bindBackButton(goBack);
void boot();
