import { describe, expect, test } from "bun:test";
import {
  renderAccessChatScreen,
  renderAccessScreen,
  resetAccessChatScreenState,
  resetAccessScreenState,
} from "./access.ts";
import type { ScreenContext } from "./context-types.ts";
import {
  createMockScreenContext,
  findActionButton,
  findByClass,
  findNavRowsByLabel,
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
  allowedChatUsers?: Record<string, number[]>;
  threads?: ScreenContext["data"]["threads"];
  knownUsers?: ScreenContext["data"]["knownUsers"];
  errors?: Record<string, string>;
  chatId?: number;
}) {
  let rerenders = 0;
  let currentRoot: MockElement | undefined;
  const renderFn = (ctx: ScreenContext): MockElement =>
    (options?.chatId !== undefined
      ? renderAccessChatScreen(ctx, options.chatId)
      : renderAccessScreen(ctx)) as unknown as MockElement;

  const { ctx, navigations, toasts, updates } = createMockScreenContext({
    settings: {
      allowedChatIds: options?.allowedChatIds ?? [],
      allowedUserIds: options?.allowedUserIds ?? [],
      allowedChatUsers: options?.allowedChatUsers ?? {},
    },
    data: {
      threads: options?.threads ?? [],
      knownUsers: options?.knownUsers ?? [],
    },
    errors: options?.errors,
    onRerender: () => {
      rerenders += 1;
      currentRoot = renderFn(ctx);
    },
  });

  const render = (): MockElement => {
    currentRoot = renderFn(ctx);
    return currentRoot;
  };
  render();

  return {
    ctx,
    get root() {
      return currentRoot!;
    },
    rerenderCount: () => rerenders,
    navigations,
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
    const userMode = findSectionByHeader(h.root, "Global User Access")!;
    expect(groupMode).toBeDefined();
    expect(userMode).toBeDefined();
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Allowed Users")).toBeUndefined();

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

    const userMode = findSectionByHeader(h.root, "Global User Access")!;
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

  test("adds known groups in 1 tap, shows per-group user summaries on nav rows, and navigates to access-chat", () => {
    const now = Date.now();
    const h = createHarness({
      allowedChatIds: [-1001],
      allowedChatUsers: { "-1001": [201, 202] },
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

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    const engRow = findNavRowsByLabel(allowedGroups, "Core Engineering")[0]!;
    expect(engRow.querySelector(".tg-row-subtitle")?.textContent).toBe("-1001");
    expect(engRow.querySelector(".tg-row-value")?.textContent).toBe("2 users");
    expect(engRow.querySelector(".tg-chevron")).not.toBeNull();

    // Clicking allowed group opens access-chat sub-screen
    engRow.click();
    expect(h.navigations).toEqual([{ name: "access-chat", chatId: -1001 }]);

    // Unlisted known group renders with + Add action
    const addRow = findNavRowsByLabel(allowedGroups, "Group -1002")[0]!;
    expect(addRow.querySelector(".tg-row-value")?.textContent).toBe("+ Add");
    expect(addRow.querySelector(".tg-chevron")).toBeNull();

    // 1 tap adds it and converts it to a nav row with "All users"
    addRow.click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001, -1002]);
    const refreshedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    const addedRow = findNavRowsByLabel(refreshedGroups, "Group -1002")[0]!;
    expect(addedRow.querySelector(".tg-row-value")?.textContent).toBe(
      "All users",
    );
    expect(addedRow.querySelector(".tg-chevron")).not.toBeNull();

    // Global User Access toggle & OR semantics footer
    findRadioButton(
      findSectionByHeader(h.root, "Global User Access")!,
      "Allowlist Only",
    ).click();
    const allowedUsers = findSectionByHeader(h.root, "Allowed Users")!;
    expect(findByClass(allowedUsers, "tg-section-footer")[0]?.textContent).toBe(
      "Add at least 1 user to activate — empty leaves only Allowed Groups active.",
    );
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
      "Listed users can trigger replies in any group, even outside Allowed Groups. All group messages still enter context; anonymous admins and channel posts can't match.",
    );
  });

  test("shows context-aware inactive group footer when global users are active", () => {
    const h = createHarness({
      allowedChatIds: [],
      allowedUserIds: [201],
    });
    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "Allowlist Only",
    ).click();
    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(
      findByClass(allowedGroups, "tg-section-footer")[0]?.textContent,
    ).toBe(
      "Add at least 1 group to activate — empty leaves only Global Users active.",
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

    // 500-item limit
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

  test("Clear and All Groups clear both allowedChatIds and allowedChatUsers atomically", () => {
    const h = createHarness({
      allowedChatIds: [-1001, -1002],
      allowedUserIds: [101],
      allowedChatUsers: { "-1001": [201] },
    });

    // Clear on Allowed Groups keeps panel open and clears both fields
    const groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    findByClass(groupsCard, "tg-text-btn")[0]!.click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(h.ctx.data.draft.allowedChatUsers).toEqual({});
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

    // Clicking All Groups directly when populated clears both allowedChatIds and allowedChatUsers
    const h2 = createHarness({
      allowedChatIds: [-1001],
      allowedChatUsers: { "-1001": [201] },
    });
    findRadioButton(
      findSectionByHeader(h2.root, "Group Access")!,
      "All Groups",
    ).click();
    expect(h2.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(h2.ctx.data.draft.allowedChatUsers).toEqual({});
    expect(findSectionByHeader(h2.root, "Allowed Groups")).toBeUndefined();

    // Clicking All Users clears global user allowlist and collapses panel
    findRadioButton(
      findSectionByHeader(h.root, "Global User Access")!,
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

    expect(findSectionByHeader(freshRoot, "Allowed Groups")).toBeUndefined();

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

describe("renderAccessChatScreen", () => {
  test("renders fallback when chatId is not in allowedChatIds and lets user add or return", () => {
    const h = createHarness({
      chatId: -1009,
      allowedChatIds: [-1001],
      threads: [
        makeThread({
          threadKey: "-1009",
          chatId: -1009,
          chatTitle: "Unlisted Group",
        }),
      ],
    });

    expect(h.root.querySelector(".tg-subscreen-heading")?.textContent).toBe(
      "Unlisted Group",
    );
    expect(h.root.querySelector(".tg-subscreen-subtitle")?.textContent).toBe(
      "-1009",
    );
    expect(h.root.querySelector(".tg-state-title")?.textContent).toBe(
      "Group Not in Allowlist",
    );

    findActionButton(h.root, "Back to Access Control").click();
    expect(h.navigations).toEqual([{ name: "access" }]);

    findActionButton(h.root, "Add Group to Allowlist").click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001, -1009]);
    expect(findSectionByHeader(h.root, "Group User Access")).toBeDefined();
  });

  test("manages per-group users with Global hint, manual add, clear, and removes empty keys", () => {
    const now = Date.now();
    const h = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001, -1002],
      allowedUserIds: [201],
      allowedChatUsers: { "-1002": [202] },
      threads: [
        makeThread({
          threadKey: "-1001",
          chatId: -1001,
          chatTitle: "Core Engineering",
          updatedAt: now,
        }),
      ],
      knownUsers: [
        { userId: 201, senderName: "Maya", lastSeenAt: now - 60_000 },
        { userId: 202, senderName: "Liam", lastSeenAt: 0 },
      ],
    });

    expect(h.root.querySelector(".tg-subscreen-heading")?.textContent).toBe(
      "Core Engineering",
    );
    expect(h.root.querySelector(".tg-subscreen-subtitle")?.textContent).toBe(
      "-1001",
    );

    // Initially All Users (progressive disclosure hides editor)
    expect(
      findSectionByHeader(h.root, "Allowed Users in Group"),
    ).toBeUndefined();

    // Expand Allowlist Only
    findRadioButton(
      findSectionByHeader(h.root, "Group User Access")!,
      "Allowlist Only",
    ).click();
    const usersSection = findSectionByHeader(h.root, "Allowed Users in Group")!;
    expect(usersSection).toBeDefined();

    // Maya has "· Global" hint because she is in allowedUserIds; Liam does not
    const rows = findByClass(usersSection, "tg-row--interactive");
    const mayaRow = rows.find(
      (r) => r.querySelector(".tg-row-label")?.textContent === "Maya",
    )!;
    const liamRow = rows.find(
      (r) => r.querySelector(".tg-row-label")?.textContent === "Liam",
    )!;
    expect(mayaRow.querySelector(".tg-row-subtitle")?.textContent).toContain(
      "· Global",
    );
    expect(liamRow.querySelector(".tg-row-subtitle")?.textContent).toBe("202");

    // Toggle Liam ON -> preserves -1002 entry and sets -1001
    const liamSwitch = findToggleInput(usersSection, "Liam");
    liamSwitch.checked = true;
    liamSwitch.dispatch("change");
    expect(h.ctx.data.draft.allowedChatUsers).toEqual({
      "-1002": [202],
      "-1001": [202],
    });
    expect(
      findByClass(
        findSectionByHeader(h.root, "Allowed Users in Group")!,
        "tg-section-footer",
      )[0]?.textContent,
    ).toBe(
      "Only listed users (and global allowed users) can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match.",
    );

    // Manual add user 999
    let activeSection = findSectionByHeader(h.root, "Allowed Users in Group")!;
    let input = findByClass(activeSection, "tg-inline-input")[0]!;
    input.value = "999";
    input.dispatch("input");
    findByClass(activeSection, "tg-primary-btn-sm")[0]!.click();
    expect(h.ctx.data.draft.allowedChatUsers).toEqual({
      "-1002": [202],
      "-1001": [202, 999],
    });

    // Duplicate manual add -> toast
    activeSection = findSectionByHeader(h.root, "Allowed Users in Group")!;
    input = findByClass(activeSection, "tg-inline-input")[0]!;
    input.value = "999";
    input.dispatch("input");
    findByClass(activeSection, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("User already in group allowlist");

    // Clear removes -1001 key cleanly without leaving empty array or touching -1002
    activeSection = findSectionByHeader(h.root, "Allowed Users in Group")!;
    findByClass(activeSection, "tg-text-btn")[0]!.click();
    expect(h.ctx.data.draft.allowedChatUsers).toEqual({ "-1002": [202] });
    expect(findSectionByHeader(h.root, "Allowed Users in Group")).toBeDefined();

    // All Users collapses editor
    findRadioButton(
      findSectionByHeader(h.root, "Group User Access")!,
      "All Users",
    ).click();
    expect(
      findSectionByHeader(h.root, "Allowed Users in Group"),
    ).toBeUndefined();

    resetAccessChatScreenState();
  });

  test("Remove Group from Allowlist removes chatId and its per-group users atomically and navigates back", () => {
    const h = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001, -1002],
      allowedChatUsers: { "-1001": [201], "-1002": [202] },
    });

    findActionButton(h.root, "Remove Group from Allowlist").click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1002]);
    expect(h.ctx.data.draft.allowedChatUsers).toEqual({ "-1002": [202] });
    expect(h.updateDraftCalls).toEqual([
      { key: "allowedChatIds", value: [-1002], save: "immediate" },
      {
        key: "allowedChatUsers",
        value: { "-1002": [202] },
        save: "immediate",
      },
    ]);
    expect(h.navigations).toEqual([{ name: "access" }]);
  });

  test("omits global users parenthetical in access-chat active footer when allowedUserIds is empty", () => {
    const h = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001],
      allowedUserIds: [],
      allowedChatUsers: { "-1001": [202] },
    });
    const usersSection = findSectionByHeader(h.root, "Allowed Users in Group")!;
    expect(findByClass(usersSection, "tg-section-footer")[0]?.textContent).toBe(
      "Only listed users can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match.",
    );
  });
});
