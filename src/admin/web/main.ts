import type { RuntimeSettings } from "../settings-store.ts";
import { adminApi, ApiError } from "./api.ts";
import { createIconSvg, createSection, el } from "./components.ts";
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
import { renderModelScreen } from "./screens/model.ts";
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
let isSaving = false;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let fallbackSaveBtn: HTMLButtonElement | null = null;

interface NavEntry {
  route: Route;
  scrollY: number;
}

const navStack: NavEntry[] = [{ route: { name: "home" }, scrollY: 0 }];

function currentRoute(): Route {
  return navStack.at(-1)?.route ?? { name: "home" };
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

function getMergedErrors(): Record<string, string> {
  if (!data) {
    return {};
  }
  return {
    ...serverErrors,
    ...validateDraftSettings(data.draft),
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

  const errors = validateDraftSettings(data.draft);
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

async function handleLoadThreadDetail(threadKey: string): Promise<void> {
  if (!data) {
    return;
  }
  setThreadDetailLoading(threadKey);
  renderCurrentScreen("none");

  try {
    const res = await adminApi.getThreadDetail(threadKey);
    data.threadDetails.set(threadKey, res.thread);
  } catch (error) {
    haptics.error();
    await showNativeAlert(
      error instanceof Error ? error.message : "Failed to load thread details.",
    );
  } finally {
    setThreadDetailLoading(null);
    renderCurrentScreen("none");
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

function navigate(route: Route): void {
  const top = navStack.at(-1);
  if (top) {
    top.scrollY = window.scrollY;
  }
  if (route.name === "access" || top?.route.name === "access") {
    resetAccessScreenState();
  }
  navStack.push({ route, scrollY: 0 });
  renderCurrentScreen("push");
  window.scrollTo({ top: 0, behavior: "instant" });
  syncChrome();
}

function goBack(): void {
  if (navStack.length <= 1) {
    return;
  }
  haptics.impactLight();
  const popped = navStack.pop();
  if (popped?.route.name === "access") {
    resetAccessScreenState();
  }
  const target = navStack.at(-1);
  renderCurrentScreen("pop");
  if (target) {
    window.scrollTo({ top: target.scrollY, behavior: "instant" });
  }
  syncChrome();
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
    loadThreadDetail: handleLoadThreadDetail,
    compactThread: handleCompactThread,
    clearThread: handleClearThread,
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

function applyInitialRouteFromQuery(): void {
  const params = new URLSearchParams(window.location.search);
  const screen = params.get("screen");
  if (!screen || screen === "home") {
    return;
  }

  switch (screen) {
    case "model":
    case "prompt":
    case "access":
    case "context":
    case "media":
    case "threads":
    case "diagnostics":
      navStack.push({ route: { name: screen }, scrollY: 0 });
      return;
    case "thread-detail": {
      const threadKey = params.get("thread") ?? data?.threads[0]?.threadKey;
      if (threadKey) {
        navStack.push({ route: { name: "threads" }, scrollY: 0 });
        navStack.push({
          route: { name: "thread-detail", threadKey },
          scrollY: 0,
        });
        void handleLoadThreadDetail(threadKey);
      }
      return;
    }
  }
}

async function boot(): Promise<void> {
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
    };
    serverErrors = {};
    applyInitialRouteFromQuery();
    renderCurrentScreen("fade");
    syncChrome();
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
    setTimeout(() => {
      target.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, 140);
  }
});

initTelegramWebApp();
bindMainButton(() => {
  void handleSave();
});
bindBackButton(goBack);
void boot();
