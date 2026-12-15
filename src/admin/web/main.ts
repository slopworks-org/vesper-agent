import type { RuntimeSettings } from "../settings-store.ts";
import { adminApi, ApiError } from "./api.ts";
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
import type { ScreenContext } from "./screens/context-types.ts";
import {
  renderDiagnosticsScreen,
  setReapplyingGroupSettings,
} from "./screens/diagnostics.ts";
import { renderHomeScreen } from "./screens/home.ts";
import { renderMediaScreen } from "./screens/media.ts";
import { cleanupModelScreen, renderModelScreen } from "./screens/model.ts";
import { renderPromptScreen } from "./screens/prompt.ts";
import {
  renderThreadDetailScreen,
  renderThreadsScreen,
  setThreadBusyAction,
  setThreadDetailLoading,
} from "./screens/threads.ts";
import {
  type AppData,
  cloneRuntimeSettings,
  computeSettingsDiff,
  isSettingsDirty,
  type Route,
  validateDraftSettings,
} from "./state.ts";
import {
  bindBackButton,
  bindMainButton,
  haptics,
  hasNativeMainButton,
  initTelegramWebApp,
  setClosingConfirmation,
  showDestructiveConfirm,
  showNativeAlert,
  showNativeConfirm,
  syncBackButton,
  syncMainButton,
} from "./tg.ts";

const appEl = document.getElementById("app") as HTMLElement;
const toastEl = document.getElementById("toast") as HTMLElement;

let data: AppData | null = null;
let serverErrors: Record<string, string> = {};
let validModelIds: ReadonlySet<string> | null = null;
let modelCatalogPromise: Promise<void> | null = null;
let isSaving = false;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let fallbackSaveBtn: HTMLButtonElement | null = null;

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

function syncAccessScreenReset(
  fromRoute: Route | undefined,
  toRoute: Route,
): void {
  if (fromRoute?.name === "access" || toRoute.name === "access") {
    resetAccessScreenState();
  }
}

function showToast(message: string): void {
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
  }
  toastEl.textContent = message;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = undefined;
  }, 1_900);
}

function getDraftValidationErrors(): Record<string, string> {
  if (!data) {
    return {};
  }
  return validateDraftSettings(data.draft, {
    validModelIds,
    saved: data.saved,
  });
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

function syncChrome(): void {
  syncBackButton(navStack.length > 1);

  if (!data) {
    syncMainButton({
      visible: false,
      text: "Save Changes",
      active: false,
      loading: false,
    });
    setClosingConfirmation(false);
    removeFallbackSaveButton();
    return;
  }

  const dirty = isSettingsDirty(data.saved, data.draft);
  const errors = getMergedErrors();
  const hasErrors = Object.keys(errors).length > 0;

  setClosingConfirmation(dirty);
  syncMainButton({
    visible: dirty,
    text: hasErrors ? "Fix Invalid Fields" : "Save Changes",
    active: !hasErrors,
    loading: isSaving,
  });

  if (!hasNativeMainButton()) {
    renderFallbackSaveButton(dirty, !hasErrors, isSaving);
  } else {
    removeFallbackSaveButton();
  }
}

function removeFallbackSaveButton(): void {
  if (fallbackSaveBtn) {
    fallbackSaveBtn.remove();
    fallbackSaveBtn = null;
  }
}

function renderFallbackSaveButton(
  visible: boolean,
  active: boolean,
  loading: boolean,
): void {
  if (!visible) {
    removeFallbackSaveButton();
    return;
  }
  if (!fallbackSaveBtn) {
    fallbackSaveBtn = el("button", "tg-fallback-save");
    fallbackSaveBtn.type = "button";
    fallbackSaveBtn.addEventListener("click", () => {
      void handleSave();
    });
    document.body.appendChild(fallbackSaveBtn);
  }
  fallbackSaveBtn.textContent = loading
    ? "Saving…"
    : active
      ? "Save Changes"
      : "Fix Invalid Fields";
  fallbackSaveBtn.disabled = !active || loading;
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

async function handleSave(): Promise<void> {
  if (!data || isSaving) {
    return;
  }

  const errors = getDraftValidationErrors();
  if (Object.keys(errors).length > 0) {
    haptics.error();
    renderCurrentScreen("none");
    syncChrome();
    return;
  }

  const patch = computeSettingsDiff(data.saved, data.draft);
  if (Object.keys(patch).length === 0) {
    syncChrome();
    return;
  }

  isSaving = true;
  syncChrome();

  try {
    const updated = await adminApi.updateSettings(patch);
    data.saved = cloneRuntimeSettings(updated.settings);
    data.draft = cloneRuntimeSettings(updated.settings);
    data.defaults = cloneRuntimeSettings(updated.defaults);
    data.overriddenKeys = updated.overriddenKeys;
    serverErrors = {};
    isSaving = false;
    haptics.success();
    renderCurrentScreen("none");
    syncChrome();
    showToast("Saved");
  } catch (error) {
    isSaving = false;
    haptics.error();
    if (error instanceof ApiError && error.fieldErrors) {
      serverErrors = error.fieldErrors;
      renderCurrentScreen("none");
      syncChrome();
      await showNativeAlert(error.message);
      return;
    }
    syncChrome();
    const message =
      error instanceof Error
        ? error.message
        : "Could not save changes. Please try again.";
    await showNativeAlert(message);
  }
}

async function handleResetAllSettings(): Promise<void> {
  if (!data) {
    return;
  }
  const confirmed = await showDestructiveConfirm({
    title: "Reset Settings?",
    message:
      "All runtime overrides will revert to defaults from environment configuration.",
    confirmText: "Reset",
  });
  if (!confirmed) {
    return;
  }

  try {
    const updated = await adminApi.resetSettings();
    data.saved = cloneRuntimeSettings(updated.settings);
    data.draft = cloneRuntimeSettings(updated.settings);
    data.defaults = cloneRuntimeSettings(updated.defaults);
    data.overriddenKeys = updated.overriddenKeys;
    serverErrors = {};
    resetAccessScreenState();
    haptics.success();
    renderCurrentScreen("none");
    syncChrome();
    showToast("Settings reset to defaults");
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to reset settings.",
    );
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
  const active = document.activeElement;
  let focusedField: string | null = null;
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;

  if (active instanceof HTMLInputElement && active.dataset.modelField) {
    focusedField = active.dataset.modelField;
    selectionStart = active.selectionStart;
    selectionEnd = active.selectionEnd;
  }

  renderCurrentScreen("none");

  if (focusedField) {
    const nextInput = appEl.querySelector<HTMLInputElement>(
      `input[data-model-field="${focusedField}"]`,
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
  const modelScreenMounted =
    currentRoute().name === "model" &&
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
        syncChrome();
        if (currentRoute().name === "model") {
          rerenderModelPreservingFocus();
        }
      }
    }
  })();

  modelCatalogPromise = request;
  return request;
}

function navigate(route: Route): void {
  const top = navStack.at(-1);
  if (top && routesEqual(top.route, route)) {
    return;
  }
  if (top) {
    top.scrollY = getScrollY();
  }
  pendingHistoryBacks = 0;
  syncAccessScreenReset(top?.route, route);
  const historyBacked = pushHistoryForRoute(route);
  navStack.push({ route, scrollY: 0, historyBacked });
  if (route.name === "thread-detail") {
    void handleLoadThreadDetail(route.threadKey, {
      skipInitialRender: true,
    });
  }
  if (route.name === "model") {
    void handleLoadModelCatalog();
  }
  blurActiveElement();
  renderCurrentScreen("push");
  syncChrome();
  scrollAfterTransition(0);
}

function goBack(): void {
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
    syncAccessScreenReset(popped?.route, target.route);
    if (target.route.name === "model") {
      void handleLoadModelCatalog();
    }
  } else if (popped?.route.name === "access") {
    resetAccessScreenState();
  }
  replaceHistoryForCurrentRoute();
  blurActiveElement();
  renderCurrentScreen("pop");
  syncChrome();
  scrollAfterTransition(target?.scrollY ?? 0);
}

function handlePopState(event: PopStateEvent): void {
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
      syncAccessScreenReset(previousTop?.route, target.route);
      if (target.route.name === "model") {
        void handleLoadModelCatalog();
      }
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
  syncAccessScreenReset(previousTop?.route, nextRoute);

  const homeScrollY =
    navStack[0]?.route.name === "home" ? navStack[0].scrollY : 0;
  if (
    nextRoute.name === "thread-detail" &&
    previousTop?.route.name === "threads"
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
  if (nextRoute.name === "model") {
    void handleLoadModelCatalog();
  }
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
      options?: { rerender?: boolean },
    ) {
      currentData.draft[key] = value;
      if (serverErrors[key]) {
        delete serverErrors[key];
      }
      if (options?.rerender) {
        renderCurrentScreen("none");
      }
      syncChrome();
    },
    rerender: () => {
      renderCurrentScreen("none");
      syncChrome();
    },
    showToast,
    resetAllSettings: handleResetAllSettings,
    reapplyGroupSettings: handleReapplyGroupSettings,
    refreshThreads: handleRefreshThreads,
    compactThread: handleCompactThread,
    clearThread: handleClearThread,
    loadModelCatalog: handleLoadModelCatalog,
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
  let content: HTMLElement;

  switch (route.name) {
    case "home":
      content = renderHomeScreen(ctx);
      break;
    case "model":
      content = renderModelScreen(ctx);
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
    };
    serverErrors = {};
    validModelIds = null;
    modelCatalogPromise = null;
    const initialRoute = applyInitialRouteFromQuery();
    if (initialRoute.name === "access") {
      resetAccessScreenState();
    }
    if (initialRoute.name === "thread-detail") {
      void handleLoadThreadDetail(initialRoute.threadKey, {
        skipInitialRender: true,
      });
    }
    if (initialRoute.name === "model") {
      void handleLoadModelCatalog();
    }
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
initTelegramWebApp();
bindMainButton(() => {
  void handleSave();
});
bindBackButton(goBack);
void boot();
