import { describe, expect, test } from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import { renderAliasesScreen, resetAliasesScreenState } from "./aliases.ts";
import { renderHomeScreen } from "./home.ts";
import {
  createMockScreenContext,
  findByClass,
  findSectionByHeader,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";

installMockDom(resetAliasesScreenState);

function createHarness(options?: {
  settings?: Partial<RuntimeSettings>;
  canReadAllGroupMessages?: boolean | null;
  renderMode?: "aliases" | "home";
}) {
  let root: MockElement | undefined;
  const renderFn = () =>
    options?.renderMode === "home"
      ? (renderHomeScreen(ctx) as unknown as MockElement)
      : (renderAliasesScreen(ctx) as unknown as MockElement);

  const { ctx, navigations, toasts, updates } = createMockScreenContext({
    settings: options?.settings,
    onRerender: () => {
      root = renderFn();
    },
  });

  if (options?.canReadAllGroupMessages !== undefined) {
    ctx.data.status.bot.canReadAllGroupMessages =
      options.canReadAllGroupMessages;
  }

  root = renderFn();
  return {
    ctx,
    get root() {
      return root!;
    },
    navigations,
    toasts,
    updates,
  };
}

function getAliasesHomeRow(root: MockElement): MockElement {
  const agentSection = findSectionByHeader(root, "Agent")!;
  return agentSection
    .querySelectorAll("button")
    .find(
      (btn) =>
        btn.querySelector(".tg-row-label")?.textContent === "Trigger Aliases",
    )!;
}

describe("Home screen Trigger Aliases row", () => {
  test("displays alias count and Off state, and navigates to aliases screen", () => {
    const defaultH = createHarness({ renderMode: "home" });
    const defaultRow = getAliasesHomeRow(defaultH.root);
    expect(defaultRow.querySelector(".tg-row-value")?.textContent).toBe(
      "4 aliases",
    );
    defaultRow.click();
    expect(defaultH.navigations).toEqual([{ name: "aliases" }]);

    const singleH = createHarness({
      renderMode: "home",
      settings: { triggerAliases: ["весп"] },
    });
    expect(
      getAliasesHomeRow(singleH.root).querySelector(".tg-row-value")
        ?.textContent,
    ).toBe("1 alias");

    const offH = createHarness({
      renderMode: "home",
      settings: { triggerAliases: [] },
    });
    expect(
      getAliasesHomeRow(offH.root).querySelector(".tg-row-value")?.textContent,
    ).toBe("Off");
  });
});

describe("Trigger Aliases screen", () => {
  test("renders defaults, adds normalized aliases, rejects invalid/duplicate entries, clears, and restores defaults", () => {
    const h = createHarness();

    // Default state: 4 aliases, no Restore Defaults card
    let section = findSectionByHeader(h.root, "Aliases (4)")!;
    expect(section).toBeDefined();
    expect(
      findByClass(section, "tg-row-label").map((e) => e.textContent),
    ).toEqual(["веспер", "весп", "vesper", "vesp"]);
    expect(
      h.root
        .querySelectorAll("button")
        .some((b) => b.textContent === "Restore Default Aliases"),
    ).toBe(false);

    // Invalid entry shows inline error
    let input = findByClass(section, "tg-inline-input")[0]!;
    input.value = "@vesp";
    input.dispatch("input");
    findByClass(section, "tg-primary-btn-sm")[0]!.click();

    section = findSectionByHeader(h.root, "Aliases (4)")!;
    expect(
      findByClass(section, "tg-inline-input")[0]!.classList.contains(
        "tg-inline-input--error",
      ),
    ).toBe(true);
    expect(
      findByClass(section, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Enter a single word (2–32 letters, digits, _ or -).");

    // Duplicate entry (case-insensitive) shows toast
    input = findByClass(section, "tg-inline-input")[0]!;
    input.value = " ВЕСП ";
    input.dispatch("input");
    findByClass(section, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toEqual(["Alias already in list"]);
    expect(h.ctx.data.draft.triggerAliases).toHaveLength(4);

    // Valid new alias is trimmed, lowercased, and added via Enter
    section = findSectionByHeader(h.root, "Aliases (4)")!;
    input = findByClass(section, "tg-inline-input")[0]!;
    input.value = " Ботик ";
    input.dispatch("input");
    input.dispatch("keydown", { key: "Enter", preventDefault: () => {} });

    expect(h.ctx.data.draft.triggerAliases).toEqual([
      "веспер",
      "весп",
      "vesper",
      "vesp",
      "ботик",
    ]);

    // Remove a single alias
    section = findSectionByHeader(h.root, "Aliases (5)")!;
    const removeVespBtn = section
      .querySelectorAll("button")
      .find((b) => b.getAttribute("aria-label") === "Remove vesp")!;
    removeVespBtn.click();
    expect(h.ctx.data.draft.triggerAliases).toEqual([
      "веспер",
      "весп",
      "vesper",
      "ботик",
    ]);

    // Clear all aliases shows empty state
    section = findSectionByHeader(h.root, "Aliases (4)")!;
    const clearBtn = section
      .querySelectorAll("button")
      .find((b) => b.textContent === "Clear")!;
    clearBtn.click();
    expect(h.ctx.data.draft.triggerAliases).toEqual([]);
    expect(findByClass(h.root, "tg-row--empty")[0]?.textContent).toContain(
      "No aliases configured",
    );

    // Restore Default Aliases restores default list and hides restore section
    const restoreBtn = h.root
      .querySelectorAll("button")
      .find((b) => b.textContent === "Restore Default Aliases")!;
    restoreBtn.click();
    expect(h.ctx.data.draft.triggerAliases).toEqual([
      "веспер",
      "весп",
      "vesper",
      "vesp",
    ]);
    expect(
      h.root
        .querySelectorAll("button")
        .some((b) => b.textContent === "Restore Default Aliases"),
    ).toBe(false);
  });

  test("shows Privacy Mode warning and navigates to diagnostics when bot cannot read all group messages", () => {
    const h = createHarness({ canReadAllGroupMessages: false });
    const warningBtn = h.root
      .querySelectorAll("button")
      .find(
        (b) =>
          b.querySelector(".tg-row-label")?.textContent ===
          "Privacy Mode Active",
      )!;
    expect(warningBtn).toBeDefined();
    warningBtn.click();
    expect(h.navigations).toEqual([{ name: "diagnostics" }]);
  });
});
