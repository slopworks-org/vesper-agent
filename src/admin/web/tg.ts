interface TelegramThemeParams {
  bg_color?: string;
  secondary_bg_color?: string;
  section_bg_color?: string;
  text_color?: string;
  hint_color?: string;
  link_color?: string;
  button_color?: string;
  button_text_color?: string;
  destructive_text_color?: string;
}

interface TelegramMainButton {
  text: string;
  isVisible: boolean;
  isActive: boolean;
  show(): void;
  hide(): void;
  enable(): void;
  disable(): void;
  showProgress(leaveActive?: boolean): void;
  hideProgress(): void;
  setParams(params: {
    text?: string;
    color?: string;
    text_color?: string;
    is_active?: boolean;
    is_visible?: boolean;
  }): void;
  onClick(callback: () => void): void;
  offClick(callback: () => void): void;
}

interface TelegramBackButton {
  isVisible: boolean;
  show(): void;
  hide(): void;
  onClick(callback: () => void): void;
  offClick(callback: () => void): void;
}

interface TelegramHapticFeedback {
  impactOccurred(style: "light" | "medium" | "heavy" | "rigid" | "soft"): void;
  notificationOccurred(type: "error" | "success" | "warning"): void;
  selectionChanged(): void;
}

interface TelegramPopupButton {
  id?: string;
  type?: "default" | "ok" | "close" | "cancel" | "destructive";
  text?: string;
}

interface TelegramWebApp {
  initData: string;
  version: string;
  platform: string;
  colorScheme: "light" | "dark";
  themeParams: TelegramThemeParams;
  MainButton: TelegramMainButton;
  BackButton: TelegramBackButton;
  HapticFeedback: TelegramHapticFeedback;
  ready(): void;
  expand(): void;
  isVersionAtLeast(version: string): boolean;
  setHeaderColor(color: string): void;
  setBackgroundColor(color: string): void;
  setBottomBarColor?(color: string): void;
  enableClosingConfirmation(): void;
  disableClosingConfirmation(): void;
  disableVerticalSwipes?(): void;
  onEvent(eventType: string, callback: () => void): void;
  offEvent(eventType: string, callback: () => void): void;
  showPopup(
    params: {
      title?: string;
      message: string;
      buttons?: TelegramPopupButton[];
    },
    callback?: (buttonId: string) => void,
  ): void;
  showConfirm(message: string, callback?: (confirmed: boolean) => void): void;
  showAlert(message: string, callback?: () => void): void;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebApp;
    };
  }
}

type UiPlatform = "apple" | "material";

function getWebApp(): TelegramWebApp | undefined {
  return window.Telegram?.WebApp;
}

function isRealTelegramClient(
  tg: TelegramWebApp | undefined,
): tg is TelegramWebApp {
  return Boolean(tg && tg.initData && tg.initData.length > 0);
}

export function getTelegramInitData(): string {
  return getWebApp()?.initData ?? "";
}

export function hasNativeMainButton(): boolean {
  return isRealTelegramClient(getWebApp());
}

function detectUiPlatform(): UiPlatform {
  const platform = getWebApp()?.platform?.toLowerCase() ?? "";
  if (platform === "ios" || platform === "macos") {
    return "apple";
  }
  if (platform && platform !== "unknown") {
    return "material";
  }
  return /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent)
    ? "apple"
    : "material";
}

function syncThemeToDocument(): void {
  const tg = getWebApp();
  const root = document.documentElement;
  root.dataset.platform = detectUiPlatform();

  const colorScheme =
    tg?.colorScheme ??
    (window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light");
  root.dataset.colorScheme = colorScheme;

  if (tg && tg.isVersionAtLeast("6.1")) {
    try {
      tg.setHeaderColor("secondary_bg_color");
      tg.setBackgroundColor("secondary_bg_color");
    } catch {
      // Older clients may ignore named color keys.
    }
  }
  if (tg && tg.isVersionAtLeast("7.10") && tg.setBottomBarColor) {
    try {
      tg.setBottomBarColor("secondary_bg_color");
    } catch {
      // Ignore unsupported bottom bar API.
    }
  }
}

export function initTelegramWebApp(): void {
  const tg = getWebApp();
  syncThemeToDocument();

  if (tg) {
    tg.ready();
    tg.expand();
    if (tg.isVersionAtLeast("7.7") && tg.disableVerticalSwipes) {
      try {
        tg.disableVerticalSwipes();
      } catch {
        // Ignore if unsupported.
      }
    }
    tg.onEvent("themeChanged", syncThemeToDocument);
    tg.onEvent("viewportChanged", () => {
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement
      ) {
        active.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    });
  } else {
    window
      .matchMedia("(prefers-color-scheme: dark)")
      .addEventListener("change", syncThemeToDocument);
  }
}

export const haptics = {
  impactLight(): void {
    const tg = getWebApp();
    if (tg?.isVersionAtLeast("6.1")) {
      tg.HapticFeedback.impactOccurred("light");
    }
  },
  selection(): void {
    const tg = getWebApp();
    if (tg?.isVersionAtLeast("6.1")) {
      tg.HapticFeedback.selectionChanged();
    }
  },
  success(): void {
    const tg = getWebApp();
    if (tg?.isVersionAtLeast("6.1")) {
      tg.HapticFeedback.notificationOccurred("success");
    }
  },
  warning(): void {
    const tg = getWebApp();
    if (tg?.isVersionAtLeast("6.1")) {
      tg.HapticFeedback.notificationOccurred("warning");
    }
  },
  error(): void {
    const tg = getWebApp();
    if (tg?.isVersionAtLeast("6.1")) {
      tg.HapticFeedback.notificationOccurred("error");
    }
  },
};

export function setClosingConfirmation(enabled: boolean): void {
  const tg = getWebApp();
  if (!tg?.isVersionAtLeast("6.2")) {
    return;
  }
  if (enabled) {
    tg.enableClosingConfirmation();
  } else {
    tg.disableClosingConfirmation();
  }
}

export function syncMainButton(params: {
  visible: boolean;
  text: string;
  active: boolean;
  loading: boolean;
}): void {
  const tg = getWebApp();
  if (!isRealTelegramClient(tg)) {
    return;
  }

  if (!params.visible) {
    tg.MainButton.hideProgress();
    tg.MainButton.hide();
    return;
  }

  tg.MainButton.setParams({
    text: params.text,
    is_active: params.active && !params.loading,
    is_visible: true,
    color: params.active
      ? (tg.themeParams.button_color ?? "#007aff")
      : (tg.themeParams.hint_color ?? "#8e8e93"),
    text_color: tg.themeParams.button_text_color ?? "#ffffff",
  });

  if (params.loading) {
    tg.MainButton.showProgress(false);
    tg.MainButton.disable();
  } else {
    tg.MainButton.hideProgress();
    if (params.active) {
      tg.MainButton.enable();
    } else {
      tg.MainButton.disable();
    }
  }
}

export function bindMainButton(handler: () => void): void {
  const tg = getWebApp();
  if (isRealTelegramClient(tg)) {
    tg.MainButton.onClick(handler);
  }
}

export function syncBackButton(visible: boolean): void {
  const tg = getWebApp();
  if (!isRealTelegramClient(tg)) {
    return;
  }
  if (visible) {
    tg.BackButton.show();
  } else {
    tg.BackButton.hide();
  }
}

export function bindBackButton(handler: () => void): void {
  const tg = getWebApp();
  if (isRealTelegramClient(tg)) {
    tg.BackButton.onClick(handler);
  }
}

export function showNativeAlert(message: string): Promise<void> {
  const tg = getWebApp();
  if (isRealTelegramClient(tg) && tg.isVersionAtLeast("6.2")) {
    return new Promise((resolve) => {
      tg.showAlert(message, () => resolve());
    });
  }
  window.alert(message);
  return Promise.resolve();
}

export function showNativeConfirm(message: string): Promise<boolean> {
  const tg = getWebApp();
  if (isRealTelegramClient(tg) && tg.isVersionAtLeast("6.2")) {
    return new Promise((resolve) => {
      tg.showConfirm(message, (confirmed) => resolve(Boolean(confirmed)));
    });
  }
  return Promise.resolve(window.confirm(message));
}

export function showDestructiveConfirm(params: {
  title: string;
  message: string;
  confirmText: string;
}): Promise<boolean> {
  haptics.warning();
  const tg = getWebApp();
  if (isRealTelegramClient(tg) && tg.isVersionAtLeast("6.2")) {
    return new Promise((resolve) => {
      tg.showPopup(
        {
          title: params.title,
          message: params.message,
          buttons: [
            { id: "confirm", type: "destructive", text: params.confirmText },
            { id: "cancel", type: "cancel" },
          ],
        },
        (buttonId) => resolve(buttonId === "confirm"),
      );
    });
  }
  return Promise.resolve(
    window.confirm(`${params.title}\n\n${params.message}`),
  );
}
