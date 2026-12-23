import type { KarmaUserState } from "../../karma-store.ts";
import type { RuntimeSettingKey, RuntimeSettings } from "../settings-store.ts";
import type {
  AdminMcpServer,
  AdminMcpServerCreateInput,
  AdminMcpServerUpdateInput,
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
  renderAccessScreen,
  resetAccessScreenState,
} from "./screens/access.ts";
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
  createDefaultProactiveSummary,
  createDefaultToolsSummary,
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

const SAVE_CHECK_SVG = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>`;
const SAVE_WARN_SVG = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="7.5"/><path d="M10 6.5v4"/><circle cx="10" cy="13.5" r="0.6" fill="currentColor"/></svg>`;

let data: AppData | null = null;
let serverErrors: Record<string, string> = {};
let validModelIds: ReadonlySet<string> | null = null;
let validDecisionModelIds: ReadonlySet<string> | null = null;
let modelCatalogPromise: Promise<void> | null = null;
let transcriptionModelsPromise: Promise<void> | null = null;
let karmaUsersPromise: Promise<void> | null = null;
let decisionModelsPromise: Promise<void> | null = null;
let mcpServersPromise: Promise<void> | null = null;
let remindersPromise: Promise<void> | null = null;
let proactiveTriggersPromise: Promise<void> | null = null;
let proactiveRequestId = 0;
let proactiveInFlightFilter: ProactiveTriggerFilter | null = null;
let proactiveLoadedFilter: ProactiveTriggerFilter | null = null;
const modelEndpointsPromises = new Map<string, Promise<void>>();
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

function currentRoute(): Route {
  return navStack.at(-1)?.route ?? { name: "home" };
}

function buildHistoryState(historyIndex: number): AdminHistoryState {
  return {
    adminSession: HISTORY_SESSION_ID,
    historyIndex,
  };
}

function isAdminHistoryState(value: unknown): value is AdminHistoryState {
  return (
    typeof value === "object" &&
    value !== null &&
    "adminSession" in value &&
    value.adminSession === HISTORY_SESSION_ID &&
    "historyIndex" in value &&
    typeof value.historyIndex === "number"
  );
}

function replaceHistoryForCurrentRoute(): void {
  try {
    window.history.replaceState(
      buildHistoryState(currentHistoryIndex),
      "",
      buildRouteUrl(window.location, currentRoute()),
    );
  } catch {
    // Restricted WebViews or history rate limits may reject replaceState
  }
}

function pushHistoryForRoute(route: Route): boolean {
  const nextIndex = currentHistoryIndex + 1;
  try {
    window.history.pushState(
      buildHistoryState(nextIndex),
      "",
      buildRouteUrl(window.location, route),
    );
    currentHistoryIndex = nextIndex;
    return true;
  } catch {
    return false;
  }
}

function cancelPendingScrollReset(): void {
  if (pendingScrollRaf !== null) {
    cancelAnimationFrame(pendingScrollRaf);
    pendingScrollRaf = null;
  }
  if (detachScrollCancelListeners) {
    detachScrollCancelListeners();
    detachScrollCancelListeners = null;
  }
}

function getScrollY(): number {
  return Math.max(
    window.scrollY,
    document.documentElement.scrollTop,
    document.body?.scrollTop ?? 0,
  );
}

function applyScrollTop(top: number): void {
  window.scrollTo({ top, left: 0, behavior: "instant" });
  window.scrollTo(0, top);
  document.documentElement.scrollTop = top;
  if (document.body) {
    document.body.scrollTop = top;
  }
}

function scrollAfterTransition(top: number): void {
  cancelPendingScrollReset();
  applyScrollTop(top);

  const onUserInput = (): void => {
    cancelPendingScrollReset();
  };
  const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  for (const eventName of events) {
    window.addEventListener(eventName, onUserInput, { passive: true });
  }
  detachScrollCancelListeners = () => {
    for (const eventName of events) {
      window.removeEventListener(eventName, onUserInput);
    }
  };

  pendingScrollRaf = requestAnimationFrame(() => {
    pendingScrollRaf = null;
    if (detachScrollCancelListeners) {
      detachScrollCancelListeners();
      detachScrollCancelListeners = null;
    }
    applyScrollTop(top);
  });
}

function blurActiveElement(): void {
  if (focusScrollTimer !== undefined) {
    clearTimeout(focusScrollTimer);
    focusScrollTimer = undefined;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) {
    active.blur();
  }
}

function syncScreenResets(fromRoute: Route | undefined, toRoute: Route): void {
  if (fromRoute?.name === "access" || toRoute.name === "access") {
    resetAccessScreenState();
  }
  if (
    fromRoute?.name === "provider" &&
    (toRoute.name !== "provider" || toRoute.target !== fromRoute.target)
  ) {
    resetProviderScreenState();
  }
  if (
    (fromRoute?.name === "karma" || fromRoute?.name === "karma-user") &&
    toRoute.name !== "karma" &&
    toRoute.name !== "karma-user"
  ) {
    resetKarmaScreenState();
  }
  if (fromRoute?.name === "tools" && toRoute.name !== "tools") {
    resetToolsScreenState();
  }
  if (fromRoute?.name === "proactive" && toRoute.name !== "proactive") {
    resetProactiveFilterState();
  }
  if (
    fromRoute?.name === "mcp-server" &&
    (toRoute.name !== "mcp-server" || toRoute.serverId !== fromRoute.serverId)
  ) {
    resetMcpServerScreenState();
  }
}

function hideToast(): void {
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  toastEl.hidden = true;
}

function showToast(message: string): void {
  if (prevSaveStatusKind === "saved") {
    hideSavePill();
  }
  hideToast();
  toastEl.textContent = message;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = undefined;
  }, 1_900);
}

function getValidTranscriptionModelIds(): ReadonlySet<string> | null {
  return data ? resolveValidTranscriptionModelIds(data) : null;
}

function getDraftValidationErrors(): Record<string, string> {
  if (!data) {
    return {};
  }
  return validateDraftSettings(data.draft, {
    validModelIds,
    validDecisionModelIds,
    validTranscriptionModelIds: getValidTranscriptionModelIds(),
    saved: data.saved,
  });
}

function clearSavePillTimers(): void {
  if (savingDelayTimer !== undefined) {
    clearTimeout(savingDelayTimer);
    savingDelayTimer = undefined;
  }
  if (savedHideTimer !== undefined) {
    clearTimeout(savedHideTimer);
    savedHideTimer = undefined;
  }
}

function hideSavePill(): void {
  clearSavePillTimers();
  saveStatusEl.hidden = true;
  saveStatusEl.className = "tg-save-pill";
  saveStatusEl.replaceChildren();
}

function isTextEntryFocused(): boolean {
  const active = document.activeElement;
  return (
    (active instanceof HTMLInputElement && active.type !== "checkbox") ||
    active instanceof HTMLTextAreaElement
  );
}

function getMergedErrors(): Record<string, string> {
  if (!data) {
    return {};
  }
  return {
    ...serverErrors,
    ...getDraftValidationErrors(),
  };
}

function syncInlineErrors(): void {
  const errors = getMergedErrors();

  const inputs = appEl.querySelectorAll<HTMLInputElement>(
    "input[data-field-key]",
  );
  for (const input of inputs) {
    const key = input.dataset.fieldKey;
    if (!key) {
      continue;
    }
    input.classList.toggle("tg-inline-input--error", Boolean(errors[key]));
  }

  const sections = appEl.querySelectorAll<HTMLElement>(
    "section.tg-group[data-error-keys]",
  );
  for (const group of sections) {
    const keys = (group.dataset.errorKeys ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    let errorMessage: string | undefined;
    for (const key of keys) {
      if (errors[key]) {
        errorMessage = errors[key];
        break;
      }
    }

    const defaultFooter = group.dataset.defaultFooter ?? "";
    const existingFooter = group.querySelector<HTMLElement>(
      ":scope > .tg-section-footer",
    );
    const sectionCard = group.querySelector<HTMLElement>(
      ":scope > .tg-section",
    );
    const insertFooter = (footer: HTMLElement): void => {
      if (sectionCard) {
        sectionCard.after(footer);
      } else {
        group.appendChild(footer);
      }
    };

    if (errorMessage) {
      if (existingFooter) {
        existingFooter.textContent = errorMessage;
        existingFooter.classList.add("tg-section-footer--error");
      } else {
        insertFooter(
          el("p", "tg-section-footer tg-section-footer--error", errorMessage),
        );
      }
    } else if (defaultFooter) {
      if (existingFooter) {
        existingFooter.textContent = defaultFooter;
        existingFooter.classList.remove("tg-section-footer--error");
      } else {
        insertFooter(el("p", "tg-section-footer", defaultFooter));
      }
    } else if (existingFooter) {
      existingFooter.remove();
    }
  }
}

function showSavingPill(): void {
  savingDelayTimer = undefined;
  saveStatusEl.className = "tg-save-pill tg-save-pill--saving";
  const spinner = el("span", "tg-save-spinner");
  spinner.setAttribute("aria-hidden", "true");
  const label = el("span", "tg-save-pill-text", "Saving…");
  saveStatusEl.replaceChildren(spinner, label);
  saveStatusEl.hidden = false;
}

function renderSaveStatusPill(
  status: AutosaveStatus,
  prevKind: AutosaveStatus["kind"],
): void {
  const wasVisible = !saveStatusEl.hidden;

  switch (status.kind) {
    case "idle":
    case "pending":
      hideSavePill();
      return;

    case "saving":
      if (
        prevKind === "saving" &&
        (savingDelayTimer !== undefined || wasVisible)
      ) {
        return;
      }
      clearSavePillTimers();
      if (wasVisible) {
        showSavingPill();
      } else {
        savingDelayTimer = setTimeout(showSavingPill, SAVING_PILL_DELAY_MS);
      }
      return;

    case "saved": {
      clearSavePillTimers();
      saveStatusEl.className = "tg-save-pill tg-save-pill--saved";
      const icon = el("span", "tg-save-pill-icon");
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = SAVE_CHECK_SVG;
      const label = el("span", "tg-save-pill-text", "Saved");
      saveStatusEl.replaceChildren(icon, label);
      saveStatusEl.hidden = false;
      if (prevKind !== "saved") {
        haptics.success();
      }
      savedHideTimer = setTimeout(() => {
        savedHideTimer = undefined;
        if (prevSaveStatusKind === "saved") {
          hideSavePill();
        }
      }, SAVED_PILL_DURATION_MS);
      return;
    }

    case "invalid": {
      clearSavePillTimers();
      syncInlineErrors();
      if (prevKind !== "invalid") {
        haptics.error();
      }
      saveStatusEl.className = "tg-save-pill tg-save-pill--invalid";
      const icon = el("span", "tg-save-pill-icon");
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = SAVE_WARN_SVG;
      const label = el("span", "tg-save-pill-text", "Check invalid fields");
      saveStatusEl.replaceChildren(icon, label);
      saveStatusEl.hidden = false;
      return;
    }

    case "error": {
      clearSavePillTimers();
      if (prevKind !== "error") {
        haptics.error();
      }
      saveStatusEl.className = "tg-save-pill tg-save-pill--error";
      const icon = el("span", "tg-save-pill-icon");
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = SAVE_WARN_SVG;
      const shortMessage =
        status.message && status.message.length <= 36
          ? status.message
          : "Couldn't save";
      const label = el("span", "tg-save-pill-text", shortMessage);
      const retryBtn = el("button", "tg-save-retry", "Retry");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", () => {
        haptics.impactLight();
        autosave.retry();
      });
      saveStatusEl.replaceChildren(icon, label, retryBtn);
      saveStatusEl.hidden = false;
      return;
    }
  }
}

function handleAutosaveStateChange(snapshot: AutosaveSnapshot): void {
  const prevKind = prevSaveStatusKind;
  prevSaveStatusKind = snapshot.status.kind;
  renderSaveStatusPill(snapshot.status, prevKind);
  setClosingConfirmation(data ? snapshot.needsClosingConfirmation : false);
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
  onStateChange: handleAutosaveStateChange,
  onSaved: ({ overriddenKeysChanged }) => {
    if (
      currentRoute().name === "home" &&
      overriddenKeysChanged &&
      !isTextEntryFocused()
    ) {
      const scrollY = getScrollY();
      renderCurrentScreen("none");
      applyScrollTop(scrollY);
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

function makeSkeletonRows(count: number): HTMLElement[] {
  return Array.from({ length: count }, () => {
    const row = el("div", "tg-row tg-row--has-icon");
    row.appendChild(el("div", "tg-skeleton-bar tg-skeleton-icon"));
    const bar = el("div", "tg-skeleton-bar");
    bar.style.width = "55%";
    bar.style.height = "15px";
    row.appendChild(bar);
    return row;
  });
}

function renderSkeleton(): void {
  cleanupModelScreen();
  cleanupMediaScreen();
  cleanupKarmaScreen();
  appEl.replaceChildren();
  const screen = el("div", "screen");
  const inner = el("div", "screen-inner");

  const header = el("div", "tg-profile-header");
  const avatar = el("div", "tg-skeleton-bar tg-skeleton-avatar");
  avatar.style.marginBottom = "12px";
  const t1 = el("div", "tg-skeleton-bar");
  t1.style.width = "140px";
  t1.style.height = "18px";
  t1.style.marginBottom = "8px";
  const t2 = el("div", "tg-skeleton-bar");
  t2.style.width = "100px";
  t2.style.height = "13px";
  header.append(avatar, t1, t2);
  inner.appendChild(header);

  inner.appendChild(createSection({ rows: makeSkeletonRows(3) }));
  inner.appendChild(createSection({ rows: makeSkeletonRows(2) }));
  screen.appendChild(inner);
  appEl.appendChild(screen);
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
  cleanupModelScreen();
  cleanupMediaScreen();
  cleanupKarmaScreen();
  appEl.replaceChildren();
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

  appEl.appendChild(view);
  syncChrome();
}

async function handleResetAllSettings(): Promise<void> {
  if (!data || isResetting) {
    return;
  }
  const confirmed = await showDestructiveConfirm({
    title: "Reset Settings?",
    message:
      "All runtime overrides will revert to defaults from environment configuration.",
    confirmText: "Reset",
  });
  if (!confirmed || !data || isResetting) {
    return;
  }

  isResetting = true;
  try {
    await autosave.cancelAndWaitForIdle();
    const updated = await adminApi.resetSettings();
    data.saved = cloneRuntimeSettings(updated.settings);
    data.draft = cloneRuntimeSettings(updated.settings);
    data.defaults = cloneRuntimeSettings(updated.defaults);
    data.overriddenKeys = updated.overriddenKeys;
    serverErrors = {};
    resetAccessScreenState();
    resetProviderScreenState();
    resetKarmaScreenState();
    resetToolsScreenState();
    resetMcpServerScreenState();
    resetProactiveFilterState();
    data.toolsSummary = computeToolsSummary(
      data.draft,
      data.toolsSummary,
      data.mcpServersLoaded ? data.mcpServers : null,
      data.reminders,
    );
    haptics.success();
    renderCurrentScreen("none");
    syncChrome();
    showToast("Settings reset to defaults");
  } catch (error) {
    autosave.resync();
    syncChrome();
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to reset settings.",
    );
  } finally {
    isResetting = false;
  }
}

async function handleReapplyGroupSettings(): Promise<void> {
  if (!data) {
    return;
  }
  setReapplyingGroupSettings(true);
  renderCurrentScreen("none");

  try {
    const result = await adminApi.reapplyGroupSettings();
    data.status.bot = result.bot;
    haptics.success();
    showToast(
      result.updated
        ? "Group settings updated"
        : "Group settings already active",
    );
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error
        ? error.message
        : "Failed to re-apply Telegram group settings.",
    );
  } finally {
    setReapplyingGroupSettings(false);
    renderCurrentScreen("none");
  }
}

async function handleRefreshThreads(): Promise<void> {
  if (!data) {
    return;
  }
  try {
    const res = await adminApi.listThreads();
    data.threads = res.threads;
    renderCurrentScreen("none");
    showToast("Threads refreshed");
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to refresh threads.",
    );
  }
}

async function handleLoadThreadDetail(
  threadKey: string,
  options?: { skipInitialRender?: boolean },
): Promise<void> {
  if (!data) {
    return;
  }
  const requestId = ++threadDetailRequestId;
  setThreadDetailLoading(threadKey);
  if (!options?.skipInitialRender) {
    renderCurrentScreen("none");
  }

  try {
    const res = await adminApi.getThreadDetail(threadKey);
    if (data) {
      data.threadDetails.set(threadKey, res.thread);
    }
  } catch (error) {
    if (requestId === threadDetailRequestId) {
      const active = currentRoute();
      if (active.name === "thread-detail" && active.threadKey === threadKey) {
        haptics.error();
        await showNativeAlert(
          error instanceof Error
            ? error.message
            : "Failed to load thread details.",
        );
      }
    }
  } finally {
    if (requestId === threadDetailRequestId) {
      setThreadDetailLoading(null);
      const active = currentRoute();
      if (active.name === "thread-detail" && active.threadKey === threadKey) {
        renderCurrentScreen("none");
      }
    }
  }
}

async function handleCompactThread(threadKey: string): Promise<void> {
  if (!data) {
    return;
  }
  const confirmed = await showNativeConfirm(
    "Summarize older messages in this thread now if it exceeds context budgets?",
  );
  if (!confirmed) {
    return;
  }

  setThreadBusyAction("compact");
  renderCurrentScreen("none");

  try {
    const res = await adminApi.compactThread(threadKey);
    if (res.thread) {
      data.threadDetails.set(threadKey, res.thread);
    }
    const listRes = await adminApi.listThreads();
    data.threads = listRes.threads;
    haptics.success();
    showToast(
      res.result.compacted
        ? `Compacted to epoch e${res.result.epoch ?? "?"}`
        : `No compaction needed (${res.result.reason})`,
    );
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Compaction failed.",
    );
  } finally {
    setThreadBusyAction(null);
    renderCurrentScreen("none");
  }
}

async function handleClearThread(threadKey: string): Promise<void> {
  if (!data) {
    return;
  }
  const confirmed = await showDestructiveConfirm({
    title: "Clear Thread Memory?",
    message:
      "Delete all stored messages, attachments, and compacted summaries for this thread? This cannot be undone.",
    confirmText: "Clear",
  });
  if (!confirmed) {
    return;
  }

  setThreadBusyAction("clear");
  renderCurrentScreen("none");

  try {
    const res = await adminApi.clearThread(threadKey);
    if (res.thread) {
      data.threadDetails.set(threadKey, res.thread);
    }
    const listRes = await adminApi.listThreads();
    data.threads = listRes.threads;
    haptics.success();
    showToast(`Thread cleared (epoch e${res.epoch})`);
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to clear thread.",
    );
  } finally {
    setThreadBusyAction(null);
    renderCurrentScreen("none");
  }
}

function rerenderModelPreservingFocus(): void {
  if (appEl.querySelector("dialog[open]")) {
    return;
  }
  const active = document.activeElement;
  let focusedFieldKey: string | null = null;
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;

  if (active instanceof HTMLInputElement && active.dataset.fieldKey) {
    focusedFieldKey = active.dataset.fieldKey;
    selectionStart = active.selectionStart;
    selectionEnd = active.selectionEnd;
  }

  const scrollY = getScrollY();
  renderCurrentScreen("none");
  applyScrollTop(scrollY);

  if (focusedFieldKey) {
    const nextInput = appEl.querySelector<HTMLInputElement>(
      `input[data-field-key="${focusedFieldKey}"]`,
    );
    if (nextInput) {
      nextInput.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null) {
        const len = nextInput.value.length;
        nextInput.setSelectionRange(
          Math.min(selectionStart, len),
          Math.min(selectionEnd, len),
        );
      }
    }
  }
}

async function handleLoadModelCatalog(options?: {
  force?: boolean;
}): Promise<void> {
  if (!data) {
    return;
  }
  if (modelCatalogPromise) {
    return modelCatalogPromise;
  }
  if (!options?.force && data.modelCatalogStatus === "ready") {
    return;
  }

  const currentData = data;
  currentData.modelCatalogStatus = "loading";
  const activeRouteName = currentRoute().name;
  const modelScreenMounted =
    (activeRouteName === "model" || activeRouteName === "media") &&
    appEl.querySelector("[data-model-field]") !== null;
  if (modelScreenMounted) {
    rerenderModelPreservingFocus();
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.listModels();
      if (data !== currentData) {
        return;
      }
      if (res.available) {
        currentData.modelCatalog = res.models;
        currentData.modelCatalogStatus = "ready";
        validModelIds = new Set(res.models.map((model) => model.id));
      } else {
        currentData.modelCatalog = [];
        currentData.modelCatalogStatus = "unavailable";
        validModelIds = null;
      }
    } catch {
      if (data !== currentData) {
        return;
      }
      currentData.modelCatalog = [];
      currentData.modelCatalogStatus = "unavailable";
      validModelIds = null;
    } finally {
      if (modelCatalogPromise === request) {
        modelCatalogPromise = null;
      }
      if (data === currentData) {
        const routeName = currentRoute().name;
        if (routeName === "model" || routeName === "media") {
          rerenderModelPreservingFocus();
        }
        syncInlineErrors();
        syncChrome();
      }
    }
  })();

  modelCatalogPromise = request;
  return request;
}

async function handleLoadTranscriptionModels(options?: {
  force?: boolean;
}): Promise<void> {
  if (!data) {
    return;
  }
  if (transcriptionModelsPromise) {
    return transcriptionModelsPromise;
  }
  if (!options?.force && data.transcriptionModelsStatus === "ready") {
    return;
  }

  const currentData = data;
  currentData.transcriptionModelsStatus = "loading";
  const mediaScreenMounted =
    currentRoute().name === "media" &&
    appEl.querySelector("[data-model-field]") !== null;
  if (mediaScreenMounted) {
    rerenderModelPreservingFocus();
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.listTranscriptionModels(
        options?.force ? { refresh: true } : undefined,
      );
      if (data !== currentData) {
        return;
      }
      if (res.available) {
        currentData.transcriptionModels = res.models;
        currentData.transcriptionModelsStatus = "ready";
      } else {
        currentData.transcriptionModels = [];
        currentData.transcriptionModelsStatus = "unavailable";
      }
    } catch {
      if (data !== currentData) {
        return;
      }
      currentData.transcriptionModels = [];
      currentData.transcriptionModelsStatus = "unavailable";
    } finally {
      if (transcriptionModelsPromise === request) {
        transcriptionModelsPromise = null;
      }
      if (data === currentData) {
        if (currentRoute().name === "media") {
          rerenderModelPreservingFocus();
        }
        syncInlineErrors();
        syncChrome();
      }
    }
  })();

  transcriptionModelsPromise = request;
  return request;
}

async function handleLoadModelEndpoints(
  modelId: string,
  options?: { force?: boolean },
): Promise<void> {
  if (!data) {
    return;
  }
  const normalized = modelId.trim();
  if (!normalized || !normalized.includes("/")) {
    return;
  }
  const existingPromise = modelEndpointsPromises.get(normalized);
  if (existingPromise) {
    return existingPromise;
  }
  const existingEntry = data.modelEndpointsByModel.get(normalized);
  if (!options?.force && existingEntry?.status === "ready") {
    return;
  }

  const currentData = data;
  currentData.modelEndpointsByModel.set(normalized, {
    endpoints: existingEntry?.endpoints ?? [],
    status: "loading",
    cachedAt: existingEntry?.cachedAt ?? null,
  });

  const route = currentRoute();
  if (route.name === "provider") {
    renderCurrentScreen("none");
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.listModelEndpoints(normalized, {
        refresh: options?.force,
      });
      if (data !== currentData) {
        return;
      }
      currentData.modelEndpointsByModel.set(normalized, {
        endpoints: res.available ? res.endpoints : [],
        status: res.available ? "ready" : "unavailable",
        cachedAt: res.cachedAt,
      });
    } catch {
      if (data !== currentData) {
        return;
      }
      currentData.modelEndpointsByModel.set(normalized, {
        endpoints: [],
        status: "unavailable",
        cachedAt: null,
      });
    } finally {
      if (modelEndpointsPromises.get(normalized) === request) {
        modelEndpointsPromises.delete(normalized);
      }
      if (data === currentData) {
        const activeRoute = currentRoute();
        if (activeRoute.name === "provider") {
          const scrollY = getScrollY();
          renderCurrentScreen("none");
          applyScrollTop(scrollY);
        } else if (activeRoute.name === "model") {
          rerenderModelPreservingFocus();
        }
      }
    }
  })();

  modelEndpointsPromises.set(normalized, request);
  return request;
}

function rerenderKarmaPreservingFocus(): void {
  const active = document.activeElement;
  let focusedFieldKey: string | null = null;
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;

  if (active instanceof HTMLInputElement && active.dataset.fieldKey) {
    focusedFieldKey = active.dataset.fieldKey;
    selectionStart = active.selectionStart;
    selectionEnd = active.selectionEnd;
  }

  const scrollY = getScrollY();
  renderCurrentScreen("none");
  applyScrollTop(scrollY);

  if (focusedFieldKey) {
    const nextInput = appEl.querySelector<HTMLInputElement>(
      `input[data-field-key="${focusedFieldKey}"]`,
    );
    if (nextInput) {
      nextInput.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null) {
        const len = nextInput.value.length;
        nextInput.setSelectionRange(
          Math.min(selectionStart, len),
          Math.min(selectionEnd, len),
        );
      }
    }
  }
}

function syncKarmaUserInList(user: KarmaUserState, tracked: boolean): void {
  if (!data) {
    return;
  }
  if (!tracked) {
    data.karmaUsers = data.karmaUsers.filter((u) => u.userId !== user.userId);
    return;
  }
  const index = data.karmaUsers.findIndex((u) => u.userId === user.userId);
  if (index >= 0) {
    data.karmaUsers[index] = user;
  } else if (data.karmaUsersLoaded) {
    data.karmaUsers = [user, ...data.karmaUsers];
  }
}

async function handleLoadKarmaUsers(force = false): Promise<void> {
  if (!data) {
    return;
  }
  if (!force && data.karmaUsersLoaded) {
    return;
  }
  if (karmaUsersPromise && !force) {
    return karmaUsersPromise;
  }

  const currentData = data;
  currentData.karmaUsersLoading = true;
  currentData.karmaUsersError = null;
  if (currentRoute().name === "karma") {
    rerenderKarmaPreservingFocus();
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.getKarma();
      if (data !== currentData) {
        return;
      }
      currentData.karmaSummary = res.summary;
      currentData.karmaUsers = res.users;
      currentData.karmaUsersLoaded = true;
      currentData.karmaUsersError = null;
      if (force) {
        showToast("Tracked users refreshed");
      }
    } catch (error) {
      if (data !== currentData) {
        return;
      }
      currentData.karmaUsersError =
        error instanceof Error
          ? error.message
          : "Failed to load tracked users.";
    } finally {
      if (karmaUsersPromise === request) {
        karmaUsersPromise = null;
      }
      if (data === currentData) {
        currentData.karmaUsersLoading = false;
        const active = currentRoute();
        if (active.name === "karma") {
          rerenderKarmaPreservingFocus();
        } else if (active.name === "home") {
          const scrollY = getScrollY();
          renderCurrentScreen("none");
          applyScrollTop(scrollY);
        }
      }
    }
  })();

  karmaUsersPromise = request;
  return request;
}

async function handleLoadDecisionModels(forceRefresh = false): Promise<void> {
  if (!data) {
    return;
  }
  if (
    !forceRefresh &&
    data.decisionModelsAvailable &&
    data.decisionModels.length > 0
  ) {
    return;
  }
  if (decisionModelsPromise && !forceRefresh) {
    return decisionModelsPromise;
  }

  const currentData = data;
  currentData.decisionModelsLoading = true;
  if (currentRoute().name === "karma") {
    rerenderKarmaPreservingFocus();
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.getKarmaModels(
        forceRefresh ? { refresh: true } : undefined,
      );
      if (data !== currentData) {
        return;
      }
      if (res.available) {
        currentData.decisionModels = res.models;
        currentData.decisionModelsAvailable = true;
        validDecisionModelIds =
          res.models.length > 0
            ? new Set(res.models.map((model) => model.id))
            : null;
        if (forceRefresh) {
          showToast("Decision models refreshed");
        }
      } else {
        currentData.decisionModels = [];
        currentData.decisionModelsAvailable = false;
        validDecisionModelIds = null;
      }
    } catch {
      if (data !== currentData) {
        return;
      }
      currentData.decisionModels = [];
      currentData.decisionModelsAvailable = false;
      validDecisionModelIds = null;
    } finally {
      if (decisionModelsPromise === request) {
        decisionModelsPromise = null;
      }
      if (data === currentData) {
        currentData.decisionModelsLoading = false;
        if (currentRoute().name === "karma") {
          rerenderKarmaPreservingFocus();
        }
        syncInlineErrors();
        syncChrome();
      }
    }
  })();

  decisionModelsPromise = request;
  return request;
}

async function handleLoadKarmaUserDetail(
  userId: number,
  force = false,
): Promise<void> {
  if (!data) {
    return;
  }
  if (!force && data.karmaUserDetails[userId]) {
    return;
  }

  const currentData = data;
  const requestId = ++karmaUserDetailRequestId;
  currentData.karmaUserDetailLoading = userId;
  currentData.karmaUserDetailError = null;
  const route = currentRoute();
  if (
    route.name === "karma-user" &&
    route.userId === userId &&
    !currentData.karmaUserDetails[userId]
  ) {
    renderCurrentScreen("none");
  }

  try {
    const res = await adminApi.getKarmaUserDetail(userId);
    if (data !== currentData) {
      return;
    }
    currentData.karmaUserDetails[userId] = {
      user: res.user,
      tracked: res.tracked,
      events: res.events,
    };
    currentData.karmaSummary = res.summary;
    syncKarmaUserInList(res.user, res.tracked);
  } catch (error) {
    if (data === currentData && requestId === karmaUserDetailRequestId) {
      currentData.karmaUserDetailError =
        error instanceof Error
          ? error.message
          : "Failed to load user karma details.";
    }
  } finally {
    if (data === currentData && requestId === karmaUserDetailRequestId) {
      currentData.karmaUserDetailLoading = null;
      const active = currentRoute();
      if (active.name === "karma-user" && active.userId === userId) {
        const scrollY = getScrollY();
        renderCurrentScreen("none");
        applyScrollTop(scrollY);
      }
    }
  }
}

async function handleAdjustKarmaUser(
  userId: number,
  body: {
    delta?: number | undefined;
    score?: number | undefined;
    unblock?: boolean | undefined;
    note?: string | undefined;
  },
): Promise<boolean> {
  if (!data || data.karmaUserBusy) {
    return false;
  }
  const currentData = data;
  currentData.karmaUserBusy = true;
  renderCurrentScreen("none");

  try {
    const res = await adminApi.adjustKarmaUser(userId, body);
    if (data !== currentData) {
      return false;
    }
    currentData.karmaUserDetails[userId] = {
      user: res.user,
      tracked: res.tracked,
      events: res.events,
    };
    currentData.karmaSummary = res.summary;
    syncKarmaUserInList(res.user, res.tracked);
    haptics.success();
    if (body.unblock && body.delta === undefined && body.score === undefined) {
      showToast("User unblocked");
    } else {
      showToast(`Karma updated to ${res.user.score}`);
    }
    return true;
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to update user karma.",
    );
    return false;
  } finally {
    if (data === currentData) {
      currentData.karmaUserBusy = false;
      const scrollY = getScrollY();
      renderCurrentScreen("none");
      applyScrollTop(scrollY);
    }
  }
}

async function handleResetKarmaUser(userId: number): Promise<boolean> {
  if (!data || data.karmaUserBusy) {
    return false;
  }
  const confirmed = await showDestructiveConfirm({
    title: "Reset User Karma?",
    message:
      "Reset this user's karma score to 100, clear strikes, and lift any active block?",
    confirmText: "Reset",
  });
  if (!confirmed || !data || data.karmaUserBusy) {
    return false;
  }

  const currentData = data;
  currentData.karmaUserBusy = true;
  renderCurrentScreen("none");

  try {
    const res = await adminApi.resetKarmaUser(userId);
    if (data !== currentData) {
      return false;
    }
    currentData.karmaUserDetails[userId] = {
      user: res.user,
      tracked: res.tracked,
      events: res.events,
    };
    currentData.karmaSummary = res.summary;
    syncKarmaUserInList(res.user, res.tracked);
    haptics.success();
    showToast("Karma reset to 100");
    return true;
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to reset user karma.",
    );
    return false;
  } finally {
    if (data === currentData) {
      currentData.karmaUserBusy = false;
      const scrollY = getScrollY();
      renderCurrentScreen("none");
      applyScrollTop(scrollY);
    }
  }
}

function syncToolsSummary(currentData: AppData): void {
  currentData.toolsSummary = computeToolsSummary(
    currentData.draft,
    currentData.toolsSummary,
    currentData.mcpServersLoaded ? currentData.mcpServers : null,
    currentData.reminders,
  );
}

function rerenderToolsPreservingScroll(): void {
  const active = currentRoute();
  if (
    active.name === "tools" ||
    active.name === "mcp-server" ||
    active.name === "home"
  ) {
    const scrollY = getScrollY();
    renderCurrentScreen("none");
    applyScrollTop(scrollY);
  }
}

async function handleLoadMcpServers(force = false): Promise<void> {
  if (!data) {
    return;
  }
  if (!force && data.mcpServersLoaded) {
    return;
  }
  if (mcpServersPromise && !force) {
    return mcpServersPromise;
  }

  const currentData = data;
  currentData.mcpServersLoading = true;
  currentData.mcpServersError = null;
  const routeOnStart = currentRoute();
  const needsMcpServerLoadingRender =
    routeOnStart.name === "mcp-server" &&
    routeOnStart.serverId !== "new" &&
    !currentData.mcpServers?.some((item) => item.id === routeOnStart.serverId);
  if (routeOnStart.name === "tools" || needsMcpServerLoadingRender) {
    rerenderToolsPreservingScroll();
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.listMcpServers();
      if (data !== currentData) {
        return;
      }
      currentData.mcpServers = res.servers;
      currentData.mcpServersLoaded = true;
      currentData.mcpServersError = null;
      syncToolsSummary(currentData);
    } catch (error) {
      if (data !== currentData) {
        return;
      }
      currentData.mcpServersError =
        error instanceof Error ? error.message : "Failed to load MCP servers.";
    } finally {
      if (mcpServersPromise === request) {
        mcpServersPromise = null;
      }
      if (data === currentData) {
        currentData.mcpServersLoading = false;
        const active = currentRoute();
        if (
          active.name === "tools" ||
          active.name === "home" ||
          (active.name === "mcp-server" &&
            active.serverId !== "new" &&
            !isTextEntryFocused())
        ) {
          rerenderToolsPreservingScroll();
        }
      }
    }
  })();

  mcpServersPromise = request;
  return request;
}

async function handleCreateMcpServer(
  input: AdminMcpServerCreateInput,
): Promise<McpServerMutationResult> {
  if (!data || data.mcpBusy) {
    return { ok: false, error: "Another operation is already in progress." };
  }
  const currentData = data;
  currentData.mcpBusy = true;
  const startScrollY = getScrollY();
  renderCurrentScreen("none");
  applyScrollTop(startScrollY);

  let shouldBackfillMcpServers = false;

  try {
    const res = await adminApi.createMcpServer(input);
    if (data !== currentData) {
      return { ok: false, error: "Session changed." };
    }
    if (currentData.mcpServersLoaded) {
      const existing = currentData.mcpServers ?? [];
      currentData.mcpServers = [...existing, res.server];
      syncToolsSummary(currentData);
    } else {
      currentData.mcpServers = [res.server];
      currentData.toolsSummary = {
        ...currentData.toolsSummary,
        mcpServerCount: currentData.toolsSummary.mcpServerCount + 1,
        activeMcpServerCount:
          currentData.toolsSummary.activeMcpServerCount +
          (res.server.enabled ? 1 : 0),
        activeMcpToolCount:
          currentData.toolsSummary.activeMcpToolCount +
          (res.server.enabled ? res.server.activeToolCount : 0),
        mcpErrorCount:
          currentData.toolsSummary.mcpErrorCount +
          (res.server.enabled && res.server.lastStatus === "error" ? 1 : 0),
      };
      shouldBackfillMcpServers = true;
    }

    const top = navStack.at(-1);
    if (top?.route.name === "mcp-server" && top.route.serverId === "new") {
      top.route = { name: "mcp-server", serverId: res.server.id };
      replaceHistoryForCurrentRoute();
    }
    haptics.success();
    showToast("MCP server added");
    return { ok: true, server: res.server };
  } catch (error) {
    haptics.error();
    if (error instanceof ApiError) {
      return {
        ok: false,
        error: error.message,
        fieldErrors: error.fieldErrors,
      };
    }
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : "Failed to add MCP server.",
    };
  } finally {
    if (data === currentData) {
      currentData.mcpBusy = false;
      renderCurrentScreen("none");
      if (shouldBackfillMcpServers) {
        void handleLoadMcpServers(true);
      }
    }
  }
}

async function handleUpdateMcpServer(
  id: string,
  patch: AdminMcpServerUpdateInput,
): Promise<McpServerMutationResult> {
  if (!data || data.mcpBusy) {
    return { ok: false, error: "Another operation is already in progress." };
  }
  const currentData = data;
  currentData.mcpBusy = true;
  const startScrollY = getScrollY();
  renderCurrentScreen("none");
  applyScrollTop(startScrollY);

  try {
    const res = await adminApi.updateMcpServer(id, patch);
    if (data !== currentData) {
      return { ok: false, error: "Session changed." };
    }
    const list = currentData.mcpServers ?? [];
    const idx = list.findIndex((item) => item.id === id);
    if (idx >= 0) {
      currentData.mcpServers = list.map((item) =>
        item.id === id ? res.server : item,
      );
    } else {
      currentData.mcpServers = [...list, res.server];
    }
    syncToolsSummary(currentData);
    const active = currentRoute();
    if (active.name === "mcp-server" && active.serverId === id) {
      resetMcpServerScreenState();
    }
    haptics.success();
    showToast("MCP server saved");
    return { ok: true, server: res.server };
  } catch (error) {
    haptics.error();
    if (error instanceof ApiError) {
      return {
        ok: false,
        error: error.message,
        fieldErrors: error.fieldErrors,
      };
    }
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : "Failed to save MCP server.",
    };
  } finally {
    if (data === currentData) {
      currentData.mcpBusy = false;
      const scrollY = getScrollY();
      renderCurrentScreen("none");
      applyScrollTop(scrollY);
    }
  }
}

async function handleDeleteMcpServer(id: string): Promise<boolean> {
  if (!data || data.mcpBusy) {
    return false;
  }
  const server = data.mcpServers?.find((item) => item.id === id);
  const confirmed = await showDestructiveConfirm({
    title: "Remove MCP Server?",
    message: server
      ? `Remove "${server.name}" and its cached tools?`
      : "Remove this MCP server and its cached tools?",
    confirmText: "Remove",
  });
  if (!confirmed || !data || data.mcpBusy) {
    return false;
  }

  const currentData = data;
  currentData.mcpBusy = true;
  renderCurrentScreen("none");

  try {
    await adminApi.deleteMcpServer(id);
    if (data !== currentData) {
      return false;
    }
    currentData.mcpServers = (currentData.mcpServers ?? []).filter(
      (item) => item.id !== id,
    );
    syncToolsSummary(currentData);
    resetMcpServerScreenState();
    haptics.success();
    showToast("MCP server removed");
    currentData.mcpBusy = false;
    const active = currentRoute();
    if (active.name === "mcp-server" && active.serverId === id) {
      if (navStack.length > 1) {
        goBack();
      } else {
        navigate({ name: "tools" });
      }
    } else {
      renderCurrentScreen("none");
    }
    return true;
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to remove MCP server.",
    );
    return false;
  } finally {
    if (data === currentData && currentData.mcpBusy) {
      currentData.mcpBusy = false;
      renderCurrentScreen("none");
    }
  }
}

async function handleTestMcpServer(id: string): Promise<AdminMcpServer | null> {
  if (!data || data.mcpTestingId !== null || data.mcpBusy) {
    return null;
  }
  const currentData = data;
  currentData.mcpTestingId = id;
  const startScrollY = getScrollY();
  renderCurrentScreen("none");
  applyScrollTop(startScrollY);

  try {
    const res = await adminApi.testMcpServer(id);
    if (data !== currentData) {
      return null;
    }
    const list = currentData.mcpServers ?? [];
    const idx = list.findIndex((item) => item.id === id);
    if (idx >= 0) {
      currentData.mcpServers = list.map((item) =>
        item.id === id ? res.server : item,
      );
    } else {
      currentData.mcpServers = [...list, res.server];
    }
    syncToolsSummary(currentData);
    if (res.server.lastStatus === "ok") {
      haptics.success();
      const count = res.server.discoveredTools.length;
      showToast(
        `Connected · ${count} ${count === 1 ? "tool" : "tools"} discovered`,
      );
    } else {
      haptics.error();
      showToast("Connection check failed");
    }
    return res.server;
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to test MCP server.",
    );
    return null;
  } finally {
    if (data === currentData) {
      currentData.mcpTestingId = null;
      const scrollY = getScrollY();
      renderCurrentScreen("none");
      applyScrollTop(scrollY);
    }
  }
}

async function handleLoadReminders(force = false): Promise<void> {
  if (!data) {
    return;
  }
  if (!force && data.reminders !== null) {
    return;
  }
  if (remindersPromise && !force) {
    return remindersPromise;
  }

  const currentData = data;
  currentData.remindersLoading = true;
  currentData.remindersError = null;
  if (currentRoute().name === "tools") {
    rerenderToolsPreservingScroll();
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.listReminders();
      if (data !== currentData) {
        return;
      }
      currentData.reminders = res.reminders;
      currentData.remindersError = null;
      syncToolsSummary(currentData);
      if (force) {
        showToast("Reminders refreshed");
      }
    } catch (error) {
      if (data !== currentData) {
        return;
      }
      currentData.remindersError =
        error instanceof Error ? error.message : "Failed to load reminders.";
    } finally {
      if (remindersPromise === request) {
        remindersPromise = null;
      }
      if (data === currentData) {
        currentData.remindersLoading = false;
        rerenderToolsPreservingScroll();
      }
    }
  })();

  remindersPromise = request;
  return request;
}

async function handleCancelReminder(id: number): Promise<boolean> {
  if (!data || data.reminderBusyId !== null) {
    return false;
  }
  const currentData = data;
  currentData.reminderBusyId = id;
  rerenderToolsPreservingScroll();

  try {
    await adminApi.cancelReminder(id);
    if (data !== currentData) {
      return false;
    }
    currentData.reminders = (currentData.reminders ?? []).filter(
      (item) => item.id !== id,
    );
    syncToolsSummary(currentData);
    haptics.success();
    showToast("Reminder cancelled");
    return true;
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to cancel reminder.",
    );
    return false;
  } finally {
    if (data === currentData) {
      currentData.reminderBusyId = null;
      rerenderToolsPreservingScroll();
    }
  }
}

function resetProactiveFilterState(): void {
  if (!data) {
    return;
  }
  const wasNonDefault =
    data.proactiveFilter !== "all" || proactiveInFlightFilter === "triggered";
  data.proactiveFilter = "all";
  if (wasNonDefault) {
    proactiveRequestId += 1;
    proactiveTriggersPromise = null;
    proactiveInFlightFilter = null;
    data.proactiveLoading = false;
  }
}

function rerenderProactivePreservingScroll(): void {
  const active = currentRoute();
  if (active.name === "proactive" || active.name === "home") {
    const scrollY = getScrollY();
    renderCurrentScreen("none");
    applyScrollTop(scrollY);
  }
}

async function handleLoadProactiveTriggers(
  force = false,
  options?: { filter?: ProactiveTriggerFilter | undefined },
): Promise<void> {
  if (!data) {
    return;
  }
  const currentData = data;
  const nextFilter = options?.filter ?? currentData.proactiveFilter;
  const filterChanged =
    nextFilter !== proactiveLoadedFilter ||
    nextFilter !== currentData.proactiveFilter;

  if (
    proactiveTriggersPromise &&
    !force &&
    proactiveInFlightFilter === nextFilter
  ) {
    return proactiveTriggersPromise;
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
  if (currentRoute().name === "proactive") {
    rerenderProactivePreservingScroll();
  }

  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const res = await adminApi.getProactiveTriggers({
        limit: 50,
        triggeredOnly: nextFilter === "triggered",
      });
      if (data !== currentData || requestId !== proactiveRequestId) {
        return;
      }
      currentData.proactiveSummary = res.summary;
      currentData.proactiveHealth = res.health;
      currentData.proactiveTriggers = res.triggers;
      currentData.proactiveLoaded = true;
      currentData.proactiveError = null;
      proactiveLoadedFilter = nextFilter;
      if (force) {
        showToast("Trigger log refreshed");
      }
    } catch (error) {
      if (data !== currentData || requestId !== proactiveRequestId) {
        return;
      }
      const message =
        error instanceof Error
          ? error.message
          : "Failed to load proactive trigger log.";
      currentData.proactiveError = message;
      if ((force || filterChanged) && wasLoaded) {
        haptics.error();
        showToast(message);
      }
    } finally {
      if (proactiveTriggersPromise === request) {
        proactiveTriggersPromise = null;
        proactiveInFlightFilter = null;
      }
      if (data === currentData && requestId === proactiveRequestId) {
        currentData.proactiveLoading = false;
        rerenderProactivePreservingScroll();
      }
    }
  })();

  proactiveTriggersPromise = request;
  return request;
}

async function handleClearProactiveTriggers(): Promise<boolean> {
  if (!data || data.proactiveBusy) {
    return false;
  }
  const confirmed = await showDestructiveConfirm({
    title: "Clear Trigger Log?",
    message:
      "Delete all logged proactive trigger evaluations? This cannot be undone.",
    confirmText: "Clear",
  });
  if (!confirmed || !data || data.proactiveBusy) {
    return false;
  }

  const currentData = data;
  const clearRequestId = ++proactiveRequestId;
  proactiveTriggersPromise = null;
  proactiveInFlightFilter = null;
  currentData.proactiveLoading = false;
  currentData.proactiveBusy = true;
  rerenderProactivePreservingScroll();

  try {
    const res = await adminApi.clearProactiveTriggers();
    if (data !== currentData) {
      return false;
    }
    if (clearRequestId === proactiveRequestId) {
      currentData.proactiveTriggers = [];
      currentData.proactiveSummary = res.summary;
      currentData.proactiveLoaded = true;
      currentData.proactiveError = null;
      proactiveLoadedFilter = currentData.proactiveFilter;
    }
    haptics.success();
    showToast(
      res.cleared === 1
        ? "Cleared 1 trigger log entry"
        : `Cleared ${res.cleared} trigger log entries`,
    );
    return true;
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to clear trigger log.",
    );
    return false;
  } finally {
    if (data === currentData) {
      currentData.proactiveBusy = false;
      rerenderProactivePreservingScroll();
    }
  }
}

function prefetchEndpointsForRoute(route: Route): void {
  if (!data) {
    return;
  }
  if (route.name === "model") {
    void handleLoadModelCatalog();
    if (data.draft.model.trim()) {
      void handleLoadModelEndpoints(data.draft.model);
    }
    if (data.draft.compactionModel?.trim()) {
      void handleLoadModelEndpoints(data.draft.compactionModel);
    }
  } else if (route.name === "provider") {
    const targetModel =
      route.target === "compaction"
        ? (data.draft.compactionModel ?? data.draft.model)
        : data.draft.model;
    void handleLoadModelEndpoints(targetModel);
  } else if (route.name === "media") {
    void handleLoadModelCatalog();
    void handleLoadTranscriptionModels();
  } else if (route.name === "karma") {
    void handleLoadKarmaUsers();
    void handleLoadDecisionModels();
  } else if (route.name === "karma-user") {
    void handleLoadKarmaUserDetail(route.userId, true);
  } else if (route.name === "tools") {
    void handleLoadMcpServers();
    if (data.draft.toolRemindersEnabled) {
      void handleLoadReminders();
    }
  } else if (route.name === "mcp-server") {
    if (route.serverId !== "new") {
      void handleLoadMcpServers();
    }
  } else if (route.name === "proactive") {
    void handleLoadProactiveTriggers();
  }
}

function navigate(route: Route): void {
  autosave.flush();
  const top = navStack.at(-1);
  if (top && routesEqual(top.route, route)) {
    return;
  }
  if (top) {
    top.scrollY = getScrollY();
  }
  pendingHistoryBacks = 0;
  syncScreenResets(top?.route, route);
  const historyBacked = pushHistoryForRoute(route);
  navStack.push({ route, scrollY: 0, historyBacked });
  if (route.name === "thread-detail") {
    void handleLoadThreadDetail(route.threadKey, {
      skipInitialRender: true,
    });
  }
  prefetchEndpointsForRoute(route);
  blurActiveElement();
  renderCurrentScreen("push");
  syncChrome();
  scrollAfterTransition(0);
}

function goBack(): void {
  autosave.flush();
  if (navStack.length <= 1 || pendingHistoryBacks > 0) {
    return;
  }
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
  const target = navStack.at(-1);
  if (target) {
    syncScreenResets(popped?.route, target.route);
    prefetchEndpointsForRoute(target.route);
  } else if (popped?.route.name === "access") {
    resetAccessScreenState();
  } else if (popped?.route.name === "provider") {
    resetProviderScreenState();
  }
  replaceHistoryForCurrentRoute();
  blurActiveElement();
  renderCurrentScreen("pop");
  syncChrome();
  scrollAfterTransition(target?.scrollY ?? 0);
}

function handlePopState(event: PopStateEvent): void {
  autosave.flush();
  pendingHistoryBacks = Math.max(0, pendingHistoryBacks - 1);
  if (!data) {
    return;
  }
  currentHistoryIndex = isAdminHistoryState(event.state)
    ? event.state.historyIndex
    : 0;

  const nextRoute = parseRouteFromSearch(
    window.location.search,
    data.threads[0]?.threadKey,
  );
  if (routesEqual(currentRoute(), nextRoute)) {
    replaceHistoryForCurrentRoute();
    return;
  }

  let existingIndex = -1;
  for (let i = navStack.length - 2; i >= 0; i -= 1) {
    const entry = navStack[i];
    if (entry && routesEqual(entry.route, nextRoute)) {
      existingIndex = i;
      break;
    }
  }

  const previousTop = navStack.at(-1);
  if (existingIndex >= 0) {
    navStack.splice(existingIndex + 1);
    const target = navStack[existingIndex];
    if (target) {
      syncScreenResets(previousTop?.route, target.route);
      prefetchEndpointsForRoute(target.route);
    }
    blurActiveElement();
    renderCurrentScreen("pop");
    syncChrome();
    scrollAfterTransition(target?.scrollY ?? 0);
    return;
  }

  if (previousTop) {
    previousTop.scrollY = getScrollY();
  }
  syncScreenResets(previousTop?.route, nextRoute);

  const homeScrollY =
    navStack[0]?.route.name === "home" ? navStack[0].scrollY : 0;
  if (
    (nextRoute.name === "thread-detail" &&
      previousTop?.route.name === "threads") ||
    (nextRoute.name === "provider" && previousTop?.route.name === "model") ||
    (nextRoute.name === "karma-user" && previousTop?.route.name === "karma") ||
    (nextRoute.name === "mcp-server" && previousTop?.route.name === "tools")
  ) {
    navStack.push({
      route: nextRoute,
      scrollY: 0,
      historyBacked: currentHistoryIndex > 0,
    });
  } else {
    const rebuiltRoutes = buildNavStackForRoute(nextRoute);
    const rebuilt = rebuiltRoutes.map((route, index) => ({
      route,
      scrollY: index === 0 && route.name === "home" ? homeScrollY : 0,
      historyBacked:
        index === rebuiltRoutes.length - 1 ? currentHistoryIndex > 0 : false,
    }));
    navStack.splice(0, navStack.length, ...rebuilt);
  }

  if (
    nextRoute.name === "thread-detail" &&
    !data.threadDetails.has(nextRoute.threadKey)
  ) {
    void handleLoadThreadDetail(nextRoute.threadKey, {
      skipInitialRender: true,
    });
  }
  prefetchEndpointsForRoute(nextRoute);
  blurActiveElement();
  renderCurrentScreen("push");
  syncChrome();
  scrollAfterTransition(0);
}

function createScreenContext(): ScreenContext {
  if (!data) {
    throw new Error("App data is not initialized.");
  }
  const currentData = data;
  return {
    data: currentData,
    errors: getMergedErrors(),
    navigate,
    updateDraft<K extends keyof RuntimeSettings>(
      key: K,
      value: RuntimeSettings[K],
      options?: { rerender?: boolean; save?: DraftSaveMode },
    ) {
      if (isResetting) {
        return;
      }
      currentData.draft[key] = value;
      const mode =
        options?.save ?? (options?.rerender ? "immediate" : "debounced");
      autosave.notifyDraftChange(key, mode);
      if (options?.rerender) {
        renderCurrentScreen("none");
      } else {
        syncInlineErrors();
      }
      syncChrome();
    },
    updateDraftBatch(
      patch: Partial<RuntimeSettings>,
      options?: { rerender?: boolean; save?: DraftSaveMode },
    ) {
      if (isResetting) {
        return;
      }
      const keys = Object.keys(patch) as RuntimeSettingKey[];
      if (keys.length === 0) {
        return;
      }
      for (const key of keys) {
        (currentData.draft as Record<RuntimeSettingKey, unknown>)[key] =
          patch[key];
      }
      const mode =
        options?.save ?? (options?.rerender ? "immediate" : "debounced");
      autosave.notifyDraftChanges(keys, mode);
      if (options?.rerender) {
        renderCurrentScreen("none");
      } else {
        syncInlineErrors();
      }
      syncChrome();
    },
    flushSave: () => {
      autosave.flush();
    },
    rerender: () => {
      const active = document.activeElement;
      let focusedFieldKey: string | null = null;
      let selectionStart: number | null = null;
      let selectionEnd: number | null = null;

      if (active instanceof HTMLInputElement && active.dataset.fieldKey) {
        focusedFieldKey = active.dataset.fieldKey;
        selectionStart = active.selectionStart;
        selectionEnd = active.selectionEnd;
      }

      const scrollY = getScrollY();
      renderCurrentScreen("none");
      applyScrollTop(scrollY);

      if (focusedFieldKey) {
        const nextInput = appEl.querySelector<HTMLInputElement>(
          `input[data-field-key="${focusedFieldKey}"]`,
        );
        if (nextInput) {
          nextInput.focus({ preventScroll: true });
          if (selectionStart !== null && selectionEnd !== null) {
            const len = nextInput.value.length;
            try {
              nextInput.setSelectionRange(
                Math.min(selectionStart, len),
                Math.min(selectionEnd, len),
              );
            } catch {
              // Input types that disallow selection ranges can ignore this
            }
          }
        }
      }
      syncChrome();
    },
    showToast,
    resetAllSettings: handleResetAllSettings,
    reapplyGroupSettings: handleReapplyGroupSettings,
    refreshThreads: handleRefreshThreads,
    compactThread: handleCompactThread,
    clearThread: handleClearThread,
    loadModelCatalog: handleLoadModelCatalog,
    loadTranscriptionModels: handleLoadTranscriptionModels,
    loadModelEndpoints: handleLoadModelEndpoints,
    loadKarmaUsers: handleLoadKarmaUsers,
    loadDecisionModels: handleLoadDecisionModels,
    loadKarmaUserDetail: handleLoadKarmaUserDetail,
    adjustKarmaUser: handleAdjustKarmaUser,
    resetKarmaUser: handleResetKarmaUser,
    loadMcpServers: handleLoadMcpServers,
    createMcpServer: handleCreateMcpServer,
    updateMcpServer: handleUpdateMcpServer,
    deleteMcpServer: handleDeleteMcpServer,
    testMcpServer: handleTestMcpServer,
    loadReminders: handleLoadReminders,
    cancelReminder: handleCancelReminder,
    loadProactiveTriggers: handleLoadProactiveTriggers,
    clearProactiveTriggers: handleClearProactiveTriggers,
  };
}

function renderCurrentScreen(
  transition: "push" | "pop" | "fade" | "none",
): void {
  if (!data) {
    return;
  }

  const ctx = createScreenContext();
  const route = currentRoute();
  if (route.name !== "model") {
    cleanupModelScreen();
  }
  if (route.name !== "media") {
    cleanupMediaScreen();
  }
  if (route.name !== "karma") {
    cleanupKarmaScreen();
  }
  let content: HTMLElement;

  switch (route.name) {
    case "home":
      content = renderHomeScreen(ctx);
      break;
    case "model":
      content = renderModelScreen(ctx);
      break;
    case "provider":
      content = renderProviderScreen(ctx, route.target);
      break;
    case "prompt":
      content = renderPromptScreen(ctx);
      break;
    case "access":
      content = renderAccessScreen(ctx);
      break;
    case "context":
      content = renderContextScreen(ctx);
      break;
    case "media":
      content = renderMediaScreen(ctx);
      break;
    case "threads":
      content = renderThreadsScreen(ctx);
      break;
    case "thread-detail":
      content = renderThreadDetailScreen(ctx, route.threadKey);
      break;
    case "karma":
      content = renderKarmaScreen(ctx);
      break;
    case "karma-user":
      content = renderKarmaUserScreen(ctx, route.userId);
      break;
    case "tools":
      content = renderToolsScreen(ctx);
      break;
    case "mcp-server":
      content = renderMcpServerScreen(ctx, route.serverId);
      break;
    case "proactive":
      content = renderProactiveScreen(ctx);
      break;
    case "diagnostics":
      content = renderDiagnosticsScreen(ctx);
      break;
  }

  const animClass = transition === "none" ? "" : ` screen--enter-${transition}`;
  const screen = el("div", `screen${animClass}`);
  screen.appendChild(content);
  appEl.replaceChildren(screen);
}

function applyInitialRouteFromQuery(): Route {
  const initialRoute = parseRouteFromSearch(
    window.location.search,
    data?.threads[0]?.threadKey,
  );
  const initialStack = buildNavStackForRoute(initialRoute).map((route) => ({
    route,
    scrollY: 0,
    historyBacked: false,
  }));
  navStack.splice(0, navStack.length, ...initialStack);
  replaceHistoryForCurrentRoute();
  return initialRoute;
}

async function boot(): Promise<void> {
  await autosave.cancelAndWaitForIdle();
  pendingHistoryBacks = 0;
  navStack.splice(0, navStack.length, {
    route: { name: "home" },
    scrollY: 0,
    historyBacked: false,
  });
  renderSkeleton();
  try {
    const res = await adminApi.getState();
    data = {
      status: res.status,
      saved: cloneRuntimeSettings(res.settings),
      draft: cloneRuntimeSettings(res.settings),
      defaults: cloneRuntimeSettings(res.defaults),
      overriddenKeys: res.overriddenKeys,
      coreInstructions: res.coreInstructions,
      threads: res.threads,
      knownUsers: res.knownUsers,
      threadDetails: new Map(),
      modelCatalog: [],
      modelCatalogStatus: "idle",
      transcriptionModels: [],
      transcriptionModelsStatus: "idle",
      modelEndpointsByModel: new Map(),
      karmaSummary: res.karmaSummary,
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
      toolsSummary: res.toolsSummary ?? createDefaultToolsSummary(res.settings),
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
      proactiveSummary: res.proactiveSummary ?? createDefaultProactiveSummary(),
      proactiveHealth: null,
      proactiveTriggers: [],
      proactiveFilter: "all",
      proactiveLoaded: false,
      proactiveLoading: false,
      proactiveError: null,
      proactiveBusy: false,
    };
    serverErrors = {};
    validModelIds = null;
    validDecisionModelIds = null;
    modelCatalogPromise = null;
    transcriptionModelsPromise = null;
    karmaUsersPromise = null;
    decisionModelsPromise = null;
    mcpServersPromise = null;
    remindersPromise = null;
    proactiveTriggersPromise = null;
    proactiveRequestId += 1;
    proactiveInFlightFilter = null;
    proactiveLoadedFilter = null;
    modelEndpointsPromises.clear();
    const initialRoute = applyInitialRouteFromQuery();
    if (initialRoute.name === "access") {
      resetAccessScreenState();
    }
    if (initialRoute.name === "provider") {
      resetProviderScreenState();
    }
    if (initialRoute.name === "karma" || initialRoute.name === "karma-user") {
      resetKarmaScreenState();
    }
    if (initialRoute.name === "tools") {
      resetToolsScreenState();
    }
    if (initialRoute.name === "mcp-server") {
      resetMcpServerScreenState();
    }
    if (initialRoute.name === "thread-detail") {
      void handleLoadThreadDetail(initialRoute.threadKey, {
        skipInitialRender: true,
      });
    }
    prefetchEndpointsForRoute(initialRoute);
    renderCurrentScreen("fade");
    syncChrome();
    scrollAfterTransition(0);
  } catch (error) {
    data = null;
    if (error instanceof ApiError) {
      if (error.status === 403) {
        renderStateView({
          icon: "lock",
          tone: "danger",
          title: "Access Restricted",
          description:
            "Only the configured bot owner can manage Vesper Agent settings.",
        });
        return;
      }
      if (error.status === 401 && error.code === "missing_init_data") {
        renderStateView({
          icon: "lock",
          tone: "accent",
          title: "Open in Telegram",
          description:
            "Launch this admin panel from the Vesper Agent bot inside Telegram.",
        });
        return;
      }
      if (error.status === 401 && error.code === "expired") {
        renderStateView({
          icon: "alert",
          tone: "accent",
          title: "Session Expired",
          description:
            "Close this window and reopen the admin panel from the bot.",
        });
        return;
      }
    }

    renderStateView({
      icon: "alert",
      tone: "danger",
      title: "Could Not Load Settings",
      description:
        error instanceof Error
          ? error.message
          : "Check your connection and try again.",
      retryLabel: "Try Again",
      onRetry: () => {
        void boot();
      },
    });
  }
}

// Keep focused input smoothly scrolled into view when soft keyboard appears
document.addEventListener("focusin", (event) => {
  const target = event.target;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    if (focusScrollTimer !== undefined) {
      clearTimeout(focusScrollTimer);
    }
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
  if (document.visibilityState === "hidden") {
    autosave.flush();
  }
});

window.addEventListener("pagehide", () => {
  autosave.flush();
});

initTelegramWebApp();
bindBackButton(goBack);
void boot();
