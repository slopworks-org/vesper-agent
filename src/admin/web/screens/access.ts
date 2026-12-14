import type { KnownUserSummary } from "../../../thread-store.ts";
import {
  createActionRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import { formatRelativeTime } from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

let manualChatIdDraft = "";
let manualChatInputError: string | undefined;
let manualUserIdDraft = "";
let manualUserInputError: string | undefined;

export function resetAccessScreenState(): void {
  manualChatIdDraft = "";
  manualChatInputError = undefined;
  manualUserIdDraft = "";
  manualUserInputError = undefined;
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

function createManualIdSection(options: {
  header: string;
  placeholder: string;
  inputMode: "text" | "numeric";
  draftValue: string;
  errorFooter: string | undefined;
  footer: string;
  onInput: (value: string) => void;
  onSubmit: (raw: string) => void;
}): HTMLElement {
  const addWrap = el("div", "tg-add-row");
  const input = el(
    "input",
    "tg-inline-input tg-inline-input--left tg-inline-input--mono",
  );
  input.type = "text";
  input.inputMode = options.inputMode;
  input.placeholder = options.placeholder;
  input.value = options.draftValue;

  const addBtn = el("button", "tg-primary-btn-sm", "Add");
  addBtn.type = "button";

  const handleSubmit = (): void => {
    options.onSubmit(input.value);
  };

  input.addEventListener("input", () => {
    options.onInput(input.value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      handleSubmit();
    }
  });
  addBtn.addEventListener("click", handleSubmit);
  addWrap.append(input, addBtn);

  return createSection({
    header: options.header,
    rows: [addWrap],
    errorFooter: options.errorFooter,
    footer: options.footer,
  });
}

export function renderAccessScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft, threads, knownUsers } = ctx.data;
  const chatAllowlistActive = draft.allowedChatIds.length > 0;
  const userAllowlistActive = draft.allowedUserIds.length > 0;

  container.appendChild(el("div", "tg-subscreen-heading", "Access Control"));

  // Group Access mode
  container.appendChild(
    createSection({
      header: "Group Access",
      rows: [
        createRadioRow({
          label: "All Groups",
          subtitle: "Respond in any group chat where the bot is added",
          selected: !chatAllowlistActive,
          onSelect: () => {
            if (chatAllowlistActive) {
              ctx.updateDraft("allowedChatIds", [], { rerender: true });
            }
          },
        }),
        createRadioRow({
          label: "Allowlist Only",
          subtitle: chatAllowlistActive
            ? `Restricted to ${draft.allowedChatIds.length} ${draft.allowedChatIds.length === 1 ? "group" : "groups"}`
            : "Add at least one group below to restrict access",
          selected: chatAllowlistActive,
          onSelect: () => {
            if (!chatAllowlistActive && threads.length > 0) {
              const uniqueChats = [
                ...new Set(threads.map((t) => t.chatId)),
              ].slice(0, 500);
              ctx.updateDraft("allowedChatIds", uniqueChats, {
                rerender: true,
              });
            }
          },
        }),
      ],
      footer:
        "Messages and edits from unlisted groups are silently ignored and never stored.",
    }),
  );

  // Known groups from threads (deduplicated by chatId)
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

  if (knownChats.size > 0) {
    const groupRows: HTMLElement[] = [];
    for (const [chatId, title] of knownChats.entries()) {
      const included = draft.allowedChatIds.includes(chatId);
      groupRows.push(
        createToggleRow({
          label: title ?? `Group ${chatId}`,
          subtitle: String(chatId),
          checked: included,
          onChange: (checked) => {
            const next = toggleAllowlistId(
              draft.allowedChatIds,
              chatId,
              checked,
            );
            ctx.updateDraft("allowedChatIds", next, { rerender: true });
          },
        }),
      );
    }

    container.appendChild(
      createSection({
        header: "Groups",
        rows: groupRows,
        footer:
          "Toggle groups to include in the allowlist. Turning all off switches back to All Groups.",
      }),
    );
  }

  // Manual chat ID entry
  container.appendChild(
    createManualIdSection({
      header: "Add Group ID Manually",
      placeholder: "-1001234567890",
      inputMode: "text",
      draftValue: manualChatIdDraft,
      errorFooter: manualChatInputError ?? ctx.errors.allowedChatIds,
      footer:
        "Useful to pre-authorize a supergroup before the bot receives a message there.",
      onInput: (value) => {
        manualChatIdDraft = value;
        if (manualChatInputError) {
          manualChatInputError = undefined;
        }
      },
      onSubmit: (rawInput) => {
        const raw = rawInput.trim();
        const parsed = Number(raw);
        if (!/^-\d+$/.test(raw) || parsed >= 0) {
          manualChatInputError =
            "Enter a negative Telegram group ID (e.g. -1001234567890).";
          haptics.error();
          ctx.rerender();
          return;
        }
        if (!Number.isSafeInteger(parsed)) {
          manualChatInputError = "Group ID is out of safe integer range.";
          haptics.error();
          ctx.rerender();
          return;
        }
        manualChatIdDraft = "";
        manualChatInputError = undefined;
        if (!draft.allowedChatIds.includes(parsed)) {
          haptics.selection();
          ctx.updateDraft("allowedChatIds", [...draft.allowedChatIds, parsed], {
            rerender: true,
          });
        } else {
          ctx.rerender();
          ctx.showToast("Group already in allowlist");
        }
      },
    }),
  );

  if (chatAllowlistActive) {
    container.appendChild(
      createSection({
        rows: [
          createActionRow({
            label: "Clear Group Allowlist",
            tone: "destructive",
            onClick: () => {
              haptics.impactLight();
              ctx.updateDraft("allowedChatIds", [], { rerender: true });
            },
          }),
        ],
      }),
    );
  }

  // User Access mode
  container.appendChild(
    createSection({
      header: "User Access",
      rows: [
        createRadioRow({
          label: "All Users",
          subtitle: "Allow messages from any sender inside allowed groups",
          selected: !userAllowlistActive,
          onSelect: () => {
            if (userAllowlistActive) {
              ctx.updateDraft("allowedUserIds", [], { rerender: true });
            }
          },
        }),
        createRadioRow({
          label: "Allowlist Only",
          subtitle: userAllowlistActive
            ? `Restricted to ${draft.allowedUserIds.length} ${draft.allowedUserIds.length === 1 ? "user" : "users"}`
            : "Add at least one user below to restrict access",
          selected: userAllowlistActive,
          onSelect: () => {
            if (!userAllowlistActive && knownUsers.length > 0) {
              const uniqueUsers = [
                ...new Set(knownUsers.map((u) => u.userId)),
              ].slice(0, 500);
              ctx.updateDraft("allowedUserIds", uniqueUsers, {
                rerender: true,
              });
            }
          },
        }),
      ],
      footer:
        "Combined rule: when both group and user allowlists are active, a message must come from an allowed user inside an allowed group. Anonymous admins and channel posts cannot match a user allowlist.",
    }),
  );

  // Known users from stored chat events + any manually added IDs
  const knownUserMap = new Map<number, KnownUserSummary>();
  for (const user of knownUsers) {
    knownUserMap.set(user.userId, user);
  }
  for (const id of draft.allowedUserIds) {
    if (!knownUserMap.has(id)) {
      knownUserMap.set(id, { userId: id, senderName: null, lastSeenAt: 0 });
    }
  }

  if (knownUserMap.size > 0) {
    const userRows: HTMLElement[] = [];
    for (const [userId, user] of knownUserMap.entries()) {
      const included = draft.allowedUserIds.includes(userId);
      const subtitle =
        user.lastSeenAt > 0
          ? `${userId} · ${formatRelativeTime(user.lastSeenAt)}`
          : String(userId);
      userRows.push(
        createToggleRow({
          label: user.senderName ?? `User ${userId}`,
          subtitle,
          checked: included,
          onChange: (checked) => {
            const next = toggleAllowlistId(
              draft.allowedUserIds,
              userId,
              checked,
            );
            ctx.updateDraft("allowedUserIds", next, { rerender: true });
          },
        }),
      );
    }

    container.appendChild(
      createSection({
        header: "Users",
        rows: userRows,
        footer:
          "Toggle users to include in the allowlist. Turning all off switches back to All Users.",
      }),
    );
  }

  // Manual user ID entry
  container.appendChild(
    createManualIdSection({
      header: "Add User ID Manually",
      placeholder: "123456789",
      inputMode: "numeric",
      draftValue: manualUserIdDraft,
      errorFooter: manualUserInputError ?? ctx.errors.allowedUserIds,
      footer:
        "Useful to pre-authorize a Telegram user before the bot sees a message from them. Private /admin access for the owner is never restricted.",
      onInput: (value) => {
        manualUserIdDraft = value;
        if (manualUserInputError) {
          manualUserInputError = undefined;
        }
      },
      onSubmit: (rawInput) => {
        const raw = rawInput.trim();
        const parsed = Number(raw);
        if (!/^\d+$/.test(raw) || parsed <= 0) {
          manualUserInputError =
            "Enter a positive Telegram user ID (e.g. 123456789).";
          haptics.error();
          ctx.rerender();
          return;
        }
        if (!Number.isSafeInteger(parsed)) {
          manualUserInputError = "User ID is out of safe integer range.";
          haptics.error();
          ctx.rerender();
          return;
        }
        manualUserIdDraft = "";
        manualUserInputError = undefined;
        if (!draft.allowedUserIds.includes(parsed)) {
          haptics.selection();
          ctx.updateDraft("allowedUserIds", [...draft.allowedUserIds, parsed], {
            rerender: true,
          });
        } else {
          ctx.rerender();
          ctx.showToast("User already in allowlist");
        }
      },
    }),
  );

  if (userAllowlistActive) {
    container.appendChild(
      createSection({
        rows: [
          createActionRow({
            label: "Clear User Allowlist",
            tone: "destructive",
            onClick: () => {
              haptics.impactLight();
              ctx.updateDraft("allowedUserIds", [], { rerender: true });
            },
          }),
        ],
      }),
    );
  }

  return container;
}
