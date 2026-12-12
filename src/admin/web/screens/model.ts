import type { AgentImageDetail } from "../../../agent.ts";
import {
  createInputRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import { MODEL_PRESETS } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

let forceCustomModelInput = false;

const DETAIL_OPTIONS: ReadonlyArray<{
  value: AgentImageDetail;
  label: string;
  subtitle: string;
}> = [
  {
    value: "auto",
    label: "Auto (Recommended)",
    subtitle: "Let the model choose resolution automatically",
  },
  {
    value: "low",
    label: "Low",
    subtitle: "Faster and lower token cost for simple images",
  },
  {
    value: "high",
    label: "High",
    subtitle: "Detailed visual inspection for dense text or diagrams",
  },
  {
    value: "original",
    label: "Original",
    subtitle: "Send full fidelity when supported by the provider",
  },
];

export function renderModelScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "AI & Model"));

  const isPreset = MODEL_PRESETS.some((preset) => preset.id === draft.model);
  const usingCustom = forceCustomModelInput || !isPreset;

  const primaryRows: HTMLElement[] = MODEL_PRESETS.map((preset) =>
    createRadioRow({
      label: preset.name,
      subtitle: preset.id,
      monospaceSubtitle: true,
      selected: !usingCustom && draft.model === preset.id,
      onSelect: () => {
        forceCustomModelInput = false;
        ctx.updateDraft("model", preset.id, { rerender: true });
      },
    }),
  );

  primaryRows.push(
    createRadioRow({
      label: "Custom OpenRouter Model",
      subtitle: "Enter any provider/model slug from openrouter.ai",
      selected: usingCustom,
      onSelect: () => {
        forceCustomModelInput = true;
        ctx.rerender();
      },
    }),
  );

  if (usingCustom) {
    primaryRows.push(
      createInputRow({
        value: draft.model,
        placeholder: "provider/model-name",
        monospace: true,
        alignLeft: true,
        error: Boolean(ctx.errors.model),
        onInput: (val) => {
          ctx.updateDraft("model", val);
        },
      }),
    );
  }

  container.appendChild(
    createSection({
      header: "Primary Model",
      rows: primaryRows,
      errorFooter: ctx.errors.model,
      footer:
        "Takes effect immediately on the next reply without restarting the bot.",
    }),
  );

  // Compaction Model
  const inheritsPrimary = draft.compactionModel === null;
  const compactionRows: HTMLElement[] = [
    createToggleRow({
      label: "Use Primary Model",
      subtitle: inheritsPrimary
        ? `Inheriting ${draft.model}`
        : "Using dedicated model for memory compaction",
      checked: inheritsPrimary,
      onChange: (checked) => {
        ctx.updateDraft(
          "compactionModel",
          checked ? null : (ctx.data.defaults.compactionModel ?? draft.model),
          { rerender: true },
        );
      },
    }),
  ];

  if (!inheritsPrimary) {
    compactionRows.push(
      createInputRow({
        value: draft.compactionModel ?? "",
        placeholder: "provider/fast-summary-model",
        monospace: true,
        alignLeft: true,
        error: Boolean(ctx.errors.compactionModel),
        onInput: (val) => {
          ctx.updateDraft("compactionModel", val);
        },
      }),
    );
  }

  container.appendChild(
    createSection({
      header: "Compaction Model",
      rows: compactionRows,
      errorFooter: ctx.errors.compactionModel,
      footer:
        "Used to summarize older group messages into Tier 1 episodes and Tier 2 archives.",
    }),
  );

  // Vision Detail Level
  container.appendChild(
    createSection({
      header: "Vision Detail",
      rows: DETAIL_OPTIONS.map((option) =>
        createRadioRow({
          label: option.label,
          subtitle: option.subtitle,
          selected: draft.imageDetail === option.value,
          onSelect: () => {
            ctx.updateDraft("imageDetail", option.value, { rerender: true });
          },
        }),
      ),
    }),
  );

  return container;
}
