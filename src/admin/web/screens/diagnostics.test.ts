import { describe, expect, test } from "bun:test";
import {
  renderDiagnosticsScreen,
  setReapplyingGroupSettings,
} from "./diagnostics.ts";
import {
  createMockScreenContext,
  findByClass,
  findSectionByHeader,
  findToggleInput,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";

installMockDom(() => {
  setReapplyingGroupSettings(false);
});

describe("renderDiagnosticsScreen", () => {
  test("renders Telegram Guest Mode toggle, live status, and updates draft on toggle", () => {
    const { ctx, updates } = createMockScreenContext({
      settings: { guestModeEnabled: false },
    });
    ctx.data.status.bot.supportsGuestQueries = false;
    ctx.data.status.bot.guestSettingsWarning = null;

    const root = renderDiagnosticsScreen(ctx) as unknown as MockElement;
    const guestSection = findSectionByHeader(root, "Telegram Guest Mode")!;
    expect(guestSection).toBeDefined();
    expect(guestSection.textContent).toContain("Telegram Guest Queries");
    expect(guestSection.textContent).toContain("Disabled");

    const toggle = findToggleInput(guestSection, "Guest Mode");
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent("change");

    expect(updates).toEqual([
      { key: "guestModeEnabled", value: true, save: undefined },
    ]);
  });

  test("surfaces guestSettingsWarning in error footer when Telegram rejects Guest Mode sync", () => {
    const { ctx } = createMockScreenContext({
      settings: { guestModeEnabled: true },
    });
    ctx.data.status.bot.supportsGuestQueries = false;
    ctx.data.status.bot.guestSettingsWarning =
      "Telegram requires a collectible Fragment username assigned to this bot.";

    const root = renderDiagnosticsScreen(ctx) as unknown as MockElement;
    const guestSection = findSectionByHeader(root, "Telegram Guest Mode")!;
    const errorFooter = findByClass(guestSection, "tg-section-footer--error");
    expect(errorFooter).toHaveLength(1);
    expect(errorFooter[0]!.textContent).toContain("Fragment username");
  });
});
