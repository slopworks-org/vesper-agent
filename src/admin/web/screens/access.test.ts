import { describe, expect, test } from "bun:test";
import type { ChatUserAccessRule } from "../../../access-control.ts";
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
    isGuest: false,
    guestScope: null,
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
  chatAccessRules?: Record<string, ChatUserAccessRule>;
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
      chatAccessRules: options?.chatAccessRules ?? {},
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
    ).toBe("Add at least 1 group to activate — empty allows all groups.");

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
      "Add at least 1 user to activate — empty allows all users.",
    );

    const userInput = findByClass(allowedUsers, "tg-inline-input")[0]!;
    await Promise.resolve();
    expect(mockDoc.activeElement).toBe(userInput);
  });

  test("renders right-side summaries for all 3 per-group modes, adds known groups in 1 tap, and navigates to access-chat", () => {
    const now = Date.now();
    const h = createHarness({
      allowedChatIds: [-1001, -1002, -1003],
      allowedUserIds: [201],
      chatAccessRules: {
        "-1001": { mode: "all" },
        "-1002": { mode: "allowlist", userIds: [202, 203] },
      },
      threads: [
        makeThread({
          threadKey: "-1001",
          chatId: -1001,
          chatTitle: "Core Engineering",
          updatedAt: now,
        }),
        makeThread({
          threadKey: "-1002",
          chatId: -1002,
          chatTitle: "Product & Design",
          updatedAt: now,
        }),
        makeThread({
          threadKey: "-1003",
          chatId: -1003,
          chatTitle: "Ops",
          updatedAt: now,
        }),
        makeThread({
          threadKey: "-1004",
          chatId: -1004,
          updatedAt: now,
        }),
      ],
      knownUsers: [
        { userId: 201, senderName: "Maya", lastSeenAt: now - 120_000 },
        { userId: 202, senderName: "Liam", lastSeenAt: 0 },
      ],
    });

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(
      findByClass(allowedGroups, "tg-section-footer")[0]?.textContent,
    ).toBe(
      "Bot only reads and replies in listed groups. Tap a group to choose who can trigger replies inside it.",
    );

    const engRow = findNavRowsByLabel(allowedGroups, "Core Engineering")[0]!;
    expect(engRow.querySelector(".tg-row-subtitle")?.textContent).toBe("-1001");
    expect(engRow.querySelector(".tg-row-value")?.textContent).toBe(
      "All users",
    );
    expect(engRow.querySelector(".tg-chevron")).not.toBeNull();

    const designRow = findNavRowsByLabel(allowedGroups, "Product & Design")[0]!;
    expect(designRow.querySelector(".tg-row-value")?.textContent).toBe(
      "Global + 2",
    );

    const opsRow = findNavRowsByLabel(allowedGroups, "Ops")[0]!;
    expect(opsRow.querySelector(".tg-row-value")?.textContent).toBe(
      "Global only",
    );

    // Clicking allowed group opens access-chat sub-screen
    engRow.click();
    expect(h.navigations).toEqual([{ name: "access-chat", chatId: -1001 }]);

    // Unlisted known group renders with + Add action
    const addRow = findNavRowsByLabel(allowedGroups, "Group -1004")[0]!;
    expect(addRow.querySelector(".tg-row-value")?.textContent).toBe("+ Add");
    expect(addRow.querySelector(".tg-chevron")).toBeNull();

    // 1 tap adds it and defaults to Global only (since allowedUserIds is non-empty)
    addRow.click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([
      -1001, -1002, -1003, -1004,
    ]);
    const refreshedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    const addedRow = findNavRowsByLabel(refreshedGroups, "Group -1004")[0]!;
    expect(addedRow.querySelector(".tg-row-value")?.textContent).toBe(
      "Global only",
    );
    expect(addedRow.querySelector(".tg-chevron")).not.toBeNull();

    // Global User Access active footer
    expect(
      findByClass(
        findSectionByHeader(h.root, "Allowed Users")!,
        "tg-section-footer",
      )[0]?.textContent,
    ).toBe(
      "Applies to allowed groups using Global Only or Global + Selected Users; groups set to All Users still allow everyone. All messages in allowed groups still enter context; anonymous admins and channel posts can't match.",
    );
  });

  test("renders Global (all) and N users summaries when global allowedUserIds is empty", () => {
    const h = createHarness({
      allowedChatIds: [-1001, -1002, -1003],
      allowedUserIds: [],
      chatAccessRules: {
        "-1001": { mode: "all" },
        "-1002": { mode: "allowlist", userIds: [202] },
      },
      threads: [
        makeThread({ threadKey: "-1001", chatId: -1001, chatTitle: "AllChat" }),
        makeThread({ threadKey: "-1002", chatId: -1002, chatTitle: "OneChat" }),
        makeThread({
          threadKey: "-1003",
          chatId: -1003,
          chatTitle: "DefaultChat",
        }),
      ],
    });

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(
      findNavRowsByLabel(allowedGroups, "AllChat")[0]!.querySelector(
        ".tg-row-value",
      )?.textContent,
    ).toBe("All users");
    expect(
      findNavRowsByLabel(allowedGroups, "OneChat")[0]!.querySelector(
        ".tg-row-value",
      )?.textContent,
    ).toBe("1 user");
    expect(
      findNavRowsByLabel(allowedGroups, "DefaultChat")[0]!.querySelector(
        ".tg-row-value",
      )?.textContent,
    ).toBe("Global (all)");

    // Expanding Global User Access while groups are active shows context-aware inactive footer
    findRadioButton(
      findSectionByHeader(h.root, "Global User Access")!,
      "Allowlist Only",
    ).click();
    expect(
      findByClass(
        findSectionByHeader(h.root, "Allowed Users")!,
        "tg-section-footer",
      )[0]?.textContent,
    ).toBe(
      "Add at least 1 user to activate — empty allows all users in groups using Global Only.",
    );
  });

  test("validates manual IDs, reports errors, handles duplicates and 500-item limit", () => {
    const h = createHarness({
      allowedChatIds: [-1001],
      allowedUserIds: [101],
    });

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

    groupInput.value = "-9007199254740992";
    groupInput.dispatch("input");
    groupInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    expect(groupInput.classList.contains("tg-inline-input--error")).toBe(true);
    expect(
      findByClass(groupsCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Group ID is out of safe integer range.");

    groupInput.value = " -1001 ";
    groupInput.dispatch("input");
    findByClass(groupsCard, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("Group already in allowlist");
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001]);

    groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    groupInput = findByClass(groupsCard, "tg-inline-input")[0]!;
    groupInput.value = "-100999";
    groupInput.dispatch("input");
    groupInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1001, -100999]);

    let usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    let userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "-55";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();

    usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    expect(
      findByClass(usersCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("Enter a positive user ID (e.g. 123456789).");

    userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "9007199254740992";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();

    usersCard = findSectionByHeader(h.root, "Allowed Users")!;
    expect(
      findByClass(usersCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("User ID is out of safe integer range.");

    userInput = findByClass(usersCard, "tg-inline-input")[0]!;
    userInput.value = "101";
    userInput.dispatch("input");
    findByClass(usersCard, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("User already in allowlist");

    const maxUsers = Array.from({ length: 500 }, (_, i) => i + 1);
    const maxHarness = createHarness({ allowedUserIds: maxUsers });
    let maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    let maxInput = findByClass(maxCard, "tg-inline-input")[0]!;
    maxInput.value = "999999";
    maxInput.dispatch("input");
    findByClass(maxCard, "tg-primary-btn-sm")[0]!.click();

    expect(maxHarness.ctx.data.draft.allowedUserIds.length).toBe(500);
    maxCard = findSectionByHeader(maxHarness.root, "Allowed Users")!;
    expect(
      findByClass(maxCard, "tg-section-footer--error")[0]?.textContent,
    ).toBe("At most 500 allowed user IDs are supported.");
  });

  test("Clear and All Groups clear both allowedChatIds and chatAccessRules atomically", () => {
    const h = createHarness({
      allowedChatIds: [-1001, -1002],
      allowedUserIds: [101],
      chatAccessRules: {
        "-1001": { mode: "all" },
        "-1002": { mode: "allowlist", userIds: [201] },
      },
    });

    const groupsCard = findSectionByHeader(h.root, "Allowed Groups")!;
    findByClass(groupsCard, "tg-text-btn")[0]!.click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(h.ctx.data.draft.chatAccessRules).toEqual({});
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeDefined();
    expect(
      findByClass(
        findSectionByHeader(h.root, "Group Access")!,
        "tg-row-subtitle",
      )[0]?.textContent,
    ).toBe("Not active yet");

    findRadioButton(
      findSectionByHeader(h.root, "Group Access")!,
      "All Groups",
    ).click();
    expect(findSectionByHeader(h.root, "Allowed Groups")).toBeUndefined();

    const h2 = createHarness({
      allowedChatIds: [-1001],
      chatAccessRules: { "-1001": { mode: "all" } },
    });
    findRadioButton(
      findSectionByHeader(h2.root, "Group Access")!,
      "All Groups",
    ).click();
    expect(h2.ctx.data.draft.allowedChatIds).toEqual([]);
    expect(h2.ctx.data.draft.chatAccessRules).toEqual({});
    expect(findSectionByHeader(h2.root, "Allowed Groups")).toBeUndefined();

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

  test("switches cleanly between all 3 per-group modes and manages selected users with Global hint", () => {
    const now = Date.now();
    const h = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001, -1002],
      allowedUserIds: [201],
      chatAccessRules: {
        "-1002": { mode: "allowlist", userIds: [202] },
      },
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

    // Default mode is Global Users Only with "1 global user" subtitle and hidden user editor
    let modeSection = findSectionByHeader(h.root, "Group User Access")!;
    expect(
      findRadioButton(modeSection, "Global Users Only").getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    expect(
      findRadioButton(modeSection, "Global Users Only").querySelector(
        ".tg-row-subtitle",
      )?.textContent,
    ).toBe("1 global user");
    expect(
      findSectionByHeader(h.root, "Selected Users in Group"),
    ).toBeUndefined();

    // Switch to All Users in Group -> stores { mode: "all" } while preserving -1002
    findRadioButton(modeSection, "All Users in Group").click();
    expect(h.ctx.data.draft.chatAccessRules).toEqual({
      "-1002": { mode: "allowlist", userIds: [202] },
      "-1001": { mode: "all" },
    });
    expect(
      findSectionByHeader(h.root, "Selected Users in Group"),
    ).toBeUndefined();

    // Switch from All Users to Global + Selected Users -> non-mutating until a user is added
    const updatesBeforePreview = h.updateDraftCalls.length;
    modeSection = findSectionByHeader(h.root, "Group User Access")!;
    findRadioButton(modeSection, "Global + Selected Users").click();
    expect(h.updateDraftCalls.length).toBe(updatesBeforePreview);
    expect(h.ctx.data.draft.chatAccessRules).toEqual({
      "-1002": { mode: "allowlist", userIds: [202] },
      "-1001": { mode: "all" },
    });
    expect(
      findRadioButton(
        findSectionByHeader(h.root, "Group User Access")!,
        "Global + Selected Users",
      ).querySelector(".tg-row-subtitle")?.textContent,
    ).toBe("Not active yet");
    let usersSection = findSectionByHeader(h.root, "Selected Users in Group")!;
    expect(usersSection).toBeDefined();
    expect(findByClass(usersSection, "tg-section-footer")[0]?.textContent).toBe(
      "Add at least 1 user to activate — empty keeps All Users in Group.",
    );

    // Maya has "· Global" hint; Liam does not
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

    // Toggle Liam ON -> stores { mode: "allowlist", userIds: [202] }
    const liamSwitch = findToggleInput(usersSection, "Liam");
    liamSwitch.checked = true;
    liamSwitch.dispatch("change");
    expect(h.ctx.data.draft.chatAccessRules).toEqual({
      "-1002": { mode: "allowlist", userIds: [202] },
      "-1001": { mode: "allowlist", userIds: [202] },
    });
    expect(
      findRadioButton(
        findSectionByHeader(h.root, "Group User Access")!,
        "Global + Selected Users",
      ).querySelector(".tg-row-subtitle")?.textContent,
    ).toBe("1 added");
    expect(
      findByClass(
        findSectionByHeader(h.root, "Selected Users in Group")!,
        "tg-section-footer",
      )[0]?.textContent,
    ).toBe(
      "Listed users and global allowed users can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match.",
    );

    // Manual add user 999
    usersSection = findSectionByHeader(h.root, "Selected Users in Group")!;
    let input = findByClass(usersSection, "tg-inline-input")[0]!;
    input.value = "999";
    input.dispatch("input");
    findByClass(usersSection, "tg-primary-btn-sm")[0]!.click();
    expect(h.ctx.data.draft.chatAccessRules).toEqual({
      "-1002": { mode: "allowlist", userIds: [202] },
      "-1001": { mode: "allowlist", userIds: [202, 999] },
    });

    // Duplicate manual add -> toast
    usersSection = findSectionByHeader(h.root, "Selected Users in Group")!;
    input = findByClass(usersSection, "tg-inline-input")[0]!;
    input.value = "999";
    input.dispatch("input");
    findByClass(usersSection, "tg-primary-btn-sm")[0]!.click();
    expect(h.toasts).toContain("User already in group allowlist");

    // Clear removes -1001 rule cleanly while keeping editor open with global fallback footer
    usersSection = findSectionByHeader(h.root, "Selected Users in Group")!;
    findByClass(usersSection, "tg-text-btn")[0]!.click();
    expect(h.ctx.data.draft.chatAccessRules).toEqual({
      "-1002": { mode: "allowlist", userIds: [202] },
    });
    usersSection = findSectionByHeader(h.root, "Selected Users in Group")!;
    expect(usersSection).toBeDefined();
    expect(findByClass(usersSection, "tg-section-footer")[0]?.textContent).toBe(
      "Add at least 1 user to activate — empty falls back to Global Users Only.",
    );

    // Selecting Global Users Only collapses editor
    findRadioButton(
      findSectionByHeader(h.root, "Group User Access")!,
      "Global Users Only",
    ).click();
    expect(
      findSectionByHeader(h.root, "Selected Users in Group"),
    ).toBeUndefined();

    resetAccessChatScreenState();
  });

  test("shows empty-global subtitle and concise footer when allowedUserIds is empty", () => {
    const h = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001],
      allowedUserIds: [],
      chatAccessRules: {
        "-1001": { mode: "allowlist", userIds: [202] },
      },
    });

    const modeSection = findSectionByHeader(h.root, "Group User Access")!;
    expect(
      findRadioButton(modeSection, "Global Users Only").querySelector(
        ".tg-row-subtitle",
      )?.textContent,
    ).toBe("All users (global list empty)");

    const usersSection = findSectionByHeader(
      h.root,
      "Selected Users in Group",
    )!;
    expect(findByClass(usersSection, "tg-section-footer")[0]?.textContent).toBe(
      "Only listed users can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match.",
    );
  });

  test("Remove Group from Allowlist removes chatId and its chatAccessRules entry atomically and navigates back", () => {
    const h = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001, -1002],
      chatAccessRules: {
        "-1001": { mode: "all" },
        "-1002": { mode: "allowlist", userIds: [202] },
      },
    });

    findActionButton(h.root, "Remove Group from Allowlist").click();
    expect(h.ctx.data.draft.allowedChatIds).toEqual([-1002]);
    expect(h.ctx.data.draft.chatAccessRules).toEqual({
      "-1002": { mode: "allowlist", userIds: [202] },
    });
    expect(h.updateDraftCalls).toEqual([
      { key: "allowedChatIds", value: [-1002], save: "immediate" },
      {
        key: "chatAccessRules",
        value: { "-1002": { mode: "allowlist", userIds: [202] } },
        save: "immediate",
      },
    ]);
    expect(h.navigations).toEqual([{ name: "access" }]);
  });

  test("surfaces chatAccessRules errors in all and global modes", () => {
    const allModeHarness = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001],
      chatAccessRules: { "-1001": { mode: "all" } },
      errors: { chatAccessRules: "Invalid per-group rule." },
    });
    expect(
      findByClass(
        findSectionByHeader(allModeHarness.root, "Group User Access")!,
        "tg-section-footer--error",
      )[0]?.textContent,
    ).toBe("Invalid per-group rule.");

    const globalModeHarness = createHarness({
      chatId: -1001,
      allowedChatIds: [-1001],
      chatAccessRules: {},
      errors: { chatAccessRules: "Invalid per-group rule." },
    });
    expect(
      findByClass(
        findSectionByHeader(globalModeHarness.root, "Group User Access")!,
        "tg-section-footer--error",
      )[0]?.textContent,
    ).toBe("Invalid per-group rule.");
  });

  test("skips guest threads when building known groups in Group Access", () => {
    const h = createHarness({
      allowedChatIds: [-1001],
      threads: [
        makeThread({
          threadKey: "-1001",
          chatId: -1001,
          chatTitle: "Core Engineering",
        }),
        makeThread({
          threadKey: "guest:dm:101:202",
          chatId: 0,
          isGuest: true,
          guestScope: "dm",
          chatTitle: "Alice & Bob",
        }),
        makeThread({
          threadKey: "guest:group:-100555",
          chatId: -100555,
          isGuest: true,
          guestScope: "group",
          chatTitle: "External Guest Group",
        }),
      ],
    });

    const allowedGroups = findSectionByHeader(h.root, "Allowed Groups")!;
    expect(findNavRowsByLabel(allowedGroups, "Core Engineering")).toHaveLength(
      1,
    );
    expect(allowedGroups.textContent).not.toContain("Alice & Bob");
    expect(allowedGroups.textContent).not.toContain("External Guest Group");
  });
});
