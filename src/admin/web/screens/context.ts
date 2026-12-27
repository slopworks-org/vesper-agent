import {
  createChipRow,
  createNumericSettingRow,
  createSection,
  createStepperRow,
  el,
  firstError,
} from "../components.ts";
import { formatCompactNumber } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

function makeLegend(
  color: string,
  text: string,
): { item: HTMLElement; label: Text } {
  const item = el("span", "tg-legend-item");
  const dot = el("span", "tg-legend-dot");
  dot.style.background = color;
  const label = document.createTextNode(text);
  item.append(dot, label);
  return { item, label };
}

export function renderContextScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "Context & Memory"));

  // Visual budget allocation bar
  const budgetCard = el("div", "tg-budget-card");
  const retainPct = Math.max(0, Math.min(90, draft.retainContextPercent));
  const summaryPct = Math.max(
    0,
    Math.min(100 - retainPct, draft.maxSummaryPercent),
  );
  const headroomPct = Math.max(0, 100 - retainPct - summaryPct);

  const bar = el("div", "tg-budget-bar");
  const retainSeg = el("div", "tg-budget-seg--retain");
  retainSeg.style.width = `${retainPct}%`;
  const summarySeg = el("div", "tg-budget-seg--summary");
  summarySeg.style.width = `${summaryPct}%`;
  bar.append(retainSeg, summarySeg);
  budgetCard.appendChild(bar);

  const legend = el("div", "tg-budget-legend");
  const retainLegend = makeLegend("var(--button)", "");
  const summaryLegend = makeLegend("var(--budget-summary)", "");
  const headroomLegend = makeLegend(
    "color-mix(in srgb, var(--hint) 45%, transparent)",
    `Headroom ${headroomPct}%`,
  );

  const updateBudgetLegend = (maxContextChars: number): void => {
    const valid = Number.isFinite(maxContextChars) && maxContextChars >= 0;
    const retainLabel = valid
      ? formatCompactNumber(Math.floor((maxContextChars * retainPct) / 100))
      : "—";
    const summaryLabel = valid
      ? formatCompactNumber(Math.floor((maxContextChars * summaryPct) / 100))
      : "—";
    retainLegend.label.nodeValue = `Tail ${retainPct}% (${retainLabel})`;
    summaryLegend.label.nodeValue =
      summaryPct > 0 ? `Memory ${summaryPct}% (${summaryLabel})` : "Memory Off";
  };

  updateBudgetLegend(draft.maxContextChars);
  legend.append(retainLegend.item, summaryLegend.item, headroomLegend.item);
  budgetCard.appendChild(legend);

  container.appendChild(
    createSection({
      header: "Budget Allocation",
      rows: [budgetCard],
    }),
  );

  // Context Limits
  const contextErrorKeys = [
    "maxContextChars",
    "retainContextPercent",
    "maxSummaryPercent",
    "maxRecentSummaries",
  ] as const;

  container.appendChild(
    createSection({
      header: "Context Limits",
      rows: [
        createNumericSettingRow(ctx, {
          label: "Max Context Budget",
          key: "maxContextChars",
          unit: "chars",
          onAfterChange: updateBudgetLegend,
        }),
        createChipRow({
          items: [
            { label: "60k", value: 60_000 },
            { label: "120k", value: 120_000 },
            { label: "250k", value: 250_000 },
            { label: "500k", value: 500_000 },
          ],
          selected: draft.maxContextChars,
          onSelect: (value) => {
            ctx.updateDraft("maxContextChars", value, { rerender: true });
          },
        }),
        createStepperRow({
          label: "Verbatim Tail Retention",
          subtitle: "Recent messages kept verbatim",
          value: draft.retainContextPercent,
          min: 15,
          max: 80,
          step: 5,
          suffix: "%",
          onChange: (value) => {
            ctx.updateDraft("retainContextPercent", value, { rerender: true });
          },
        }),
        createStepperRow({
          label: "Summary Budget",
          subtitle: "0% disables summaries",
          value: draft.maxSummaryPercent,
          min: 0,
          max: 50,
          step: 5,
          suffix: "%",
          onChange: (value) => {
            ctx.updateDraft("maxSummaryPercent", value, { rerender: true });
          },
        }),
        createStepperRow({
          label: "Max Recent Episodes",
          subtitle: "Summaries before archiving",
          value: draft.maxRecentSummaries,
          min: 1,
          max: 12,
          onChange: (value) => {
            ctx.updateDraft("maxRecentSummaries", value, { rerender: true });
          },
        }),
      ],
      errorKeys: contextErrorKeys,
      errorFooter: firstError(ctx.errors, contextErrorKeys),
      footer:
        "Older turns compact into summaries when context exceeds the max budget.",
    }),
  );

  // Image accounting for compaction
  const imageErrorKeys = ["maxActiveImages", "imageContextCharWeight"] as const;

  container.appendChild(
    createSection({
      header: "Image Window Accounting",
      rows: [
        createStepperRow({
          label: "Max Active Images",
          value: draft.maxActiveImages,
          min: 1,
          max: 30,
          onChange: (value) => {
            ctx.updateDraft("maxActiveImages", value, { rerender: true });
          },
        }),
        createNumericSettingRow(ctx, {
          label: "Image Context Weight",
          key: "imageContextCharWeight",
          unit: "chars",
        }),
      ],
      errorKeys: imageErrorKeys,
      errorFooter: firstError(ctx.errors, imageErrorKeys),
      footer:
        "Character weight counted per active image toward the context budget.",
    }),
  );

  return container;
}
