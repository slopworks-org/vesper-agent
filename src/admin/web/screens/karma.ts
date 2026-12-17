import type { KarmaEventRecord, KarmaUserState } from "../../../karma-store.ts";
import type { AdminModelInfo } from "../../types.ts";
import {
  createActionRow,
  createInfoRow,
  createInputRow,
  createNavRow,
  createSection,
  createToggleRow,
  el,
  type ValueTone,
} from "../components.ts";
import {
  filterModelSuggestions,
  formatCompactNumber,
  formatRelativeTime,
} from "../state.ts";
import { haptics } from "../tg.ts";
import type { DraftSaveMode, ScreenContext } from "./context-types.ts";

const SUGGESTION_CHECKMARK_SVG = `<svg class="tg-model-option-check" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4 8-8.5"/></svg>`;

const QUICK_DELTAS = [-15, -5, 10, 25] as const;

let screenAbortController: AbortController | null = null;
let lookupDraft = "";
let lookupError: string | undefined;
let scoreDraft = "";
let scoreError: string | undefined;
let lastDetailUserId: number | null = null;

export function cleanupKarmaScreen(): void {
  screenAbortController?.abort();
  screenAbortController = null;
}

export function resetKarmaScreenState(): void {
  cleanupKarmaScreen();
  lookupDraft = "";
  lookupError = undefined;
  scoreDraft = "";
  scoreError = undefined;
  lastDetailUserId = null;
}

function parseIntOrNaN(raw: string): number {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) {
    return Number.NaN;
  }
  return Number(cleaned);
}

function formatScore(score: number): string {
  const rounded = Math.round(score * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatDelta(delta: number): string {
  const rounded = Math.round(delta * 10) / 10;
  const formatted = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(1);
  return rounded > 0 ? `+${formatted}` : formatted;
}

function formatRemainingTime(blockedUntil: number | null): string {
  if (blockedUntil === null) {
    return "Permanent";
  }
  const remainingMs = Math.max(0, blockedUntil - Date.now());
  if (remainingMs >= 86_400_000) {
    return `${Math.ceil(remainingMs / 86_400_000)}d left`;
  }
  if (remainingMs >= 3_600_000) {
    return `${Math.ceil(remainingMs / 3_600_000)}h left`;
  }
  return "<1h left";
}

function formatUserStatusSubtitle(user: KarmaUserState): string {
  if (user.permanentlyBlocked) {
    return `Permanent block · Strike ${user.strikeCount} · #${user.userId}`;
  }
  if (user.status === "blocked") {
    return `Blocked · ${formatRemainingTime(user.blockedUntil)} · Strike ${user.strikeCount} · #${user.userId}`;
  }
  if (user.status === "cooldown") {
    return `Cooldown · Score ${formatScore(user.score)} · #${user.userId}`;
  }
  if (user.status === "warning") {
    return `Warning · Score ${formatScore(user.score)} · #${user.userId}`;
  }
  return `Score ${formatScore(user.score)} · #${user.userId}`;
}

function formatUserRowValue(user: KarmaUserState): {
  value: string;
  tone: ValueTone;
} {
  if (user.permanentlyBlocked || user.status === "blocked") {
    return { value: "Blocked", tone: "destructive" };
  }
  if (user.status === "cooldown") {
    return { value: "Cooldown", tone: "warn" };
  }
  if (user.status === "warning") {
    return { value: `Warn · ${Math.round(user.score)}`, tone: "warn" };
  }
  return { value: String(Math.round(user.score)), tone: "ok" };
}

function formatOverviewStatus(user: KarmaUserState): {
  value: string;
  tone: ValueTone;
} {
  if (user.permanentlyBlocked) {
    return { value: "Blocked (Permanent)", tone: "destructive" };
  }
  if (user.status === "blocked") {
    return {
      value: `Blocked (${formatRemainingTime(user.blockedUntil)})`,
      tone: "destructive",
    };
  }
  if (user.status === "cooldown") {
    return { value: "Cooldown", tone: "warn" };
  }
  if (user.status === "warning") {
    return { value: "Warning", tone: "warn" };
  }
  return { value: "Normal", tone: "ok" };
}

function formatDecisionModelMeta(model: AdminModelInfo): string {
  const parts = [model.name];
  if (model.contextLength !== null) {
    parts.push(`${formatCompactNumber(model.contextLength)} ctx`);
  }
  return parts.join(" · ");
}

function isInsideElement(
  containers: readonly HTMLElement[],
  target: EventTarget | null,
): boolean {
  if (typeof Node === "undefined" || !(target instanceof Node)) {
    return false;
  }
  return containers.some((container) => container.contains(target));
}

function createDecisionModelCombobox(options: {
  value: string;
  savedValue: string;
  models: readonly AdminModelInfo[];
  available: boolean;
  loading: boolean;
  initialError?: string | undefined;
  signal: AbortSignal;
  onValueChange: (value: string, save: DraftSaveMode) => void;
  onBlur: () => void;
}): HTMLElement[] {
  const listboxId = "model-listbox-karmaModel";
  const modelsById = new Map<string, AdminModelInfo>();
  for (const model of options.models) {
    modelsById.set(model.id, model);
  }

  const canShowList =
    options.loading || (options.available && options.models.length > 0);
  let isOpen = false;
  let activeIndex = -1;
  let visibleModels: AdminModelInfo[] = [];

  const inputRow = el("div", "tg-row tg-karma-model-row");
  inputRow.appendChild(el("span", "tg-row-label", "Decision Model"));

  const inputWrap = el("div", "tg-model-input-wrap");
  const input = el(
    "input",
    `tg-inline-input tg-inline-input--left tg-inline-input--mono tg-model-input${
      options.initialError ? " tg-inline-input--error" : ""
    }`,
  );
  input.type = "text";
  input.value = options.value;
  input.placeholder = "google/gemini-decision-2";
  input.autocomplete = "off";
  input.autocapitalize = "off";
  input.spellcheck = false;
  input.setAttribute("autocorrect", "off");
  input.setAttribute("aria-label", "Decision Model");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", listboxId);
  input.dataset.modelField = "karmaModel";
  input.dataset.fieldKey = "karmaModel";

  const clearBtn = el("button", "tg-model-clear-btn", "×");
  clearBtn.type = "button";
  clearBtn.setAttribute("aria-label", "Clear decision model");
  clearBtn.hidden = input.value.length === 0;

  inputWrap.append(input, clearBtn);
  inputRow.appendChild(inputWrap);

  const metaRow = el("div", "tg-model-meta");
  metaRow.hidden = true;

  const listbox = el("div", "tg-model-listbox");
  listbox.id = listboxId;
  listbox.setAttribute("role", "listbox");
  listbox.setAttribute("aria-label", "Decision models");
  listbox.hidden = true;

  const syncClearButton = (): void => {
    clearBtn.hidden = input.value.length === 0;
  };

  const syncMetaRow = (): void => {
    if (isOpen || !options.available || options.models.length === 0) {
      metaRow.hidden = true;
      return;
    }
    const trimmed = input.value.trim();
    const matched = modelsById.get(trimmed);
    if (matched) {
      metaRow.textContent = formatDecisionModelMeta(matched);
      metaRow.hidden = false;
      return;
    }
    if (trimmed.length > 0 && trimmed === options.savedValue.trim()) {
      metaRow.textContent = "Not in current decision model catalog";
      metaRow.hidden = false;
      return;
    }
    metaRow.hidden = true;
  };

  const syncActiveHighlight = (): void => {
    const optionButtons = listbox.querySelectorAll<HTMLButtonElement>(
      "button.tg-model-option",
    );
    let activeId = "";
    for (const [idx, button] of optionButtons.entries()) {
      const isActive = idx === activeIndex;
      button.classList.toggle("tg-model-option--active", isActive);
      if (isActive) {
        activeId = button.id;
        button.scrollIntoView({ block: "nearest" });
      }
    }
    if (activeId) {
      input.setAttribute("aria-activedescendant", activeId);
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  };

  const closeList = (shouldFlush = false): void => {
    if (!isOpen) {
      return;
    }
    isOpen = false;
    activeIndex = -1;
    listbox.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    syncMetaRow();
    if (shouldFlush) {
      options.onBlur();
    }
  };

  const selectModel = (model: AdminModelInfo): void => {
    input.value = model.id;
    syncClearButton();
    closeList(false);
    options.onValueChange(model.id, "immediate");
    haptics.selection();
  };

  const renderSuggestions = (): void => {
    listbox.replaceChildren();
    const selectedId = input.value.trim();

    if (options.loading && options.models.length === 0) {
      visibleModels = [];
      activeIndex = -1;
      listbox.appendChild(
        el("div", "tg-model-empty", "Loading decision models…"),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    visibleModels = filterModelSuggestions(options.models, input.value, 30);
    if (visibleModels.length === 0) {
      activeIndex = -1;
      listbox.appendChild(
        el("div", "tg-model-empty", "No matching decision models"),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    if (activeIndex >= visibleModels.length) {
      activeIndex = visibleModels.length - 1;
    }

    for (const [index, model] of visibleModels.entries()) {
      const isSelected = model.id === selectedId;
      const option = el("button", "tg-model-option");
      option.type = "button";
      option.tabIndex = -1;
      option.id = `${listboxId}-opt-${index}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(isSelected));
      if (index === activeIndex) {
        option.classList.add("tg-model-option--active");
      }

      const top = el("div", "tg-model-option-top");
      top.appendChild(el("span", "tg-model-option-name", model.name));

      const badges = el("div", "tg-model-option-badges");
      if (model.contextLength !== null) {
        badges.appendChild(
          el(
            "span",
            "tg-model-badge",
            formatCompactNumber(model.contextLength),
          ),
        );
      }
      if (isSelected) {
        badges.insertAdjacentHTML("beforeend", SUGGESTION_CHECKMARK_SVG);
      }
      if (badges.childNodes.length > 0) {
        top.appendChild(badges);
      }

      option.append(top, el("span", "tg-model-option-id", model.id));

      option.addEventListener("mousedown", (event) => {
        event.preventDefault();
      });
      option.addEventListener("click", () => {
        selectModel(model);
      });

      listbox.appendChild(option);
    }

    syncActiveHighlight();
  };

  const openList = (): void => {
    if (!canShowList) {
      return;
    }
    if (!isOpen) {
      isOpen = true;
      listbox.hidden = false;
      input.setAttribute("aria-expanded", "true");
      syncMetaRow();
    }
    renderSuggestions();
  };

  input.addEventListener("focus", () => {
    openList();
  });

  input.addEventListener("click", () => {
    if (!isOpen) {
      openList();
    }
  });

  input.addEventListener("input", () => {
    syncClearButton();
    activeIndex = -1;
    if (canShowList) {
      options.onValueChange(input.value, "deferred");
      openList();
    } else {
      options.onValueChange(input.value, "debounced");
      syncMetaRow();
    }
  });

  input.addEventListener("blur", (event) => {
    if (
      isInsideElement(
        [inputRow, listbox],
        (event as FocusEvent).relatedTarget ?? null,
      )
    ) {
      return;
    }
    options.onBlur();
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!isOpen) {
        activeIndex = 0;
        openList();
        return;
      }
      if (visibleModels.length > 0) {
        activeIndex = (activeIndex + 1) % visibleModels.length;
        syncActiveHighlight();
      }
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!isOpen) {
        activeIndex = Math.max(0, options.models.length - 1);
        openList();
        if (visibleModels.length > 0) {
          activeIndex = visibleModels.length - 1;
          syncActiveHighlight();
        }
        return;
      }
      if (visibleModels.length > 0) {
        activeIndex =
          activeIndex <= 0 ? visibleModels.length - 1 : activeIndex - 1;
        syncActiveHighlight();
      }
      return;
    }

    if (event.key === "Enter") {
      if (isOpen) {
        event.preventDefault();
        const highlighted =
          activeIndex >= 0 ? visibleModels[activeIndex] : undefined;
        if (highlighted) {
          selectModel(highlighted);
        } else {
          closeList(true);
        }
      }
      return;
    }

    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      closeList(true);
    }
  });

  clearBtn.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });
  clearBtn.addEventListener("click", () => {
    input.value = "";
    syncClearButton();
    activeIndex = -1;
    options.onValueChange("", canShowList ? "deferred" : "debounced");
    haptics.selection();
    input.focus({ preventScroll: true });
    openList();
  });

  document.addEventListener?.(
    "pointerdown",
    (event) => {
      if (isOpen && !isInsideElement([inputRow, listbox], event.target)) {
        closeList(true);
      }
    },
    { signal: options.signal },
  );

  document.addEventListener?.(
    "focusin",
    (event) => {
      if (isOpen && !isInsideElement([inputRow, listbox], event.target)) {
        closeList(true);
      }
    },
    { signal: options.signal },
  );

  syncMetaRow();
  return [inputRow, metaRow, listbox];
}

function createNumericSettingRow(
  ctx: ScreenContext,
  options: {
    label: string;
    key:
      | "karmaConfidenceThreshold"
      | "karmaWarningThreshold"
      | "karmaCooldownThreshold"
      | "karmaCooldownMinutes"
      | "karmaRecoveryPerDay"
      | "karmaRecoveryPauseHours"
      | "karmaPenaltyMild"
      | "karmaPenaltyModerate"
      | "karmaPenaltySevere"
      | "karmaFirstBlockDays"
      | "karmaSecondBlockDays"
      | "karmaProbationScore";
    unit: string;
  },
): HTMLElement {
  const val = ctx.data.draft[options.key];
  return createInputRow({
    label: options.label,
    fieldKey: options.key,
    value: Number.isFinite(val) ? String(val) : "",
    unit: options.unit,
    inputMode: "numeric",
    error: Boolean(ctx.errors[options.key]),
    onInput: (raw) => {
      ctx.updateDraft(options.key, parseIntOrNaN(raw));
    },
    onBlur: ctx.flushSave,
  });
}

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

export function renderKarmaScreen(ctx: ScreenContext): HTMLElement {
  screenAbortController?.abort();
  screenAbortController = new AbortController();
  const signal = screenAbortController.signal;

  const container = el("div", "screen-inner");
  const {
    draft,
    saved,
    karmaUsers,
    karmaUsersLoaded,
    karmaUsersLoading,
    karmaUsersError,
    decisionModels,
    decisionModelsAvailable,
    decisionModelsLoading,
  } = ctx.data;

  container.appendChild(
    el("div", "tg-subscreen-heading", "Karma & Moderation"),
  );

  // Section 1: System & Evaluator
  const refreshModelsBtn = el(
    "button",
    "tg-text-btn",
    decisionModelsLoading ? "Refreshing…" : "Refresh",
  );
  refreshModelsBtn.type = "button";
  refreshModelsBtn.disabled = decisionModelsLoading;
  refreshModelsBtn.addEventListener("click", () => {
    haptics.impactLight();
    void ctx.loadDecisionModels(true);
  });

  const evaluatorRows: HTMLElement[] = [
    createToggleRow({
      label: "Karma System",
      subtitle: "Evaluate group messages and enforce cooldowns or blocks",
      checked: draft.karmaEnabled,
      onChange: (checked) => {
        ctx.updateDraft("karmaEnabled", checked, { rerender: true });
      },
    }),
    ...createDecisionModelCombobox({
      value: draft.karmaModel,
      savedValue: saved.karmaModel,
      models: decisionModels,
      available: decisionModelsAvailable,
      loading: decisionModelsLoading,
      initialError: ctx.errors.karmaModel,
      signal,
      onValueChange: (val, save) => {
        ctx.updateDraft("karmaModel", val, { save });
      },
      onBlur: ctx.flushSave,
    }),
    createNumericSettingRow(ctx, {
      label: "Confidence Threshold",
      key: "karmaConfidenceThreshold",
      unit: "%",
    }),
  ];

  const evaluatorErrorKeys = [
    "karmaEnabled",
    "karmaModel",
    "karmaConfidenceThreshold",
  ] as const;

  container.appendChild(
    createSection({
      header: "System & Evaluator",
      headerAction: refreshModelsBtn,
      rows: evaluatorRows,
      errorKeys: evaluatorErrorKeys,
      errorFooter: firstError(ctx.errors, evaluatorErrorKeys),
      footer:
        !decisionModelsAvailable && !decisionModelsLoading
          ? "Decision model catalog is unavailable; enter any OpenRouter model slug. Confidence threshold (50–99%) sets minimum certainty to penalize."
          : "Evaluates messages with an OpenRouter decision model. Confidence threshold (50–99%) sets minimum certainty to penalize.",
    }),
  );

  // Section 2: Tracked Users
  const refreshUsersBtn = el(
    "button",
    "tg-text-btn",
    karmaUsersLoading ? "Refreshing…" : "Refresh",
  );
  refreshUsersBtn.type = "button";
  refreshUsersBtn.disabled = karmaUsersLoading;
  refreshUsersBtn.addEventListener("click", () => {
    haptics.impactLight();
    void ctx.loadKarmaUsers(true);
  });

  const userRows: HTMLElement[] = [];
  if (karmaUsersLoading && !karmaUsersLoaded) {
    const loadingRow = el("div", "tg-row tg-row--empty");
    loadingRow.appendChild(
      el("span", "tg-row-subtitle", "Loading tracked users…"),
    );
    userRows.push(loadingRow);
  } else if (karmaUsersError && !karmaUsersLoaded) {
    const errRow = el("div", "tg-row tg-row--empty");
    errRow.appendChild(el("span", "tg-row-subtitle", karmaUsersError));
    userRows.push(errRow);
  } else if (karmaUsers.length === 0) {
    const emptyRow = el("div", "tg-row tg-row--empty");
    emptyRow.appendChild(
      el("span", "tg-row-subtitle", "No users tracked yet."),
    );
    userRows.push(emptyRow);
  } else {
    for (const user of karmaUsers) {
      const { value, tone } = formatUserRowValue(user);
      userRows.push(
        createNavRow({
          label: user.senderName || `User ${user.userId}`,
          subtitle: formatUserStatusSubtitle(user),
          value,
          valueTone: tone,
          onClick: () =>
            ctx.navigate({ name: "karma-user", userId: user.userId }),
        }),
      );
    }
  }

  // Inline lookup row to inspect any user ID
  const lookupRow = el("div", "tg-row tg-add-row");
  const lookupInput = el(
    "input",
    `tg-inline-input tg-inline-input--left tg-inline-input--mono${
      lookupError ? " tg-inline-input--error" : ""
    }`,
  );
  lookupInput.type = "text";
  lookupInput.inputMode = "numeric";
  lookupInput.placeholder = "Inspect user ID (e.g. 123456789)";
  lookupInput.value = lookupDraft;
  lookupInput.autocapitalize = "off";
  lookupInput.autocomplete = "off";
  lookupInput.spellcheck = false;
  lookupInput.setAttribute("aria-label", "Inspect user ID");

  const inspectBtn = el("button", "tg-primary-btn-sm", "Inspect");
  inspectBtn.type = "button";

  const submitLookup = (): void => {
    const raw = lookupInput.value.trim();
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed <= 0) {
      lookupError = "Enter a valid positive Telegram user ID (e.g. 123456789).";
      haptics.error();
      ctx.rerender();
      return;
    }
    lookupDraft = "";
    lookupError = undefined;
    haptics.impactLight();
    ctx.navigate({ name: "karma-user", userId: parsed });
  };

  lookupInput.addEventListener("input", () => {
    lookupDraft = lookupInput.value;
    if (lookupError) {
      lookupError = undefined;
    }
  });
  lookupInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitLookup();
    }
  });
  inspectBtn.addEventListener("click", submitLookup);

  lookupRow.append(lookupInput, inspectBtn);
  userRows.push(lookupRow);

  container.appendChild(
    createSection({
      header:
        karmaUsers.length > 0
          ? `Tracked Users (${karmaUsers.length})`
          : "Tracked Users",
      headerAction: refreshUsersBtn,
      rows: userRows,
      errorFooter: lookupError,
      footer:
        "Tap a user or enter a Telegram user ID to inspect or adjust karma.",
    }),
  );

  // Section 3: Thresholds & Recovery
  const thresholdErrorKeys = [
    "karmaWarningThreshold",
    "karmaCooldownThreshold",
    "karmaCooldownMinutes",
    "karmaRecoveryPerDay",
    "karmaRecoveryPauseHours",
  ] as const;

  container.appendChild(
    createSection({
      header: "Thresholds & Recovery",
      rows: [
        createNumericSettingRow(ctx, {
          label: "Warning Threshold",
          key: "karmaWarningThreshold",
          unit: "pts",
        }),
        createNumericSettingRow(ctx, {
          label: "Cooldown Threshold",
          key: "karmaCooldownThreshold",
          unit: "pts",
        }),
        createNumericSettingRow(ctx, {
          label: "Cooldown Interval",
          key: "karmaCooldownMinutes",
          unit: "min",
        }),
        createNumericSettingRow(ctx, {
          label: "Recovery / Day",
          key: "karmaRecoveryPerDay",
          unit: "pts",
        }),
        createNumericSettingRow(ctx, {
          label: "Recovery Pause",
          key: "karmaRecoveryPauseHours",
          unit: "h",
        }),
      ],
      errorKeys: thresholdErrorKeys,
      errorFooter: firstError(ctx.errors, thresholdErrorKeys),
      footer:
        "Scores recover gradually after the pause window following an offense.",
    }),
  );

  // Section 4: Penalties & Escalation
  const penaltyErrorKeys = [
    "karmaPenaltyMild",
    "karmaPenaltyModerate",
    "karmaPenaltySevere",
    "karmaFirstBlockDays",
    "karmaSecondBlockDays",
    "karmaProbationScore",
  ] as const;

  container.appendChild(
    createSection({
      header: "Penalties & Escalation",
      rows: [
        createNumericSettingRow(ctx, {
          label: "Mild Penalty",
          key: "karmaPenaltyMild",
          unit: "pts",
        }),
        createNumericSettingRow(ctx, {
          label: "Moderate Penalty",
          key: "karmaPenaltyModerate",
          unit: "pts",
        }),
        createNumericSettingRow(ctx, {
          label: "Severe Penalty",
          key: "karmaPenaltySevere",
          unit: "pts",
        }),
        createNumericSettingRow(ctx, {
          label: "1st Cliff Block",
          key: "karmaFirstBlockDays",
          unit: "d",
        }),
        createNumericSettingRow(ctx, {
          label: "2nd Cliff Block",
          key: "karmaSecondBlockDays",
          unit: "d",
        }),
        createNumericSettingRow(ctx, {
          label: "Probation Score",
          key: "karmaProbationScore",
          unit: "pts",
        }),
      ],
      errorKeys: penaltyErrorKeys,
      errorFooter: firstError(ctx.errors, penaltyErrorKeys),
      footer:
        "Repeat offenses within 7 days escalate (×1 → ×1.2 → ×1.4 → ×1.75). Reaching 0 triggers a temporary block; the 3rd cliff is a permanent block.",
    }),
  );

  return container;
}

function getEventBadge(ev: KarmaEventRecord): {
  label: string;
  className: string;
} {
  switch (ev.kind) {
    case "offense":
      if (ev.severity === "severe") {
        return { label: "Severe", className: "tg-pill tg-pill--destructive" };
      }
      if (ev.severity === "moderate") {
        return { label: "Moderate", className: "tg-pill tg-pill--warn" };
      }
      return { label: "Mild", className: "tg-pill tg-pill--warn" };
    case "cliff":
      return { label: "Cliff", className: "tg-pill tg-pill--destructive" };
    case "admin_adjust":
      return {
        label: "Admin Adjust",
        className:
          ev.delta >= 0 ? "tg-pill tg-pill--ok" : "tg-pill tg-pill--warn",
      };
    case "admin_reset":
      return { label: "Admin Reset", className: "tg-pill tg-pill--ok" };
    case "admin_unblock":
      return { label: "Unblocked", className: "tg-pill tg-pill--ok" };
  }
}

function formatEventSummaryText(ev: KarmaEventRecord): string {
  if (ev.kind === "cliff") {
    return `→ ${formatScore(ev.scoreAfter)}`;
  }
  const parts = [`${formatDelta(ev.delta)} → ${formatScore(ev.scoreAfter)}`];
  if (ev.kind === "offense") {
    if (ev.category) {
      parts.push(ev.category);
    }
    if (ev.confidence !== null) {
      const pct =
        ev.confidence <= 1
          ? Math.round(ev.confidence * 100)
          : Math.round(ev.confidence);
      parts.push(`${pct}%`);
    }
    if (ev.multiplier !== null && ev.multiplier > 1) {
      parts.push(`×${ev.multiplier}`);
    }
  }
  return parts.join(" · ");
}

export function renderKarmaUserScreen(
  ctx: ScreenContext,
  userId: number,
): HTMLElement {
  if (lastDetailUserId !== userId) {
    lastDetailUserId = userId;
    scoreDraft = "";
    scoreError = undefined;
  }

  const container = el("div", "screen-inner");
  const detail = ctx.data.karmaUserDetails[userId];
  const listSummary = ctx.data.karmaUsers.find((u) => u.userId === userId);
  const heading =
    detail?.user.senderName || listSummary?.senderName || `User ${userId}`;

  container.appendChild(el("div", "tg-subscreen-heading", heading));

  if (!detail && ctx.data.karmaUserDetailLoading === userId) {
    const skelRows = [0, 1, 2].map(() => {
      const row = el("div", "tg-row");
      const bar = el("div", "tg-skeleton-bar");
      bar.style.width = "65%";
      bar.style.height = "16px";
      row.appendChild(bar);
      return row;
    });
    container.appendChild(
      createSection({ header: "Overview", rows: skelRows }),
    );
    return container;
  }

  if (!detail) {
    const empty = el("div", "tg-empty-inline");
    empty.appendChild(el("h3", "tg-state-title", "User Unavailable"));
    empty.appendChild(
      el(
        "p",
        "tg-state-desc",
        ctx.data.karmaUserDetailError ??
          "Could not load karma details for this user.",
      ),
    );
    const retryBtn = el("button", "tg-state-btn", "Try Again");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      void ctx.loadKarmaUserDetail(userId, true);
    });
    empty.appendChild(retryBtn);
    container.appendChild(empty);
    return container;
  }

  const { user, tracked, events } = detail;
  const overviewStatus = formatOverviewStatus(user);

  // Overview section
  container.appendChild(
    createSection({
      header: "Overview",
      rows: [
        createInfoRow({
          label: "Status",
          value: overviewStatus.value,
          tone: overviewStatus.tone,
        }),
        createInfoRow({
          label: "Score",
          value: `${formatScore(user.score)} / 100`,
        }),
        createInfoRow({
          label: "Strikes",
          value: String(user.strikeCount),
        }),
        createInfoRow({
          label: "User ID",
          value: String(user.userId),
          monospace: true,
          onCopy: () => {
            void navigator.clipboard
              ?.writeText(String(user.userId))
              .then(() => ctx.showToast("User ID copied"))
              .catch(() => {});
          },
        }),
        createInfoRow({
          label: "Last Offense",
          value:
            user.lastOffenseAt !== null
              ? formatRelativeTime(user.lastOffenseAt)
              : "None",
        }),
      ],
      footer: tracked
        ? "Tap User ID to copy."
        : "Not tracked yet — default score is 100. Tap User ID to copy.",
    }),
  );

  // Manual Adjustment section
  const quickRow = el("div", "tg-row tg-karma-quick-row");
  for (const delta of QUICK_DELTAS) {
    const btn = el(
      "button",
      `tg-karma-quick-btn ${
        delta < 0 ? "tg-karma-quick-btn--destructive" : "tg-karma-quick-btn--ok"
      }`,
      delta > 0 ? `+${delta}` : String(delta),
    );
    btn.type = "button";
    btn.disabled = ctx.data.karmaUserBusy;
    btn.addEventListener("click", () => {
      haptics.impactLight();
      void ctx.adjustKarmaUser(userId, { delta });
    });
    quickRow.appendChild(btn);
  }

  const exactRow = el("div", "tg-row tg-add-row");
  const scoreInput = el(
    "input",
    `tg-inline-input tg-inline-input--left tg-inline-input--mono${
      scoreError ? " tg-inline-input--error" : ""
    }`,
  );
  scoreInput.type = "text";
  scoreInput.inputMode = "decimal";
  scoreInput.placeholder = "Set score (0–100)";
  scoreInput.value = scoreDraft;
  scoreInput.disabled = ctx.data.karmaUserBusy;
  scoreInput.autocapitalize = "off";
  scoreInput.autocomplete = "off";
  scoreInput.spellcheck = false;
  scoreInput.setAttribute("aria-label", "Set exact score");

  const applyBtn = el("button", "tg-primary-btn-sm", "Apply");
  applyBtn.type = "button";
  applyBtn.disabled = ctx.data.karmaUserBusy;

  const submitExactScore = (): void => {
    const raw = scoreInput.value.trim();
    const parsed = Number(raw);
    if (
      !/^\d+(?:\.\d+)?$/.test(raw) ||
      !Number.isFinite(parsed) ||
      parsed < 0 ||
      parsed > 100
    ) {
      scoreError = "Enter a score between 0 and 100.";
      haptics.error();
      ctx.rerender();
      return;
    }
    scoreError = undefined;
    haptics.selection();
    void ctx.adjustKarmaUser(userId, { score: parsed }).then((ok) => {
      if (ok && lastDetailUserId === userId) {
        scoreDraft = "";
        ctx.rerender();
      }
    });
  };

  scoreInput.addEventListener("input", () => {
    scoreDraft = scoreInput.value;
    if (scoreError) {
      scoreError = undefined;
    }
  });
  scoreInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitExactScore();
    }
  });
  applyBtn.addEventListener("click", submitExactScore);
  exactRow.append(scoreInput, applyBtn);

  const adjustmentRows: HTMLElement[] = [quickRow, exactRow];
  if (user.status === "blocked") {
    adjustmentRows.push(
      createActionRow({
        label: "Unblock User",
        tone: "accent",
        disabled: ctx.data.karmaUserBusy,
        onClick: () => {
          haptics.impactLight();
          void ctx.adjustKarmaUser(userId, { unblock: true });
        },
      }),
    );
  }
  adjustmentRows.push(
    createActionRow({
      label: "Reset Karma to 100…",
      tone: "destructive",
      disabled: ctx.data.karmaUserBusy,
      onClick: () => {
        void ctx.resetKarmaUser(userId);
      },
    }),
  );

  container.appendChild(
    createSection({
      header: "Manual Adjustment",
      rows: adjustmentRows,
      errorFooter: scoreError,
      footer:
        "Adjustments apply immediately. Setting a score above 0 clears active blocks.",
    }),
  );

  // History section
  const historyRows: HTMLElement[] = [];
  if (events.length === 0) {
    const emptyRow = el("div", "tg-row tg-row--empty");
    emptyRow.appendChild(
      el("span", "tg-row-subtitle", "No karma events recorded yet."),
    );
    historyRows.push(emptyRow);
  } else {
    for (const ev of events) {
      const item = el("div", "tg-event-item");
      const meta = el("div", "tg-event-meta");

      const left = el("span", "tg-karma-event-left");
      const badge = getEventBadge(ev);
      left.appendChild(el("span", badge.className, badge.label));
      left.appendChild(el("span", "", formatEventSummaryText(ev)));

      meta.append(left, el("span", "", formatRelativeTime(ev.createdAt)));
      item.appendChild(meta);

      if (ev.excerpt) {
        item.appendChild(el("div", "tg-event-body", ev.excerpt));
      }
      historyRows.push(item);
    }
  }

  container.appendChild(
    createSection({
      header: events.length > 0 ? `History (${events.length})` : "History",
      rows: historyRows,
    }),
  );

  return container;
}
