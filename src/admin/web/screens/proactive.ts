import type { ProactiveActiveAction } from "../../../proactive-trigger.ts";
import type { AdminProactiveTriggerRecord } from "../../types.ts";
import {
  createActionRow,
  createChipRow,
  createEmptyRow,
  createHeaderRefreshButton,
  createInfoRow,
  createNumericSettingRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
  firstError,
  type ValueTone,
} from "../components.ts";
import { formatRelativeTime, type ProactiveTriggerFilter } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

function getTriggerBadge(item: AdminProactiveTriggerRecord): {
  label: string;
  className: string;
} {
  if (item.outcome === "error") {
    return { label: "Error", className: "tg-pill tg-pill--destructive" };
  }
  switch (item.action) {
    case "reply_world":
      return { label: "World", className: "tg-pill tg-pill--ok" };
    case "reply_memory":
      return { label: "Memory", className: "tg-pill tg-pill--ok" };
    case "react":
      return { label: "React", className: "tg-pill" };
    case "reply_social":
      return { label: "Social", className: "tg-pill" };
    case "silent":
      return { label: "Silent", className: "tg-pill tg-pill--muted" };
  }
}

function getOutcomeBadge(
  item: AdminProactiveTriggerRecord,
): { label: string; className: string } | null {
  switch (item.outcome) {
    case "acted":
      return { label: "Acted", className: "tg-pill tg-pill--ok" };
    case "vetoed":
      return { label: "Vetoed", className: "tg-pill tg-pill--warn" };
    case "cooldown":
      return { label: "Cooldown", className: "tg-pill tg-pill--warn" };
    case "shadow":
      return { label: "Shadow", className: "tg-pill tg-pill--muted" };
    case "skipped":
      return { label: "Skipped", className: "tg-pill tg-pill--muted" };
    case "silent":
    case "error":
      return null;
  }
}

function formatTriggerContextSummary(
  item: AdminProactiveTriggerRecord,
): string {
  const chatLabel = item.chatTitle
    ? item.topicId !== null
      ? `${item.chatTitle} #${item.topicId}`
      : item.chatTitle
    : item.topicId !== null
      ? `Chat ${item.chatId} #${item.topicId}`
      : `Chat ${item.chatId}`;
  return item.senderName ? `${chatLabel} · ${item.senderName}` : chatLabel;
}

const SCORE_HEADS: ReadonlyArray<{
  action: ProactiveActiveAction;
  label: string;
}> = [
  { action: "react", label: "react" },
  { action: "reply_world", label: "world" },
  { action: "reply_memory", label: "mem" },
  { action: "reply_social", label: "social" },
];

function createScoresLine(item: AdminProactiveTriggerRecord): HTMLElement {
  const line = el("div", "tg-proactive-scores");
  const winningAction = item.outcome !== "error" ? item.action : null;

  for (const [index, head] of SCORE_HEADS.entries()) {
    if (index > 0) {
      line.appendChild(document.createTextNode(" · "));
    }
    const pct = Math.round(item.probabilities[head.action] * 100);
    const token = `${head.label} ${pct}%`;
    if (winningAction === head.action) {
      line.appendChild(el("span", "tg-proactive-score--win", token));
    } else {
      line.appendChild(document.createTextNode(token));
    }
  }

  if (item.latencyMs !== null) {
    line.appendChild(document.createTextNode(` · ${item.latencyMs}ms`));
  }

  return line;
}

function createRefreshButton(ctx: ScreenContext): HTMLButtonElement {
  return createHeaderRefreshButton(
    ctx.data.proactiveLoading,
    () => {
      void ctx.loadProactiveTriggers(true);
    },
    ctx.data.proactiveLoading || ctx.data.proactiveBusy,
  );
}

function formatModelDefaultSubtitle(
  probability: number | undefined,
): string | undefined {
  if (typeof probability !== "number" || !Number.isFinite(probability)) {
    return undefined;
  }
  const pct = Math.round(probability * 1000) / 10;
  const formatted = Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
  return `Model default: ${formatted}%`;
}

const TRIGGER_HEAD_CONFIGS: ReadonlyArray<{
  label: string;
  subtitle: string;
  thresholdLabel: string;
  defaultThresholdKey: ProactiveActiveAction;
  enabledKey:
    | "proactiveReactEnabled"
    | "proactiveWorldEnabled"
    | "proactiveMemoryEnabled"
    | "proactiveSocialEnabled";
  thresholdKey:
    | "proactiveReactThreshold"
    | "proactiveWorldThreshold"
    | "proactiveMemoryThreshold"
    | "proactiveSocialThreshold";
}> = [
  {
    label: "Reactions",
    subtitle: "Emoji reactions for jokes, wins, and relatable moments",
    thresholdLabel: "Reactions Threshold",
    defaultThresholdKey: "react",
    enabledKey: "proactiveReactEnabled",
    thresholdKey: "proactiveReactThreshold",
  },
  {
    label: "World Help",
    subtitle: "Open factual, technical, or recommendation questions",
    thresholdLabel: "World Help Threshold",
    defaultThresholdKey: "reply_world",
    enabledKey: "proactiveWorldEnabled",
    thresholdKey: "proactiveWorldThreshold",
  },
  {
    label: "Chat Memory",
    subtitle: "Questions or fact-checks about past chat history",
    thresholdLabel: "Chat Memory Threshold",
    defaultThresholdKey: "reply_memory",
    enabledKey: "proactiveMemoryEnabled",
    thresholdKey: "proactiveMemoryThreshold",
  },
  {
    label: "Social Banter",
    subtitle: "Brief playful remarks when an emoji isn't enough",
    thresholdLabel: "Social Banter Threshold",
    defaultThresholdKey: "reply_social",
    enabledKey: "proactiveSocialEnabled",
    thresholdKey: "proactiveSocialThreshold",
  },
];

export function renderProactiveScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const {
    draft,
    proactiveSummary,
    proactiveHealth,
    proactiveTriggers,
    proactiveFilter,
    proactiveLoaded,
    proactiveLoading,
    proactiveError,
    proactiveBusy,
  } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "Proactive Mode"));

  // Section 1: Mode
  container.appendChild(
    createSection({
      header: "Mode",
      rows: [
        createRadioRow({
          label: "Off",
          subtitle: "Bot only replies when mentioned or replied to.",
          selected: draft.proactiveMode === "off",
          onSelect: () => {
            if (draft.proactiveMode !== "off") {
              ctx.updateDraft("proactiveMode", "off", { rerender: true });
            }
          },
        }),
        createRadioRow({
          label: "Shadow Mode",
          subtitle:
            "Evaluates group messages and logs trigger decisions without acting.",
          selected: draft.proactiveMode === "shadow",
          onSelect: () => {
            if (draft.proactiveMode !== "shadow") {
              ctx.updateDraft("proactiveMode", "shadow", { rerender: true });
            }
          },
        }),
        createRadioRow({
          label: "Live Mode",
          subtitle: "Sends reactions and proactive replies",
          selected: draft.proactiveMode === "live",
          onSelect: () => {
            if (draft.proactiveMode !== "live") {
              ctx.updateDraft("proactiveMode", "live", { rerender: true });
            }
          },
        }),
      ],
      errorKeys: ["proactiveMode"],
      errorFooter: ctx.errors.proactiveMode,
      footer:
        "Shadow Mode lets you calibrate thresholds on real group chats before enabling Live Mode.",
    }),
  );

  // Section 2: Classifier Service
  const configured = proactiveHealth
    ? proactiveHealth.configured
    : proactiveSummary.configured;
  const checkingInitial = !proactiveLoaded && proactiveLoading;

  let statusValue: string;
  let statusTone: ValueTone;
  let statusErrorDetail: string | null = null;

  if (checkingInitial) {
    statusValue = "Checking…";
    statusTone = "default";
  } else if (proactiveError) {
    statusValue = "Unavailable";
    statusTone = "destructive";
    statusErrorDetail = proactiveError;
  } else if (!configured) {
    statusValue = "Not configured";
    statusTone = "warn";
  } else if (proactiveHealth?.available) {
    statusValue = "Connected";
    statusTone = "ok";
  } else if (proactiveHealth && !proactiveHealth.available) {
    statusValue = "Unavailable";
    statusTone = "destructive";
    statusErrorDetail = proactiveHealth.error;
  } else {
    statusValue = "Checking…";
    statusTone = "default";
  }

  const serviceRows: HTMLElement[] = [
    createInfoRow({
      label: "Status",
      value: statusValue,
      tone: statusTone,
    }),
  ];

  if (statusErrorDetail) {
    const errRow = el("div", "tg-row");
    const errMain = el("div", "tg-row-main");
    errMain.appendChild(el("span", "tg-row-label", "Last Error"));
    errMain.appendChild(
      el(
        "span",
        "tg-row-subtitle tg-row-value--destructive",
        statusErrorDetail,
      ),
    );
    errRow.appendChild(errMain);
    serviceRows.push(errRow);
  }

  if (proactiveHealth?.variant) {
    serviceRows.push(
      createInfoRow({
        label: "Model Variant",
        value: proactiveHealth.variant,
        monospace: true,
      }),
    );
  }

  if (proactiveHealth && proactiveHealth.latencyMs !== null) {
    serviceRows.push(
      createInfoRow({
        label: "Health Latency",
        value: `${proactiveHealth.latencyMs} ms`,
      }),
    );
  }

  serviceRows.push(
    createInfoRow({
      label: "Logged Triggers",
      value:
        proactiveSummary.totalEvaluated === 0
          ? "None yet"
          : proactiveSummary.actedCount > 0
            ? `${proactiveSummary.actedCount} acted · ${proactiveSummary.triggeredCount} triggered · ${proactiveSummary.totalEvaluated} logged`
            : `${proactiveSummary.triggeredCount} triggered · ${proactiveSummary.totalEvaluated} logged`,
    }),
  );

  const serviceFooter =
    !checkingInitial && !configured
      ? "Set PROACTIVE_TRIGGER_URL to connect the classifier sidecar service."
      : proactiveSummary.errorCount > 0
        ? `${proactiveSummary.errorCount} evaluation ${proactiveSummary.errorCount === 1 ? "error" : "errors"} recorded in the trigger log.`
        : undefined;

  container.appendChild(
    createSection({
      header: "Classifier Service",
      headerAction: createRefreshButton(ctx),
      rows: serviceRows,
      footer: serviceFooter,
    }),
  );

  // Section 3 & 4: Trigger Heads & Logging (when not Off)
  if (draft.proactiveMode !== "off") {
    const calibratedDefaults =
      !proactiveError &&
      proactiveHealth?.configured &&
      proactiveHealth.available
        ? proactiveHealth.defaultThresholds
        : undefined;

    const headRows: HTMLElement[] = [];
    for (const head of TRIGGER_HEAD_CONFIGS) {
      const enabled = draft[head.enabledKey];
      headRows.push(
        createToggleRow({
          label: head.label,
          subtitle: head.subtitle,
          checked: enabled,
          onChange: (checked) => {
            ctx.updateDraft(head.enabledKey, checked, { rerender: true });
          },
        }),
      );
      if (enabled) {
        headRows.push(
          createNumericSettingRow(ctx, {
            label: head.thresholdLabel,
            subtitle: formatModelDefaultSubtitle(
              calibratedDefaults?.[head.defaultThresholdKey],
            ),
            key: head.thresholdKey,
            unit: "%",
          }),
        );
      }
    }

    const headErrorKeys = [
      "proactiveReactEnabled",
      "proactiveReactThreshold",
      "proactiveWorldEnabled",
      "proactiveWorldThreshold",
      "proactiveMemoryEnabled",
      "proactiveMemoryThreshold",
      "proactiveSocialEnabled",
      "proactiveSocialThreshold",
    ] as const;

    container.appendChild(
      createSection({
        header: "Trigger Heads & Thresholds",
        rows: headRows,
        errorKeys: headErrorKeys,
        errorFooter: firstError(ctx.errors, headErrorKeys),
        footer:
          "Higher thresholds (5–99%) make the bot quieter. All four scores are always logged for threshold tuning.",
      }),
    );

    const cooldownErrorKeys = [
      "proactiveReactCooldownMinutes",
      "proactiveReplyCooldownMinutes",
    ] as const;

    container.appendChild(
      createSection({
        header: "Cooldowns",
        rows: [
          createNumericSettingRow(ctx, {
            label: "React Cooldown",
            key: "proactiveReactCooldownMinutes",
            unit: "min",
          }),
          createNumericSettingRow(ctx, {
            label: "Reply Cooldown",
            key: "proactiveReplyCooldownMinutes",
            unit: "min",
          }),
        ],
        errorKeys: cooldownErrorKeys,
        errorFooter: firstError(ctx.errors, cooldownErrorKeys),
        footer:
          "Minimum gap per chat in Live mode between proactive reactions or replies (0–1,440 min; 0 = no cooldown).",
      }),
    );

    container.appendChild(
      createSection({
        header: "Logging",
        rows: [
          createToggleRow({
            label: "Log Silent Evaluations",
            subtitle: "Store below-threshold evaluations in the trigger log",
            checked: draft.proactiveLogSilent,
            onChange: (checked) => {
              ctx.updateDraft("proactiveLogSilent", checked, {
                rerender: true,
              });
            },
          }),
        ],
        errorKeys: ["proactiveLogSilent"],
        errorFooter: ctx.errors.proactiveLogSilent,
      }),
    );
  }

  // Section 5: Recent Trigger Log
  const visibleTriggers =
    proactiveFilter === "triggered"
      ? proactiveTriggers.filter(
          (item) => item.action !== "silent" || item.outcome === "error",
        )
      : proactiveTriggers;

  const logRows: HTMLElement[] = [
    createChipRow<ProactiveTriggerFilter>({
      items: [
        { label: "All Logged", value: "all" },
        { label: "Triggered Only", value: "triggered" },
      ],
      selected: proactiveFilter,
      onSelect: (next) => {
        if (next !== proactiveFilter) {
          void ctx.loadProactiveTriggers(false, { filter: next });
        }
      },
    }),
  ];

  if (proactiveError && proactiveLoaded) {
    const errRow = el("div", "tg-row");
    const errMain = el("div", "tg-row-main");
    errMain.appendChild(el("span", "tg-row-label", "Refresh Failed"));
    errMain.appendChild(
      el("span", "tg-row-subtitle tg-row-value--destructive", proactiveError),
    );
    errRow.appendChild(errMain);
    logRows.push(errRow);
  }

  if (proactiveLoading && (!proactiveLoaded || visibleTriggers.length === 0)) {
    logRows.push(createEmptyRow("Loading trigger log…"));
  } else if (proactiveError && !proactiveLoaded) {
    logRows.push(
      createEmptyRow(
        proactiveError,
        "tg-row-subtitle tg-row-value--destructive",
      ),
    );
  } else if (visibleTriggers.length === 0) {
    logRows.push(
      createEmptyRow(
        proactiveFilter === "triggered" &&
          (proactiveTriggers.length > 0 || proactiveSummary.totalEvaluated > 0)
          ? "No triggered evaluations in the recent log."
          : "No trigger evaluations logged yet.",
      ),
    );
  } else {
    for (const item of visibleTriggers) {
      const entry = el("div", "tg-event-item");
      const meta = el("div", "tg-event-meta");

      const left = el("span", "tg-karma-event-left");
      const badge = getTriggerBadge(item);
      left.appendChild(el("span", badge.className, badge.label));
      const outcomeBadge = getOutcomeBadge(item);
      if (outcomeBadge) {
        left.appendChild(
          el("span", outcomeBadge.className, outcomeBadge.label),
        );
      }
      left.appendChild(el("span", "", formatTriggerContextSummary(item)));

      meta.append(left, el("span", "", formatRelativeTime(item.createdAt)));
      entry.appendChild(meta);

      const bodyText =
        item.outcome === "error"
          ? item.reason || item.messageExcerpt || "Evaluation failed"
          : item.messageExcerpt;
      if (bodyText) {
        entry.appendChild(el("div", "tg-event-body", bodyText));
      }

      if (item.outcome !== "error" && item.reason) {
        entry.appendChild(el("div", "tg-proactive-reason", item.reason));
      }

      entry.appendChild(createScoresLine(item));
      logRows.push(entry);
    }
  }

  if (proactiveTriggers.length > 0 || proactiveSummary.totalEvaluated > 0) {
    logRows.push(
      createActionRow({
        label: proactiveBusy ? "Clearing…" : "Clear Trigger Log…",
        tone: "destructive",
        disabled: proactiveBusy,
        onClick: () => {
          void ctx.clearProactiveTriggers();
        },
      }),
    );
  }

  container.appendChild(
    createSection({
      header:
        visibleTriggers.length > 0
          ? `Recent Trigger Log (${visibleTriggers.length})`
          : "Recent Trigger Log",
      headerAction: createRefreshButton(ctx),
      rows: logRows,
    }),
  );

  return container;
}
