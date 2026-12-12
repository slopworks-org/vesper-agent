import {
  createChipRow,
  createInputRow,
  createSection,
  createStepperRow,
  el,
} from "../components.ts";
import { formatCompactNumber } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

function parseIntOrNaN(raw: string): number {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) {
    return Number.NaN;
  }
  return Number(cleaned);
}

function makeLegend(color: string, text: string): HTMLElement {
  const item = el("span", "tg-legend-item");
  const dot = el("span", "tg-legend-dot");
  dot.style.background = color;
  item.append(dot, document.createTextNode(text));
  return item;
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
  const retainChars = Math.floor((draft.maxContextChars * retainPct) / 100);
  const summaryChars = Math.floor((draft.maxContextChars * summaryPct) / 100);

  legend.append(
    makeLegend(
      "var(--button)",
      `Tail ${retainPct}% (${formatCompactNumber(retainChars)})`,
    ),
    makeLegend(
      "var(--budget-summary)",
      summaryPct > 0
        ? `Memory ${summaryPct}% (${formatCompactNumber(summaryChars)})`
        : "Memory Off",
    ),
    makeLegend(
      "color-mix(in srgb, var(--hint) 45%, transparent)",
      `Headroom ${headroomPct}%`,
    ),
  );
  budgetCard.appendChild(legend);

  container.appendChild(
    createSection({
      header: "Budget Allocation",
      rows: [budgetCard],
    }),
  );

  // Context Limits
  const contextError =
    ctx.errors.maxContextChars ??
    ctx.errors.retainContextPercent ??
    ctx.errors.maxSummaryPercent ??
    ctx.errors.maxRecentSummaries;

  container.appendChild(
    createSection({
      header: "Context Limits",
      rows: [
        createInputRow({
          label: "Max Context Budget",
          value: Number.isFinite(draft.maxContextChars)
            ? String(draft.maxContextChars)
            : "",
          unit: "chars",
          inputMode: "numeric",
          error: Boolean(ctx.errors.maxContextChars),
          onInput: (val) => {
            ctx.updateDraft("maxContextChars", parseIntOrNaN(val));
          },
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
          subtitle: "Recent raw messages kept untouched",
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
          subtitle: "0% disables semantic summaries",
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
          subtitle: "Tier 1 summaries before folding to archive",
          value: draft.maxRecentSummaries,
          min: 1,
          max: 12,
          onChange: (value) => {
            ctx.updateDraft("maxRecentSummaries", value, { rerender: true });
          },
        }),
      ],
      errorFooter: contextError,
      footer:
        "Compaction runs when active context exceeds Max Context Budget, preserving the Verbatim Tail and rolling older turns into Tier 1 episodes and a Tier 2 archive.",
    }),
  );

  // Image accounting for compaction
  const imageAccountingError =
    ctx.errors.maxActiveImages ?? ctx.errors.imageContextCharWeight;

  container.appendChild(
    createSection({
      header: "Image Window Accounting",
      rows: [
        createStepperRow({
          label: "Max Active Images",
          subtitle: "Triggers compaction when exceeded",
          value: draft.maxActiveImages,
          min: 1,
          max: 30,
          onChange: (value) => {
            ctx.updateDraft("maxActiveImages", value, { rerender: true });
          },
        }),
        createInputRow({
          label: "Image Context Weight",
          value: Number.isFinite(draft.imageContextCharWeight)
            ? String(draft.imageContextCharWeight)
            : "",
          unit: "chars",
          inputMode: "numeric",
          error: Boolean(ctx.errors.imageContextCharWeight),
          onInput: (val) => {
            ctx.updateDraft("imageContextCharWeight", parseIntOrNaN(val));
          },
        }),
      ],
      errorFooter: imageAccountingError,
      footer:
        "Estimated character weight per active image used to trigger compaction before vision payloads grow too large.",
    }),
  );

  return container;
}
