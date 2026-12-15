import type { KnownUserSummary } from "../../../thread-store.ts";
import {
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import { formatRelativeTime } from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

type AccessAxis = "chat" | "user";

interface AxisState {
  expanded: boolean;
  manualDraft: string;
  manualError: string | undefined;
}

const MAX_ALLOWLIST_ITEMS = 500;

const axisState: Record<AccessAxis, AxisState> = {
  chat: { expanded: false, manualDraft: "", manualError: undefined },
  user: { expanded: false, manualDraft: "", manualError: undefined },
};

let pendingFocusAxis: AccessAxis | null = null;

export function resetAccessScreenState(): void {
  axisState.chat.expanded = false;
  axisState.chat.manualDraft = "";
  axisState.chat.manualError = undefined;
  axisState.user.expanded = false;
  axisState.user.manualDraft = "";
  axisState.user.manualError = undefined;
  pendingFocusAxis = null;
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

interface KnownAllowlistItem {
  id: number;
  label: string;
  subtitle: string;
}

interface AccessAxisConfig {
  axis: AccessAxis;
  settingsKey: "allowedChatIds" | "allowedUserIds";
  modeHeader: string;
  allLabel: string;
  allowlistHeader: string;
  emptyText: string;
  inactiveFooter: string;
  activeFooter: string | undefined;
  placeholder: string;
  inputMode: "text" | "numeric";
  inputAriaLabel: string;
  duplicateToast: string;
  maxLimitError: string;
  knownItems: readonly KnownAllowlistItem[];
  parseAndValidate: (raw: string) => { id: number } | { error: string };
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

function appendAccessAxis(
  container: HTMLElement,
  ctx: ScreenContext,
  config: AccessAxisConfig,
): void {
  const state = axisState[config.axis];
  const draftIds = ctx.data.draft[config.settingsKey];
  const allowlistMode = draftIds.length > 0 || state.expanded;

  // Mode selection card (compact, no footer)
  const allowlistSubtitle = !allowlistMode
    ? undefined
    : draftIds.length > 0
      ? `${draftIds.length} allowed`
      : "Not active yet";

  container.appendChild(
    createSection({
      header: config.modeHeader,
      rows: [
        createRadioRow({
          label: config.allLabel,
          selected: !allowlistMode,
          onSelect: () => {
            state.expanded = false;
            state.manualError = undefined;
            if (draftIds.length > 0) {
              ctx.updateDraft(config.settingsKey, [], { rerender: true });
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
              if (config.knownItems.length === 0) {
                pendingFocusAxis = config.axis;
              }
              ctx.rerender();
            }
          },
        }),
      ],
    }),
  );

  // Progressive disclosure: hide allowlist editor until Allowlist Only is active
  if (!allowlistMode) {
    return;
  }

  let clearBtn: HTMLButtonElement | undefined;
  if (draftIds.length > 0) {
    clearBtn = el("button", "tg-text-btn tg-text-btn--destructive", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      haptics.impactLight();
      state.expanded = true;
      state.manualError = undefined;
      ctx.updateDraft(config.settingsKey, [], { rerender: true });
    });
  }

  const rows: HTMLElement[] = [];

  if (config.knownItems.length > 0) {
    for (const item of config.knownItems) {
      rows.push(
        createToggleRow({
          label: item.label,
          subtitle: item.subtitle,
          monospaceSubtitle: true,
          checked: draftIds.includes(item.id),
          onChange: (checked) => {
            const next = toggleAllowlistId(draftIds, item.id, checked);
            if (next.length === 0) {
              state.expanded = true;
            }
            ctx.updateDraft(config.settingsKey, next, { rerender: true });
          },
        }),
      );
    }
  } else {
    const emptyRow = el("div", "tg-row tg-row--empty");
    emptyRow.appendChild(el("span", "tg-row-subtitle", config.emptyText));
    rows.push(emptyRow);
  }

  const addWrap = el("div", "tg-row tg-add-row");
  const input = el(
    "input",
    `tg-inline-input tg-inline-input--left tg-inline-input--mono${
      state.manualError ? " tg-inline-input--error" : ""
    }`,
  );
  input.type = "text";
  input.inputMode = config.inputMode;
  input.placeholder = config.placeholder;
  input.value = state.manualDraft;
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", config.inputAriaLabel);

  const addBtn = el("button", "tg-primary-btn-sm", "Add");
  addBtn.type = "button";

  const handleSubmit = (): void => {
    const raw = input.value.trim();
    const result = config.parseAndValidate(raw);
    if ("error" in result) {
      state.manualError = result.error;
      haptics.error();
      ctx.rerender();
      return;
    }
    if (draftIds.includes(result.id)) {
      state.manualDraft = "";
      state.manualError = undefined;
      ctx.rerender();
      ctx.showToast(config.duplicateToast);
      return;
    }
    if (draftIds.length >= MAX_ALLOWLIST_ITEMS) {
      state.manualError = config.maxLimitError;
      haptics.error();
      ctx.rerender();
      return;
    }
    state.manualDraft = "";
    state.manualError = undefined;
    haptics.selection();
    ctx.updateDraft(config.settingsKey, [...draftIds, result.id], {
      rerender: true,
    });
  };

  input.addEventListener("input", () => {
    state.manualDraft = input.value;
    if (state.manualError) {
      state.manualError = undefined;
    }
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      handleSubmit();
    }
  });
  addBtn.addEventListener("click", handleSubmit);
  addWrap.append(input, addBtn);
  rows.push(addWrap);

  if (pendingFocusAxis === config.axis) {
    pendingFocusAxis = null;
    queueMicrotask(() => {
      input.focus();
    });
  }

  const errorFooter = state.manualError ?? ctx.errors[config.settingsKey];
  const footer =
    draftIds.length === 0 ? config.inactiveFooter : config.activeFooter;

  container.appendChild(
    createSection({
      header: config.allowlistHeader,
      headerAction: clearBtn,
      rows,
      errorFooter,
      footer,
    }),
  );
}

export function renderAccessScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft, threads, knownUsers } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "Access Control"));

  // Deduplicate known groups from threads merged with manually added IDs
  const knownChats = new Map<number, string | null>();
  for (const thread of threads) {
    if (!knownChats.has(thread.chatId) || thread.chatTitle) {
      knownChats.set(thread.chatId, thread.chatTitle);
    }
  }
  for (const id of draft.allowedChatIds) {
    if (!knownChats.has(id)) {
      knownChats.set(id, null);
    }
  }

  const chatItems: KnownAllowlistItem[] = [];
  for (const [chatId, title] of knownChats.entries()) {
    chatItems.push({
      id: chatId,
      label: title ?? `Group ${chatId}`,
      subtitle: String(chatId),
    });
  }

  appendAccessAxis(container, ctx, {
    axis: "chat",
    settingsKey: "allowedChatIds",
    modeHeader: "Group Access",
    allLabel: "All Groups",
    allowlistHeader: "Allowed Groups",
    emptyText: "No groups seen yet. Add a group ID below.",
    inactiveFooter: "Add at least 1 group to activate — empty allows all.",
    activeFooter: undefined,
    placeholder: "-1001234567890",
    inputMode: "text",
    inputAriaLabel: "Group ID",
    duplicateToast: "Group already in allowlist",
    maxLimitError: `At most ${MAX_ALLOWLIST_ITEMS} allowed chat IDs are supported.`,
    knownItems: chatItems,
    parseAndValidate: parseGroupId,
  });

  // Deduplicate known users from stored chat events merged with manually added IDs
  const knownUserMap = new Map<number, KnownUserSummary>();
  for (const user of knownUsers) {
    knownUserMap.set(user.userId, user);
  }
  for (const id of draft.allowedUserIds) {
    if (!knownUserMap.has(id)) {
      knownUserMap.set(id, { userId: id, senderName: null, lastSeenAt: 0 });
    }
  }

  const userItems: KnownAllowlistItem[] = [];
  for (const [userId, user] of knownUserMap.entries()) {
    userItems.push({
      id: userId,
      label: user.senderName ?? `User ${userId}`,
      subtitle:
        user.lastSeenAt > 0
          ? `${userId} · ${formatRelativeTime(user.lastSeenAt)}`
          : String(userId),
    });
  }

  appendAccessAxis(container, ctx, {
    axis: "user",
    settingsKey: "allowedUserIds",
    modeHeader: "User Access",
    allLabel: "All Users",
    allowlistHeader: "Allowed Users",
    emptyText: "No users seen yet. Add a user ID below.",
    inactiveFooter: "Add at least 1 user to activate — empty allows all.",
    activeFooter:
      "All group messages still enter context; only listed users can trigger replies. Anonymous admins and channel posts can't match.",
    placeholder: "123456789",
    inputMode: "numeric",
    inputAriaLabel: "User ID",
    duplicateToast: "User already in allowlist",
    maxLimitError: `At most ${MAX_ALLOWLIST_ITEMS} allowed user IDs are supported.`,
    knownItems: userItems,
    parseAndValidate: parseUserId,
  });

  return container;
}
