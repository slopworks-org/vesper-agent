import { describe, expect, test } from "bun:test";
import { renderAccessScreen, resetAccessScreenState } from "./access.ts";
import type { ScreenContext } from "./context-types.ts";
import {
  createMockScreenContext,
  findByClass,
  findRadioButton,
  findSectionByHeader,
  findToggleInput,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";

const mockDoc = installMockDom(resetAccessScreenState);

function makeThread(
  overrides: Partial<ScreenContext["data"]["threads"][number]> & {
    threadKey: string;
    chatId: number;
  },
): ScreenContext["data"]["threads"][number] {
  return {
    topicId: null,
    chatTitle: null,
    epoch: 1,
    startSeq: 1,
    totalEvents: 5,
    activeEvents: 5,
    activeChars: 100,
    maxContextChars: 120_000,
    contextUsagePercent: 1,
    activeImages: 0,
    hasArchive: false,
    activeEpisodeCount: 0,
    isAllowed: true,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function createHarness(options?: {
  allowedChatIds?: number[];
  allowedUserIds?: number[];
  threads?: ScreenContext["data"]["threads"];
  knownUsers?: ScreenContext["data"]["knownUsers"];
  errors?: Record<string, string>;
}) {
  let rerenders = 0;
  let currentRoot: MockElement | undefined;
  const { ctx, toasts, updates } = createMockScreenContext({
    settings: {
      allowedChatIds: options?.allowedChatIds ?? [],
      allowedUserIds: options?.allowedUserIds ?? [],
    },
    data: {
      threads: options?.threads ?? [],
      knownUsers: options?.knownUsers ?? [],
    },
    errors: options?.errors,
    onRerender: () => {
      rerenders += 1;
      currentRoot = renderAccessScreen(ctx) as unknown as MockElement;
    },
  });

  const render = (): MockElement => {
    currentRoot = renderAccessScreen(ctx) as unknown as MockElement;
    return currentRoot;
  };
  render();

  return {
    ctx,
    get root() {
      return currentRoot!;
    },
    rerenderCount: () => rerenders,
    toasts,
    updateDraftCalls: updates,
    render,
  };
}

describe("renderAccessScreen", () => {
  test("hides allowlist editors when both axes are unrestricted", () => {
    const h = createHarness({
      threads: [
        makeThread({
          threadKey: "-1001",
          chatId: -1001,
          chatTitle: "Core Engineering",
        }),
      ],
      knownUsers: [{ userId: 101, senderName: "Maya", lastSeenAt: Date.now() }],
    });

    const groups = findByClass(h.root, "tg-group");
    expect(groups.length).toBe(2);

    const groupMode = findSectionByHeader(h.root, "Group Access")!;
    const userMode = findSectionByHeader(h.root, "User Access")!;
    expect(groupMode).toBeDefined();
    expect(userMode).toBeDefined();
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Allowed Users")).toBeUndefined();

    // No footers or subtitles on mode cards when unrestricted
    expect(findByClass(groupMode, "tg-section-footer")).toEqual([]);
    expect(findByClass(userMode, "tg-section-footer")).toEqual([]);
    expect(findByClass(groupMode, "tg-row-subtitle")).toEqual([]);
    expect(findByClass(userMode, "tg-row-subtitle")).toEqual([]);

    expect(
      findRadioButton(groupMode, "All Groups").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      findRadioButton(groupMode, "Allowlist Only").getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      findRadioButton(userMode, "All Users").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      findRadioButton(userMode, "Allowlist Only").getAttribute("aria-checked"),
    ).toBe("false");
  });

  test("clicking Allowlist Only works with empty threads and knownUsers, stays non-mutating, and focuses input", async () => {
    const h = createHarness();

    const groupMode = findSectionByHeader(h.root, "Group Access")!;
    findRadioButton(groupMode, "Allowlist Only").click();

    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(h.updateDraftCalls).toEqual([]);

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(allowedGroups).toBeDefined();
    expect(findByClass(allowedGroups, "tg-row--empty")[0]?.textContent).toBe(
      "No groups seen yet. Add a group ID below.",
    );
    expect(
      findByClass(allowedGroups, "tg-section-footer")[0]?.textContent,
    ).toBe("Add at least 1 group to activate — empty allows all.");

    const updatedGroupMode = findSectionByHeader(h.root, "Group Access")!;
    expect(
      findRadioButton(updatedGroupMode, "Allowlist Only").getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    expect(
      findByClass(updatedGroupMode, "tg-row-subtitle")[0]?.textContent,
    ).toBe("Not active yet");

    const groupInput = findByClass(allowedGroups, "tg-inline-input")[0]!;
    await Promise.resolve();
    expect(mockDoc.activeElement).toBe(groupInput);
    expect(groupInput.focusCount).toBe(1);

    // Same for User Access
    const userMode = findSectionByHeader(h.root, "User Access")!;
    findRadioButton(userMode, "Allowlist Only").click();

    expect(h.ctx.data.draft.allowedUserIds).toEqual([]);
    const allowedUsers = findSectionByHeader(h.root, "Allowed Users")!;
    expect(allowedUsers).toBeDefined();
    expect(findByClass(allowedUsers, "tg-row--empty")[0]?.textContent).toBe(
      "No users seen yet. Add a user ID below.",
    );
    expect(findByClass(allowedUsers, "tg-section-footer")[0]?.textContent).toBe(
      "Add at least 1 user to activate — empty allows all.",
    );

    const userInput = findByClass(allowedUsers, "tg-inline-input")[0]!;
    await Promise.resolve();
    expect(mockDoc.activeElement).toBe(userInput);
  });

  test("expands populated groups/users without auto-selecting all, toggles items, and keeps panel open when last item toggled off", () => {
    const now = Date.now();
    const h = createHarness({
      threads: [
        makeThread({
          threadKey: "-1001",
          chatId: -1001,
          chatTitle: "Core Engineering",
          updatedAt: now,
        }),
        makeThread({
          threadKey: "-1001:88",
          chatId: -1001,
          topicId: 88,
          chatTitle: "Core Engineering",
          updatedAt: now,
        }),
        makeThread({
          threadKey: "-1002",
          chatId: -1002,
          updatedAt: now,
        }),
      ],
      knownUsers: [
        { userId: 201, senderName: "Maya", lastSeenAt: now - 120_000 },
        { userId: 202, senderName: null, lastSeenAt: 0 },
      ],
    });

    // Click Allowlist Only on Group Access
    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "Allowlist Only",
    ).click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    // Deduplicated to 2 groups; neither is checked; no Clear button yet
    expect(findByClass(allowedGroups, "tg-switch-input").length).toBe(2);
    expect(findByClass(allowedGroups, "tg-text-btn")).toEqual([]);
    const engSwitch = findToggleInput(allowedGroups, "Core Engineering");
    expect(engSwitch.checked).toBe(false);
    expect(findToggleInput(allowedGroups, "Group -1002").checked).toBe(false);

    // Toggle Core Engineering ON
    engSwitch.checked = true;
    engSwitch.dispatch("change");
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001]);
    expect(
      findByClass(
        findSectionByHeader(h.root, "Group Access")!,
        "tg-row-subtitle",
      )[0]?.textContent,
    ).toBe("1 allowed");
    const activeGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(findByClass(activeGroups, "tg-text-btn")[0]?.textContent).toBe(
      "Clear",
    );
    expect(findByClass(activeGroups, "tg-section-footer")).toEqual([]);

    // Toggle Core Engineering OFF -> panel stays open with Not active yet
    const engSwitchActive = findToggleInput(activeGroups, "Core Engineering");
    engSwitchActive.checked = false;
    engSwitchActive.dispatch("change");
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeDefined();
    expect(
      findByClass(
        findSectionByHeader(h.root, "Group Access")!,
        "tg-row-subtitle",
      )[0]?.textContent,
    ).toBe("Not active yet");

    // User Access: expand, verify subtitle + active footer
    findRadioButton(
      findSectionByHeader(h.root, "User Access")!,
      "Allowlist Only",
    ).click();
    expect(h.ctx.data.draft.allowedUserIds).toEqual([]);
    const allowedUsers = findSectionByHeader(h.root, "Allowed Users")!;
    const mayaSwitch = findToggleInput(allowedUsers, "Maya");
    expect(mayaSwitch.checked).toBe(false);
    expect(findToggleInput(allowedUsers, "User 202").checked).toBe(false);

    mayaSwitch.checked = true;
    mayaSwitch.dispatch("change");
    expect(h.ctx.data.draft.allowedUserIds).toEqual([201]);
    expect(
      findByClass(
        findSectionByHeader(h.root, "Allowed Users")!,
        "tg-section-footer",
      )[0]?.textContent,
    ).toBe(
      "All group messages still enter context; only listed users can trigger replies. Anonymous admins and channel posts can't match.",
    );
  });

  test("validates manual IDs, reports errors, handles duplicates and 500-item limit", () => {
    const h = createHarness({
      allowedChatIds: [-1001],
      allowedUserIds: [101],
    });

    // Invalid group ID format
    let groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    let groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    groupInput.value = "12345";
    groupInput.dispatch("input");
    findByClass(groupsCard, "tg-primary-btn-sm")[0]!.click();

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    expect(groupInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(groupInput.value).toBe("12345");
    expect(
      findByClass(groupsCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Enter a negative group ID (e.g. -1001234567890).");

    // Unsafe integer group ID
    groupInput.value = "-9007199254740992";
    groupInput.dispatch("input");
    groupInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    expect(groupInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(
      findByClass(groupsCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Group ID is out of safe integer range.");

    // Duplicate group ID -> toast
    groupInput.value = " -1001 ";
    groupInput.dispatch("input");
    findByClass(groupsCard, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("Group already in allowlist");
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001]);

    // Valid new group ID via Enter
    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    groupInput.value = "-100999";
    groupInput.dispatch("input");
    groupInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001, -100999]);
    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(
      findByClass(groupsCard, "tg-inline-input")[0]!.classList.contains(
        "tg-inline-input--error",
      ),
    ).toBe(false);

    // Invalid user ID format
    let usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    let userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "-55";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();

    usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    expect(
      findByClass(usersCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Enter a positive user ID (e.g. 123456789).");

    // Unsafe integer user ID
    userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "9007199254740992";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();

    usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    expect(
      findByClass(usersCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("User ID is out of safe integer range.");

    // Duplicate user ID -> toast
    userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "101";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("User already in allowlist");

    // 500-item limit: duplicate still shows toast, new 501st ID shows limit error
    const maxUsers = Array.from({ length: 500 }, (_, i) => i + 1);
    const maxHarness = createHarness({ allowedUserIds: maxUsers });
    let maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    let maxInput = findByClass(maxCard, "tg-inline-input")[0]!;
    maxInput.value = "500";
    maxInput.dispatch("input");
    findByClass(maxCard, "tg-primary-btn-sm")[0]!.click();
    expect(maxHarness.toasts).toContain("User already in allowlist");

    maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    maxInput = findByClass(maxCard, "tg-inline-input")[0]!;
    maxInput.value = "999999";
    maxInput.dispatch("input");
    findByClass(maxCard, "tg-primary-btn-sm")[0]!.click();

    expect(maxHarness.ctx.data.draft.allowedUserIds.length).toBe(500);
    maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    expect(
      findByClass(maxCard, "tg-inline-input")[0]!.classList.contains(
        "tg-inline-input--error",
      ),
    ).toBe(true);
    expect(
      findByClass(maxCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("At most 500 allowed user IDs are supported.");
  });

  test("Clear keeps panel open while All Groups / All Users clears and collapses", () => {
    const h = createHarness({
      allowedChatIds: [-1001, -1002],
      allowedUserIds: [101],
    });

    // Clear on Allowed Groups keeps panel open
    const groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    findByClass(groupsCard, "tg-text-btn")[0]!.click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeDefined();
    expect(
      findByClass(
        findSectionByHeader(h.root, "Group Access")!,
        "tg-row-subtitle",
      )[0]?.textContent,
    ).toBe("Not active yet");

    // Clicking All Groups now collapses the empty expanded panel
    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "All Groups",
    ).click();
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeUndefined();

    // Clicking All Users directly clears draft and collapses panel
    findRadioButton(
      findSectionByHeader(h.root, "User Access")!,
      "All Users",
    ).click();
    expect(h.ctx.data.draft.allowedUserIds).toEqual([]);
    expect(findSectionByHeader(h.root, "Allowed Users")).toBeUndefined();
  });

  test("resetAccessScreenState clears expanded state, drafts, and errors", () => {
    const h = createHarness();

    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "Allowlist Only",
    ).click();
    let groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    const groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    groupInput.value = "bad";
    groupInput.dispatch("input");
    findByClass(groupsCard, "tg-primary-btn-sm")[0]!.click();

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(
      findByClass(groupsCard, "tg-section-footer--error")[0]?.textContent,
    ).toBeDefined();

    resetAccessScreenState();
    const freshRoot = h.render();

    // Collapsed again because draft is empty and expanded state was reset
    expect(findSectionByHeader(freshRoot, "Allowed Groups")).toBeUndefined();

    // Re-expanding shows clean empty draft and no error
    findRadioButton(
      findSectionByHeader(freshRoot, "Group Access")!,
      "Allowlist Only",
    ).click();
    const reopenedCard = findSectionByHeader(h.root, "Allowed Groups")!;
    const reopenedInput = findByClass(reopenedCard, "tg-inline-input")[0]!;
    expect(reopenedInput.value).toBe("");
    expect(reopenedInput.classList.contains("tg-inline-input--error")).toBe(
      false,
    );
    expect(findByClass(reopenedCard, "tg-section-footer--error")).toEqual([]);
  });
});
