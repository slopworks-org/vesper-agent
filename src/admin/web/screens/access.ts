import {
  type ChatUserAccessMode,
  type ChatUserAccessRule,
  resolveChatAccessRule,
} from "../../../access-control.ts";
import type { KnownUserSummary } from "../../../thread-store.ts";
import {
  createActionRow,
  createAddRow,
  createEmptyRow,
  createNavRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import { formatRelativeTime } from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

type FocusTarget = "chat" | "user" | "chat-user";

interface AxisState {
  expanded: boolean;
  manualDraft: string;
  manualError: string | undefined;
}

interface ChatUserScreenState {
  chatId: number | null;
  allowlistExpanded: boolean;
  manualDraft: string;
  manualError: string | undefined;
}

const MAX_ALLOWLIST_ITEMS = 500;

const axisState: Record<"chat" | "user", AxisState> = {
  chat: { expanded: false, manualDraft: "", manualError: undefined },
  user: { expanded: false, manualDraft: "", manualError: undefined },
};

const chatUserState: ChatUserScreenState = {
  chatId: null,
  allowlistExpanded: false,
  manualDraft: "",
  manualError: undefined,
};

let pendingFocusTarget: FocusTarget | null = null;

export function resetAccessChatScreenState(): void {
  chatUserState.chatId = null;
  chatUserState.allowlistExpanded = false;
  chatUserState.manualDraft = "";
  chatUserState.manualError = undefined;
  if (pendingFocusTarget === "chat-user") {
    pendingFocusTarget = null;
  }
}

export function resetAccessScreenState(): void {
  axisState.chat.expanded = false;
  axisState.chat.manualDraft = "";
  axisState.chat.manualError = undefined;
  axisState.user.expanded = false;
  axisState.user.manualDraft = "";
  axisState.user.manualError = undefined;
  resetAccessChatScreenState();
  pendingFocusTarget = null;
}

function toggleAllowlistId(
  ids: readonly number[],
  id: number,
  included: boolean,
): number[] {
  if (included) {
    return ids.includes(id) ? [...ids] : [...ids, id];
  }
  return ids.filter((existing) => existing !== id);
}

function cloneRule(rule: ChatUserAccessRule): ChatUserAccessRule {
  if (rule.mode === "allowlist") {
    return { mode: "allowlist", userIds: [...rule.userIds] };
  }
  return { mode: rule.mode };
}

function withChatAccessRule(
  current: Readonly<Record<string, ChatUserAccessRule>>,
  chatId: number,
  nextRule: ChatUserAccessRule,
): Record<string, ChatUserAccessRule> {
  const next: Record<string, ChatUserAccessRule> = {};
  const targetKey = String(chatId);
  for (const [key, rule] of Object.entries(current)) {
    if (key === targetKey) {
      continue;
    }
    if (rule.mode === "all") {
      next[key] = { mode: "all" };
    } else if (rule.mode === "allowlist" && rule.userIds.length > 0) {
      next[key] = cloneRule(rule);
    }
  }
  if (nextRule.mode === "all") {
    next[targetKey] = { mode: "all" };
  } else if (nextRule.mode === "allowlist" && nextRule.userIds.length > 0) {
    next[targetKey] = cloneRule(nextRule);
  }
  return next;
}

function buildKnownGroupTitles(
  threads: ScreenContext["data"]["threads"],
): Map<number, string | null> {
  const knownChats = new Map<number, string | null>();
  for (const thread of threads) {
    if (thread.isGuest) {
      continue;
    }
    if (!knownChats.has(thread.chatId) || thread.chatTitle) {
      knownChats.set(thread.chatId, thread.chatTitle);
    }
  }
  return knownChats;
}

function parseGroupId(raw: string): { id: number } | { error: string } {
  const parsed = Number(raw);
  if (!/^-\d+$/.test(raw) || parsed >= 0) {
    return { error: "Enter a negative group ID (e.g. -1001234567890)." };
  }
  if (!Number.isSafeInteger(parsed)) {
    return { error: "Group ID is out of safe integer range." };
  }
  return { id: parsed };
}

function parseUserId(raw: string): { id: number } | { error: string } {
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || parsed <= 0) {
    return { error: "Enter a positive user ID (e.g. 123456789)." };
  }
  if (!Number.isSafeInteger(parsed)) {
    return { error: "User ID is out of safe integer range." };
  }
  return { id: parsed };
}

function createAddableGroupRow(options: {
  label: string;
  chatId: number;
  onAdd: () => void;
}): HTMLButtonElement {
  const row = el("button", "tg-row tg-row--interactive");
  row.type = "button";

  const main = el("div", "tg-row-main");
  main.appendChild(el("span", "tg-row-label", options.label));
  main.appendChild(
    el("span", "tg-row-subtitle tg-row-subtitle--mono", String(options.chatId)),
  );
  row.appendChild(main);

  const trailing = el("div", "tg-row-trailing");
  trailing.appendChild(
    el("span", "tg-row-value tg-row-value--accent", "+ Add"),
  );
  row.appendChild(trailing);

  row.addEventListener("click", () => {
    haptics.selection();
    options.onAdd();
  });

  return row;
}

interface UserListEditorOptions {
  focusTarget: "user" | "chat-user";
  manualState: { manualDraft: string; manualError: string | undefined };
  header: string;
  inactiveFooter: string;
  activeFooter: string;
  duplicateToast: string;
  errorMessage: string | undefined;
  selectedIds: readonly number[];
  knownUsers: readonly KnownUserSummary[];
  globalUserIds?: ReadonlySet<number> | undefined;
  onClear: () => void;
  onCommitIds: (nextIds: number[]) => void;
}

function appendUserListEditorSection(
  container: HTMLElement,
  ctx: ScreenContext,
  options: UserListEditorOptions,
): void {
  const { manualState, selectedIds } = options;
  const knownUserMap = new Map<number, KnownUserSummary>();
  for (const user of options.knownUsers) {
    knownUserMap.set(user.userId, user);
  }
  for (const id of selectedIds) {
    if (!knownUserMap.has(id)) {
      knownUserMap.set(id, { userId: id, senderName: null, lastSeenAt: 0 });
    }
  }

  let clearBtn: HTMLButtonElement | undefined;
  if (selectedIds.length > 0) {
    clearBtn = el("button", "tg-text-btn tg-text-btn--destructive", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      haptics.impactLight();
      manualState.manualError = undefined;
      options.onClear();
    });
  }

  const rows: HTMLElement[] = [];
  if (knownUserMap.size > 0) {
    for (const [userId, user] of knownUserMap.entries()) {
      const baseSubtitle =
        user.lastSeenAt > 0
          ? `${userId} · ${formatRelativeTime(user.lastSeenAt)}`
          : String(userId);
      const subtitle = options.globalUserIds?.has(userId)
        ? `${baseSubtitle} · Global`
        : baseSubtitle;

      rows.push(
        createToggleRow({
          label: user.senderName ?? `User ${userId}`,
          subtitle,
          monospaceSubtitle: true,
          checked: selectedIds.includes(userId),
          onChange: (checked) => {
            const next = toggleAllowlistId(selectedIds, userId, checked);
            options.onCommitIds(next);
          },
        }),
      );
    }
  } else {
    rows.push(createEmptyRow("No users seen yet. Add a user ID below."));
  }

  const { row: addWrap, input } = createAddRow({
    value: manualState.manualDraft,
    placeholder: "123456789",
    buttonLabel: "Add",
    ariaLabel: "User ID",
    inputMode: "numeric",
    error: Boolean(manualState.manualError),
    onInput: (value) => {
      manualState.manualDraft = value;
      if (manualState.manualError) {
        manualState.manualError = undefined;
      }
    },
    onSubmit: (value) => {
      const result = parseUserId(value.trim());
      if ("error" in result) {
        manualState.manualError = result.error;
        haptics.error();
        ctx.rerender();
        return;
      }
      if (selectedIds.includes(result.id)) {
        manualState.manualDraft = "";
        manualState.manualError = undefined;
        ctx.rerender();
        ctx.showToast(options.duplicateToast);
        return;
      }
      if (selectedIds.length >= MAX_ALLOWLIST_ITEMS) {
        manualState.manualError = `At most ${MAX_ALLOWLIST_ITEMS} allowed user IDs are supported.`;
        haptics.error();
        ctx.rerender();
        return;
      }
      manualState.manualDraft = "";
      manualState.manualError = undefined;
      haptics.selection();
      options.onCommitIds([...selectedIds, result.id]);
    },
  });
  rows.push(addWrap);

  if (pendingFocusTarget === options.focusTarget) {
    pendingFocusTarget = null;
    queueMicrotask(() => {
      input.focus();
    });
  }

  const errorFooter = manualState.manualError ?? options.errorMessage;
  const footer =
    selectedIds.length === 0 ? options.inactiveFooter : options.activeFooter;

  container.appendChild(
    createSection({
      header: options.header,
      headerAction: clearBtn,
      rows,
      errorFooter,
      footer,
    }),
  );
}

function formatGroupRuleSummary(
  draft: ScreenContext["data"]["draft"],
  chatId: number,
): { label: string; tone: "default" | "accent" } {
  const rule = resolveChatAccessRule(draft, chatId);
  const hasGlobalUsers = draft.allowedUserIds.length > 0;
  if (rule.mode === "all") {
    return { label: "All users", tone: "default" };
  }
  if (rule.mode === "allowlist") {
    const count = rule.userIds.length;
    return {
      label: hasGlobalUsers
        ? `Global + ${count}`
        : count === 1
          ? "1 user"
          : `${count} users`,
      tone: "accent",
    };
  }
  return {
    label: hasGlobalUsers ? "Global only" : "Global (all)",
    tone: "default",
  };
}

function appendGroupAllowlistSection(
  container: HTMLElement,
  ctx: ScreenContext,
): void {
  const { draft, threads } = ctx.data;
  const state = axisState.chat;
  const allowedChatIds = draft.allowedChatIds;
  const allowlistMode = allowedChatIds.length > 0 || state.expanded;
  const knownGroupTitles = buildKnownGroupTitles(threads);

  const allowlistSubtitle = !allowlistMode
    ? undefined
    : allowedChatIds.length > 0
      ? `${allowedChatIds.length} allowed`
      : "Not active yet";

  container.appendChild(
    createSection({
      header: "Group Access",
      rows: [
        createRadioRow({
          label: "All Groups",
          selected: !allowlistMode,
          onSelect: () => {
            state.expanded = false;
            state.manualError = undefined;
            if (
              allowedChatIds.length > 0 ||
              Object.keys(draft.chatAccessRules).length > 0
            ) {
              ctx.updateDraftBatch(
                { allowedChatIds: [], chatAccessRules: {} },
                { rerender: true },
              );
            } else if (allowlistMode) {
              ctx.rerender();
            }
          },
        }),
        createRadioRow({
          label: "Allowlist Only",
          subtitle: allowlistSubtitle,
          selected: allowlistMode,
          onSelect: () => {
            if (!allowlistMode) {
              state.expanded = true;
              state.manualError = undefined;
              if (knownGroupTitles.size === 0 && allowedChatIds.length === 0) {
                pendingFocusTarget = "chat";
              }
              ctx.rerender();
            }
          },
        }),
      ],
    }),
  );

  if (!allowlistMode) {
    return;
  }

  let clearBtn: HTMLButtonElement | undefined;
  if (allowedChatIds.length > 0) {
    clearBtn = el("button", "tg-text-btn tg-text-btn--destructive", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      haptics.impactLight();
      state.expanded = true;
      state.manualError = undefined;
      ctx.updateDraftBatch(
        { allowedChatIds: [], chatAccessRules: {} },
        { rerender: true },
      );
    });
  }

  const rows: HTMLElement[] = [];

  for (const chatId of allowedChatIds) {
    const title = knownGroupTitles.get(chatId) ?? null;
    const summary = formatGroupRuleSummary(draft, chatId);

    rows.push(
      createNavRow({
        label: title ?? `Group ${chatId}`,
        subtitle: String(chatId),
        monospaceSubtitle: true,
        value: summary.label,
        valueTone: summary.tone,
        onClick: () => ctx.navigate({ name: "access-chat", chatId }),
      }),
    );
  }

  const allowedSet = new Set(allowedChatIds);
  for (const [chatId, title] of knownGroupTitles.entries()) {
    if (allowedSet.has(chatId)) {
      continue;
    }
    rows.push(
      createAddableGroupRow({
        label: title ?? `Group ${chatId}`,
        chatId,
        onAdd: () => {
          if (allowedChatIds.length >= MAX_ALLOWLIST_ITEMS) {
            state.manualError = `At most ${MAX_ALLOWLIST_ITEMS} allowed chat IDs are supported.`;
            haptics.error();
            ctx.rerender();
            return;
          }
          state.manualError = undefined;
          ctx.updateDraft("allowedChatIds", [...allowedChatIds, chatId], {
            rerender: true,
          });
        },
      }),
    );
  }

  if (rows.length === 0) {
    rows.push(createEmptyRow("No groups seen yet. Add a group ID below."));
  }

  const { row: addWrap, input } = createAddRow({
    value: state.manualDraft,
    placeholder: "-1001234567890",
    buttonLabel: "Add",
    ariaLabel: "Group ID",
    inputMode: "text",
    error: Boolean(state.manualError),
    onInput: (value) => {
      state.manualDraft = value;
      if (state.manualError) {
        state.manualError = undefined;
      }
    },
    onSubmit: (value) => {
      const result = parseGroupId(value.trim());
      if ("error" in result) {
        state.manualError = result.error;
        haptics.error();
        ctx.rerender();
        return;
      }
      if (allowedChatIds.includes(result.id)) {
        state.manualDraft = "";
        state.manualError = undefined;
        ctx.rerender();
        ctx.showToast("Group already in allowlist");
        return;
      }
      if (allowedChatIds.length >= MAX_ALLOWLIST_ITEMS) {
        state.manualError = `At most ${MAX_ALLOWLIST_ITEMS} allowed chat IDs are supported.`;
        haptics.error();
        ctx.rerender();
        return;
      }
      state.manualDraft = "";
      state.manualError = undefined;
      haptics.selection();
      ctx.updateDraft("allowedChatIds", [...allowedChatIds, result.id], {
        rerender: true,
      });
    },
  });
  rows.push(addWrap);

  if (pendingFocusTarget === "chat") {
    pendingFocusTarget = null;
    queueMicrotask(() => {
      input.focus();
    });
  }

  const errorFooter =
    state.manualError ??
    ctx.errors.allowedChatIds ??
    ctx.errors.chatAccessRules;
  const footer =
    allowedChatIds.length === 0
      ? "Add at least 1 group to activate — empty allows all groups."
      : "Bot only reads and replies in listed groups. Tap a group to choose who can trigger replies inside it.";

  container.appendChild(
    createSection({
      header: "Allowed Groups",
      headerAction: clearBtn,
      rows,
      errorFooter,
      footer,
    }),
  );
}

function appendGlobalUserAccessSection(
  container: HTMLElement,
  ctx: ScreenContext,
): void {
  const { draft, knownUsers } = ctx.data;
  const state = axisState.user;
  const selectedIds = draft.allowedUserIds;
  const allowlistMode = selectedIds.length > 0 || state.expanded;

  const allowlistSubtitle = !allowlistMode
    ? undefined
    : selectedIds.length > 0
      ? `${selectedIds.length} allowed`
      : "Not active yet";

  container.appendChild(
    createSection({
      header: "Global User Access",
      rows: [
        createRadioRow({
          label: "All Users",
          selected: !allowlistMode,
          onSelect: () => {
            state.expanded = false;
            state.manualError = undefined;
            if (selectedIds.length > 0) {
              ctx.updateDraft("allowedUserIds", [], { rerender: true });
            } else if (allowlistMode) {
              ctx.rerender();
            }
          },
        }),
        createRadioRow({
          label: "Allowlist Only",
          subtitle: allowlistSubtitle,
          selected: allowlistMode,
          onSelect: () => {
            if (!allowlistMode) {
              state.expanded = true;
              state.manualError = undefined;
              if (knownUsers.length === 0 && selectedIds.length === 0) {
                pendingFocusTarget = "user";
              }
              ctx.rerender();
            }
          },
        }),
      ],
    }),
  );

  if (!allowlistMode) {
    return;
  }

  const userInactiveFooter =
    draft.allowedChatIds.length > 0
      ? "Add at least 1 user to activate — empty allows all users in groups using Global Only."
      : "Add at least 1 user to activate — empty allows all users.";

  appendUserListEditorSection(container, ctx, {
    focusTarget: "user",
    manualState: state,
    header: "Allowed Users",
    inactiveFooter: userInactiveFooter,
    activeFooter:
      "Applies to allowed groups using Global Only or Global + Selected Users; groups set to All Users still allow everyone. All messages in allowed groups still enter context; anonymous admins and channel posts can't match.",
    duplicateToast: "User already in allowlist",
    errorMessage: ctx.errors.allowedUserIds,
    selectedIds,
    knownUsers,
    onClear: () => {
      state.expanded = true;
      ctx.updateDraft("allowedUserIds", [], { rerender: true });
    },
    onCommitIds: (nextIds) => {
      if (nextIds.length === 0) {
        state.expanded = true;
      }
      ctx.updateDraft("allowedUserIds", nextIds, { rerender: true });
    },
  });
}

export function renderAccessScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");

  container.appendChild(el("div", "tg-subscreen-heading", "Access Control"));

  appendGroupAllowlistSection(container, ctx);
  appendGlobalUserAccessSection(container, ctx);

  return container;
}

export function renderAccessChatScreen(
  ctx: ScreenContext,
  chatId: number,
): HTMLElement {
  if (chatUserState.chatId !== chatId) {
    chatUserState.chatId = chatId;
    chatUserState.allowlistExpanded = false;
    chatUserState.manualDraft = "";
    chatUserState.manualError = undefined;
  }

  const container = el("div", "screen-inner");
  const { draft, threads, knownUsers } = ctx.data;
  const knownGroupTitles = buildKnownGroupTitles(threads);
  const title = knownGroupTitles.get(chatId) ?? `Group ${chatId}`;

  const headingWrap = el("div", "tg-subscreen-heading-wrap");
  headingWrap.appendChild(el("div", "tg-subscreen-heading", title));
  headingWrap.appendChild(el("div", "tg-subscreen-subtitle", String(chatId)));
  container.appendChild(headingWrap);

  if (!draft.allowedChatIds.includes(chatId)) {
    const empty = el("div", "tg-empty-inline");
    empty.appendChild(el("h3", "tg-state-title", "Group Not in Allowlist"));
    empty.appendChild(
      el(
        "p",
        "tg-state-desc",
        "Add this group to Allowed Groups to configure per-group user access.",
      ),
    );
    container.appendChild(empty);

    container.appendChild(
      createSection({
        rows: [
          createActionRow({
            label: "Add Group to Allowlist",
            tone: "accent",
            onClick: () => {
              if (draft.allowedChatIds.length >= MAX_ALLOWLIST_ITEMS) {
                haptics.error();
                ctx.showToast(
                  `At most ${MAX_ALLOWLIST_ITEMS} allowed chat IDs are supported.`,
                );
                return;
              }
              haptics.selection();
              ctx.updateDraft(
                "allowedChatIds",
                [...draft.allowedChatIds, chatId],
                { rerender: true },
              );
            },
          }),
          createActionRow({
            label: "Back to Access Control",
            tone: "accent",
            onClick: () => {
              haptics.impactLight();
              ctx.navigate({ name: "access" });
            },
          }),
        ],
      }),
    );
    return container;
  }

  const effectiveRule = resolveChatAccessRule(draft, chatId);
  const selectedMode: ChatUserAccessMode = chatUserState.allowlistExpanded
    ? "allowlist"
    : effectiveRule.mode;
  const chatUserIds =
    effectiveRule.mode === "allowlist" ? effectiveRule.userIds : [];
  const globalCount = draft.allowedUserIds.length;
  const globalSubtitle =
    globalCount > 0
      ? `${globalCount} global ${globalCount === 1 ? "user" : "users"}`
      : "All users (global list empty)";
  const allowlistSubtitle =
    selectedMode !== "allowlist"
      ? undefined
      : chatUserIds.length > 0
        ? `${chatUserIds.length} added`
        : "Not active yet";

  container.appendChild(
    createSection({
      header: "Group User Access",
      rows: [
        createRadioRow({
          label: "All Users in Group",
          subtitle: "Anyone in this group",
          selected: selectedMode === "all",
          onSelect: () => {
            chatUserState.allowlistExpanded = false;
            chatUserState.manualError = undefined;
            if (effectiveRule.mode !== "all") {
              ctx.updateDraft(
                "chatAccessRules",
                withChatAccessRule(draft.chatAccessRules, chatId, {
                  mode: "all",
                }),
                { rerender: true },
              );
            } else if (selectedMode !== "all") {
              ctx.rerender();
            }
          },
        }),
        createRadioRow({
          label: "Global Users Only",
          subtitle: globalSubtitle,
          selected: selectedMode === "global",
          onSelect: () => {
            chatUserState.allowlistExpanded = false;
            chatUserState.manualError = undefined;
            if (effectiveRule.mode !== "global") {
              ctx.updateDraft(
                "chatAccessRules",
                withChatAccessRule(draft.chatAccessRules, chatId, {
                  mode: "global",
                }),
                { rerender: true },
              );
            } else if (selectedMode !== "global") {
              ctx.rerender();
            }
          },
        }),
        createRadioRow({
          label: "Global + Selected Users",
          subtitle: allowlistSubtitle,
          selected: selectedMode === "allowlist",
          onSelect: () => {
            if (selectedMode !== "allowlist") {
              chatUserState.allowlistExpanded = true;
              chatUserState.manualError = undefined;
              if (knownUsers.length === 0 && chatUserIds.length === 0) {
                pendingFocusTarget = "chat-user";
              }
              ctx.rerender();
            }
          },
        }),
      ],
      errorFooter:
        selectedMode !== "allowlist" ? ctx.errors.chatAccessRules : undefined,
    }),
  );

  if (selectedMode === "allowlist") {
    const globalUserIds = new Set(draft.allowedUserIds);
    const inactiveFooter =
      effectiveRule.mode === "all"
        ? "Add at least 1 user to activate — empty keeps All Users in Group."
        : "Add at least 1 user to activate — empty falls back to Global Users Only.";
    const activeFooter =
      globalCount > 0
        ? "Listed users and global allowed users can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match."
        : "Only listed users can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match.";

    appendUserListEditorSection(container, ctx, {
      focusTarget: "chat-user",
      manualState: chatUserState,
      header: "Selected Users in Group",
      inactiveFooter,
      activeFooter,
      duplicateToast: "User already in group allowlist",
      errorMessage: ctx.errors.chatAccessRules,
      selectedIds: chatUserIds,
      knownUsers,
      globalUserIds,
      onClear: () => {
        chatUserState.allowlistExpanded = true;
        ctx.updateDraft(
          "chatAccessRules",
          withChatAccessRule(draft.chatAccessRules, chatId, {
            mode: "global",
          }),
          { rerender: true },
        );
      },
      onCommitIds: (nextIds) => {
        if (nextIds.length === 0) {
          chatUserState.allowlistExpanded = true;
        }
        ctx.updateDraft(
          "chatAccessRules",
          withChatAccessRule(
            draft.chatAccessRules,
            chatId,
            nextIds.length > 0
              ? { mode: "allowlist", userIds: nextIds }
              : { mode: "global" },
          ),
          { rerender: true },
        );
      },
    });
  }

  container.appendChild(
    createSection({
      rows: [
        createActionRow({
          label: "Remove Group from Allowlist",
          tone: "destructive",
          onClick: () => {
            haptics.impactLight();
            const nextChatIds = draft.allowedChatIds.filter(
              (existing) => existing !== chatId,
            );
            const nextChatRules = withChatAccessRule(
              draft.chatAccessRules,
              chatId,
              { mode: "global" },
            );
            if (nextChatIds.length === 0) {
              axisState.chat.expanded = true;
            }
            resetAccessChatScreenState();
            ctx.updateDraftBatch(
              {
                allowedChatIds: nextChatIds,
                chatAccessRules: nextChatRules,
              },
              { save: "immediate" },
            );
            ctx.navigate({ name: "access" });
          },
        }),
      ],
    }),
  );

  return container;
}
