import { createNavRow, createSection, el } from "../components.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

let coreExpanded = false;

export function renderPromptScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft, coreInstructions } = ctx.data;

  container.appendChild(
    el("div", "tg-subscreen-heading", "Custom Instructions"),
  );

  const editorRow = el("div", "tg-textarea-wrap");
  const textarea = el("textarea", "tg-textarea");
  textarea.value = draft.customInstructions;
  textarea.placeholder =
    "Optional persona, tone, language preference, or group rules…";
  textarea.maxLength = 4_200;

  const counter = el(
    "span",
    "",
    `${draft.customInstructions.trim().length.toLocaleString("en-US")} / 4,000`,
  );
  const clearBtn = el(
    "button",
    "tg-text-btn tg-text-btn--destructive",
    "Clear",
  );
  clearBtn.type = "button";
  clearBtn.disabled = draft.customInstructions.length === 0;

  const updateMeta = (val: string): void => {
    const len = val.trim().length;
    counter.textContent = `${len.toLocaleString("en-US")} / 4,000`;
    counter.style.color = len > 4_000 ? "var(--destructive)" : "";
    clearBtn.disabled = val.length === 0;
  };

  textarea.addEventListener("input", () => {
    ctx.updateDraft("customInstructions", textarea.value);
    updateMeta(textarea.value);
  });

  clearBtn.addEventListener("click", () => {
    haptics.impactLight();
    textarea.value = "";
    ctx.updateDraft("customInstructions", "");
    updateMeta("");
    textarea.focus();
  });

  editorRow.appendChild(textarea);

  const bar = el("div", "tg-textarea-bar");
  bar.append(counter, clearBtn);

  container.appendChild(
    createSection({
      header: "Owner Instructions",
      rows: [editorRow, bar],
      errorFooter: ctx.errors.customInstructions,
      footer:
        "Appended after Vesper's core group-chat protocol. Leave empty to use default behavior.",
    }),
  );

  // Read-only collapsible core instructions
  const coreRows: HTMLElement[] = [
    createNavRow({
      label: coreExpanded ? "Hide Core Protocol" : "View Core Protocol",
      value: "Read-only",
      onClick: () => {
        coreExpanded = !coreExpanded;
        ctx.rerender();
      },
    }),
  ];

  if (coreExpanded) {
    coreRows.push(
      el("div", "tg-code-block tg-code-block--muted", coreInstructions),
    );
  }

  container.appendChild(
    createSection({
      header: "Core Instructions",
      rows: coreRows,
      footer:
        "Core message formatting and memory isolation rules stay immutable to keep group chats reliable.",
    }),
  );

  return container;
}
