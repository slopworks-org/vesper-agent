import {
  createActionRow,
  createAddRow,
  createEmptyRow,
  createNavRow,
  createRemovableListRow,
  createSection,
  el,
} from "../components.ts";
import {
  isValidTriggerAlias,
  MAX_TRIGGER_ALIASES,
  normalizeTriggerAlias,
} from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

interface AliasDraftState {
  input: string;
  error: string | undefined;
}

const localState: AliasDraftState = {
  input: "",
  error: undefined,
};

export function resetAliasesScreenState(): void {
  localState.input = "";
  localState.error = undefined;
}

function listsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export function renderAliasesScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft, defaults, status } = ctx.data;
  const aliases = draft.triggerAliases;

  container.appendChild(el("div", "tg-subscreen-heading", "Trigger Aliases"));

  if (status.bot.canReadAllGroupMessages === false) {
    container.appendChild(
      createSection({
        rows: [
          createNavRow({
            icon: { name: "alert", tone: "orange" },
            label: "Privacy Mode Active",
            subtitle:
              "Plain-text aliases require reading all group messages. Disable Privacy Mode in BotFather.",
            value: "Fix",
            valueTone: "warn",
            onClick: () => ctx.navigate({ name: "diagnostics" }),
          }),
        ],
      }),
    );
  }

  const rows: HTMLElement[] =
    aliases.length > 0
      ? aliases.map((alias) =>
          createRemovableListRow(alias, () => {
            localState.error = undefined;
            ctx.updateDraft(
              "triggerAliases",
              aliases.filter((item) => item !== alias),
              { rerender: true },
            );
          }),
        )
      : [
          createEmptyRow(
            "No aliases configured. Only @mentions and replies will trigger the bot.",
          ),
        ];

  rows.push(
    createAddRow({
      value: localState.input,
      placeholder: "весп or vesp",
      buttonLabel: "Add",
      ariaLabel: "Trigger alias",
      monospace: false,
      error: Boolean(localState.error),
      onInput: (value) => {
        localState.input = value;
        if (localState.error) {
          localState.error = undefined;
        }
      },
      onSubmit: (value) => {
        const normalized = normalizeTriggerAlias(value);
        if (!isValidTriggerAlias(normalized)) {
          localState.error =
            "Enter a single word (2–32 letters, digits, _ or -).";
          haptics.error();
          ctx.rerender();
          return;
        }
        if (aliases.includes(normalized)) {
          localState.input = "";
          localState.error = undefined;
          ctx.rerender();
          ctx.showToast("Alias already in list");
          return;
        }
        if (aliases.length >= MAX_TRIGGER_ALIASES) {
          localState.error = `At most ${MAX_TRIGGER_ALIASES} trigger aliases are supported.`;
          haptics.error();
          ctx.rerender();
          return;
        }
        localState.input = "";
        localState.error = undefined;
        haptics.selection();
        ctx.updateDraft("triggerAliases", [...aliases, normalized], {
          rerender: true,
        });
      },
    }).row,
  );

  let clearBtn: HTMLButtonElement | undefined;
  if (aliases.length > 0) {
    clearBtn = el("button", "tg-text-btn tg-text-btn--destructive", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      haptics.impactLight();
      localState.error = undefined;
      ctx.updateDraft("triggerAliases", [], { rerender: true });
    });
  }

  container.appendChild(
    createSection({
      header: aliases.length > 0 ? `Aliases (${aliases.length})` : "Aliases",
      headerAction: clearBtn,
      rows,
      errorKeys: ["triggerAliases"],
      errorFooter: localState.error ?? ctx.errors.triggerAliases,
      footer:
        "Messages starting with any alias trigger a reply (case-insensitive, whole word). @mentions and replies to the bot always work.",
    }),
  );

  if (!listsEqual(aliases, defaults.triggerAliases)) {
    container.appendChild(
      createSection({
        rows: [
          createActionRow({
            label: "Restore Default Aliases",
            tone: "accent",
            onClick: () => {
              localState.error = undefined;
              ctx.updateDraft("triggerAliases", [...defaults.triggerAliases], {
                rerender: true,
              });
            },
          }),
        ],
        footer: `Defaults: ${defaults.triggerAliases.join(", ")}`,
      }),
    );
  }

  return container;
}
