import type { ProactiveActiveAction } from "../../../proactive-trigger.ts";
import type { AdminProactiveTriggerRecord } from "../../types.ts";
import {
  createActionRow,
  createChipRow,
  createInfoRow,
  createRadioRow,
  createSection,
  createStepperRow,
  createToggleRow,
  el,
  type ValueTone,
} from "../components.ts";
import { formatRelativeTime, type ProactiveTriggerFilter } from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

function firstError(
  errors: Record<string, string>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    if (errors[key]) {
      return errors[key];
    }
  }
  return undefined;
}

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
  const btn = el(
    "button",
    "tg-text-btn",
    ctx.data.proactiveLoading ? "Refreshing…" : "Refresh",
  );
  btn.type = "button";
  btn.disabled = ctx.data.proactiveLoading || ctx.data.proactiveBusy;
  btn.addEventListener("click", () => {
    haptics.impactLight();
    void ctx.loadProactiveTriggers(true);
  });
  return btn;
}

const TRIGGER_HEAD_CONFIGS: ReadonlyArray<{
  label: string;
  subtitle: string;
  thresholdLabel: string;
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
    enabledKey: "proactiveReactEnabled",
    thresholdKey: "proactiveReactThreshold",
  },
  {
    label: "World Help",
    subtitle: "Open factual, technical, or recommendation questions",
    thresholdLabel: "World Help Threshold",
    enabledKey: "proactiveWorldEnabled",
    thresholdKey: "proactiveWorldThreshold",
  },
  {
    label: "Chat Memory",
    subtitle: "Questions or fact-checks about past chat history",
    thresholdLabel: "Chat Memory Threshold",
    enabledKey: "proactiveMemoryEnabled",
    thresholdKey: "proactiveMemoryThreshold",
  },
  {
    label: "Social Banter",
    subtitle: "Brief playful remarks when an emoji isn't enough",
    thresholdLabel: "Social Banter Threshold",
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
            "Evaluates group messages and logs trigger decisions without sending replies or reactions.",
          selected: draft.proactiveMode === "shadow",
          onSelect: () => {
            if (draft.proactiveMode !== "shadow") {
              ctx.updateDraft("proactiveMode", "shadow", { rerender: true });
            }
          },
        }),
      ],
      errorKeys: ["proactiveMode"],
      errorFooter: ctx.errors.proactiveMode,
      footer:
        "Shadow Mode lets you calibrate thresholds on real group chats before enabling live participation.",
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
          createStepperRow({
            label: head.thresholdLabel,
            value: draft[head.thresholdKey],
            min: 5,
            max: 99,
            step: 5,
            suffix: "%",
            onChange: (next) => {
              ctx.updateDraft(head.thresholdKey, next, { rerender: true });
            },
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
          "Higher thresholds make the bot quieter. All four scores are always logged for threshold tuning.",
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
    const loadingRow = el("div", "tg-row tg-row--empty");
    loadingRow.appendChild(
      el("span", "tg-row-subtitle", "Loading trigger log…"),
    );
    logRows.push(loadingRow);
  } else if (proactiveError && !proactiveLoaded) {
    const errRow = el("div", "tg-row tg-row--empty");
    errRow.appendChild(
      el("span", "tg-row-subtitle tg-row-value--destructive", proactiveError),
    );
    logRows.push(errRow);
  } else if (visibleTriggers.length === 0) {
    const emptyRow = el("div", "tg-row tg-row--empty");
    emptyRow.appendChild(
      el(
        "span",
        "tg-row-subtitle",
        proactiveFilter === "triggered" &&
          (proactiveTriggers.length > 0 || proactiveSummary.totalEvaluated > 0)
          ? "No triggered evaluations in the recent log."
          : "No trigger evaluations logged yet.",
      ),
    );
    logRows.push(emptyRow);
  } else {
    for (const item of visibleTriggers) {
      const entry = el("div", "tg-event-item");
      const meta = el("div", "tg-event-meta");

      const left = el("span", "tg-karma-event-left");
      const badge = getTriggerBadge(item);
      left.appendChild(el("span", badge.className, badge.label));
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
