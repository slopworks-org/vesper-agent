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

interface ChatUserScreenState extends AxisState {
  chatId: number | null;
}

const MAX_ALLOWLIST_ITEMS = 500;

const axisState: Record<"chat" | "user", AxisState> = {
  chat: { expanded: false, manualDraft: "", manualError: undefined },
  user: { expanded: false, manualDraft: "", manualError: undefined },
};

const chatUserState: ChatUserScreenState = {
  chatId: null,
  expanded: false,
  manualDraft: "",
  manualError: undefined,
};

let pendingFocusTarget: FocusTarget | null = null;

export function resetAccessChatScreenState(): void {
  chatUserState.chatId = null;
  chatUserState.expanded = false;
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

function withChatUserList(
  current: Readonly<Record<string, readonly number[]>>,
  chatId: number,
  nextUsers: readonly number[],
): Record<string, number[]> {
  const next: Record<string, number[]> = {};
  const targetKey = String(chatId);
  for (const [key, users] of Object.entries(current)) {
    if (key !== targetKey && users.length > 0) {
      next[key] = [...users];
    }
  }
  if (nextUsers.length > 0) {
    next[targetKey] = [...nextUsers];
  }
  return next;
}

function buildKnownGroupTitles(
  threads: ScreenContext["data"]["threads"],
): Map<number, string | null> {
  const knownChats = new Map<number, string | null>();
  for (const thread of threads) {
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

interface UserAllowlistSectionOptions {
  focusTarget: "user" | "chat-user";
  state: AxisState;
  modeHeader: string;
  allowlistHeader: string;
  inactiveFooter: string;
  activeFooter: string;
  duplicateToast: string;
  errorMessage: string | undefined;
  selectedIds: readonly number[];
  knownUsers: readonly KnownUserSummary[];
  globalUserIds?: ReadonlySet<number> | undefined;
  onCommitIds: (nextIds: number[]) => void;
}

function appendUserAllowlistSection(
  container: HTMLElement,
  ctx: ScreenContext,
  options: UserAllowlistSectionOptions,
): void {
  const { state, selectedIds } = options;
  const allowlistMode = selectedIds.length > 0 || state.expanded;

  const knownUserMap = new Map<number, KnownUserSummary>();
  for (const user of options.knownUsers) {
    knownUserMap.set(user.userId, user);
  }
  for (const id of selectedIds) {
    if (!knownUserMap.has(id)) {
      knownUserMap.set(id, { userId: id, senderName: null, lastSeenAt: 0 });
    }
  }

  const allowlistSubtitle = !allowlistMode
    ? undefined
    : selectedIds.length > 0
      ? `${selectedIds.length} allowed`
      : "Not active yet";

  container.appendChild(
    createSection({
      header: options.modeHeader,
      rows: [
        createRadioRow({
          label: "All Users",
          selected: !allowlistMode,
          onSelect: () => {
            state.expanded = false;
            state.manualError = undefined;
            if (selectedIds.length > 0) {
              options.onCommitIds([]);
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
              if (knownUserMap.size === 0) {
                pendingFocusTarget = options.focusTarget;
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
  if (selectedIds.length > 0) {
    clearBtn = el("button", "tg-text-btn tg-text-btn--destructive", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      haptics.impactLight();
      state.expanded = true;
      state.manualError = undefined;
      options.onCommitIds([]);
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
            if (next.length === 0) {
              state.expanded = true;
            }
            options.onCommitIds(next);
          },
        }),
      );
    }
  } else {
    rows.push(createEmptyRow("No users seen yet. Add a user ID below."));
  }

  const { row: addWrap, input } = createAddRow({
    value: state.manualDraft,
    placeholder: "123456789",
    buttonLabel: "Add",
    ariaLabel: "User ID",
    inputMode: "numeric",
    error: Boolean(state.manualError),
    onInput: (value) => {
      state.manualDraft = value;
      if (state.manualError) {
        state.manualError = undefined;
      }
    },
    onSubmit: (value) => {
      const result = parseUserId(value.trim());
      if ("error" in result) {
        state.manualError = result.error;
        haptics.error();
        ctx.rerender();
        return;
      }
      if (selectedIds.includes(result.id)) {
        state.manualDraft = "";
        state.manualError = undefined;
        ctx.rerender();
        ctx.showToast(options.duplicateToast);
        return;
      }
      if (selectedIds.length >= MAX_ALLOWLIST_ITEMS) {
        state.manualError = `At most ${MAX_ALLOWLIST_ITEMS} allowed user IDs are supported.`;
        haptics.error();
        ctx.rerender();
        return;
      }
      state.manualDraft = "";
      state.manualError = undefined;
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

  const errorFooter = state.manualError ?? options.errorMessage;
  const footer =
    selectedIds.length === 0 ? options.inactiveFooter : options.activeFooter;

  container.appendChild(
    createSection({
      header: options.allowlistHeader,
      headerAction: clearBtn,
      rows,
      errorFooter,
      footer,
    }),
  );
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
              Object.keys(draft.allowedChatUsers).length > 0
            ) {
              ctx.updateDraftBatch(
                { allowedChatIds: [], allowedChatUsers: {} },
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
        { allowedChatIds: [], allowedChatUsers: {} },
        { rerender: true },
      );
    });
  }

  const rows: HTMLElement[] = [];

  for (const chatId of allowedChatIds) {
    const title = knownGroupTitles.get(chatId) ?? null;
    const perChatUsers = draft.allowedChatUsers[String(chatId)] ?? [];
    const userSummary =
      perChatUsers.length === 0
        ? "All users"
        : perChatUsers.length === 1
          ? "1 user"
          : `${perChatUsers.length} users`;

    rows.push(
      createNavRow({
        label: title ?? `Group ${chatId}`,
        subtitle: String(chatId),
        monospaceSubtitle: true,
        value: userSummary,
        valueTone: perChatUsers.length > 0 ? "accent" : "default",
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
    ctx.errors.allowedChatUsers;
  const groupInactiveFooter =
    draft.allowedUserIds.length > 0
      ? "Add at least 1 group to activate — empty leaves only Global Users active."
      : "Add at least 1 group to activate — empty allows all.";
  const footer =
    allowedChatIds.length === 0
      ? groupInactiveFooter
      : "Tap a group to restrict which users can trigger replies inside it.";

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

export function renderAccessScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft, knownUsers } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "Access Control"));

  appendGroupAllowlistSection(container, ctx);

  const userInactiveFooter =
    draft.allowedChatIds.length > 0
      ? "Add at least 1 user to activate — empty leaves only Allowed Groups active."
      : "Add at least 1 user to activate — empty allows all.";

  appendUserAllowlistSection(container, ctx, {
    focusTarget: "user",
    state: axisState.user,
    modeHeader: "Global User Access",
    allowlistHeader: "Allowed Users",
    inactiveFooter: userInactiveFooter,
    activeFooter:
      "Listed users can trigger replies in any group, even outside Allowed Groups. All group messages still enter context; anonymous admins and channel posts can't match.",
    duplicateToast: "User already in allowlist",
    errorMessage: ctx.errors.allowedUserIds,
    selectedIds: draft.allowedUserIds,
    knownUsers,
    onCommitIds: (nextIds) => {
      ctx.updateDraft("allowedUserIds", nextIds, { rerender: true });
    },
  });

  return container;
}

export function renderAccessChatScreen(
  ctx: ScreenContext,
  chatId: number,
): HTMLElement {
  if (chatUserState.chatId !== chatId) {
    chatUserState.chatId = chatId;
    chatUserState.expanded = false;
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
        "Add this group to Allowed Groups to configure per-group user restrictions.",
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

  const chatKey = String(chatId);
  const chatUserIds = draft.allowedChatUsers[chatKey] ?? [];
  const globalUserIds = new Set(draft.allowedUserIds);
  const chatUserActiveFooter =
    draft.allowedUserIds.length > 0
      ? "Only listed users (and global allowed users) can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match."
      : "Only listed users can trigger replies in this group. All group messages still enter context; anonymous admins and channel posts can't match.";

  appendUserAllowlistSection(container, ctx, {
    focusTarget: "chat-user",
    state: chatUserState,
    modeHeader: "Group User Access",
    allowlistHeader: "Allowed Users in Group",
    inactiveFooter:
      "Add at least 1 user to activate — empty allows all users in this group.",
    activeFooter: chatUserActiveFooter,
    duplicateToast: "User already in group allowlist",
    errorMessage: ctx.errors.allowedChatUsers,
    selectedIds: chatUserIds,
    knownUsers,
    globalUserIds,
    onCommitIds: (nextIds) => {
      ctx.updateDraft(
        "allowedChatUsers",
        withChatUserList(draft.allowedChatUsers, chatId, nextIds),
        { rerender: true },
      );
    },
  });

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
            const nextChatUsers = withChatUserList(
              draft.allowedChatUsers,
              chatId,
              [],
            );
            if (nextChatIds.length === 0) {
              axisState.chat.expanded = true;
            }
            resetAccessChatScreenState();
            ctx.updateDraftBatch(
              {
                allowedChatIds: nextChatIds,
                allowedChatUsers: nextChatUsers,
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
