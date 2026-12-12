import {
  createActionRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

let manualChatIdDraft = "";
let manualInputError: string | undefined;

export function renderAccessScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft, threads } = ctx.data;
  const allowlistActive = draft.allowedChatIds.length > 0;

  container.appendChild(el("div", "tg-subscreen-heading", "Allowed Groups"));

  // Mode overview
  container.appendChild(
    createSection({
      header: "Access Mode",
      rows: [
        createRadioRow({
          label: "All Groups",
          subtitle: "Respond in any group chat where the bot is added",
          selected: !allowlistActive,
          onSelect: () => {
            if (allowlistActive) {
              ctx.updateDraft("allowedChatIds", [], { rerender: true });
            }
          },
        }),
        createRadioRow({
          label: "Allowlist Only",
          subtitle: allowlistActive
            ? `Restricted to ${draft.allowedChatIds.length} ${draft.allowedChatIds.length === 1 ? "group" : "groups"}`
            : "Add at least one group below to restrict access",
          selected: allowlistActive,
          onSelect: () => {
            if (!allowlistActive && threads.length > 0) {
              const uniqueChats = [...new Set(threads.map((t) => t.chatId))];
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
            const next = checked
              ? [...draft.allowedChatIds, chatId]
              : draft.allowedChatIds.filter((id) => id !== chatId);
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
  const addWrap = el("div", "tg-add-row");
  const input = el(
    "input",
    "tg-inline-input tg-inline-input--left tg-inline-input--mono",
  );
  input.type = "text";
  input.inputMode = "text";
  input.placeholder = "-1001234567890";
  input.value = manualChatIdDraft;

  const addBtn = el("button", "tg-primary-btn-sm", "Add");
  addBtn.type = "button";

  const submitManualId = (): void => {
    const raw = input.value.trim();
    if (!/^-\d+$/.test(raw)) {
      manualInputError =
        "Enter a negative Telegram group ID (e.g. -1001234567890).";
      haptics.error();
      ctx.rerender();
      return;
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed >= 0) {
      manualInputError = "Group ID is out of safe integer range.";
      haptics.error();
      ctx.rerender();
      return;
    }
    manualChatIdDraft = "";
    manualInputError = undefined;
    if (!draft.allowedChatIds.includes(parsed)) {
      haptics.selection();
      ctx.updateDraft("allowedChatIds", [...draft.allowedChatIds, parsed], {
        rerender: true,
      });
    } else {
      ctx.showToast("Group already in allowlist");
    }
  };

  input.addEventListener("input", () => {
    manualChatIdDraft = input.value;
    if (manualInputError) {
      manualInputError = undefined;
    }
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitManualId();
    }
  });
  addBtn.addEventListener("click", submitManualId);
  addWrap.append(input, addBtn);

  container.appendChild(
    createSection({
      header: "Add Group ID Manually",
      rows: [addWrap],
      errorFooter: manualInputError ?? ctx.errors.allowedChatIds,
      footer:
        "Useful to pre-authorize a supergroup before the bot receives a message there.",
    }),
  );

  if (allowlistActive) {
    container.appendChild(
      createSection({
        rows: [
          createActionRow({
            label: "Clear Allowlist (Allow All Groups)",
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

  return container;
}
