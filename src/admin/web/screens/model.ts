import type {
  AgentImageDetail,
  AgentReasoningEffort,
  AgentServiceTier,
} from "../../../agent.ts";
import type { AdminModelInfo } from "../../types.ts";
import {
  createNavRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
  openSheet,
} from "../components.ts";
import {
  filterModelSuggestions,
  formatCompactNumber,
  formatProviderSummaryValue,
  formatReasoningEffortLabel,
  formatServiceTierLabel,
} from "../state.ts";
import { haptics } from "../tg.ts";
import type { DraftSaveMode, ScreenContext } from "./context-types.ts";

const SUGGESTION_CHECKMARK_SVG = `<svg class="tg-model-option-check" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4 8-8.5"/></svg>`;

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

interface PickerOption<T> {
  value: T;
  label: string;
  subtitle: string;
}

function getReasoningEffortOptions(
  mode: "primary" | "compaction",
): ReadonlyArray<PickerOption<AgentReasoningEffort | null>> {
  return [
    {
      value: null,
      label: "Default",
      subtitle: "Use the model's built-in reasoning setting",
    },
    {
      value: "none",
      label: mode === "compaction" ? "Off (Recommended)" : "Off",
      subtitle:
        mode === "compaction"
          ? "Disable reasoning for fast, low-cost summaries"
          : "Disable reasoning tokens when supported",
    },
    {
      value: "minimal",
      label: "Minimal",
      subtitle: "Lightest reasoning pass for quick replies",
    },
    {
      value: "low",
      label: "Low",
      subtitle: "Brief reasoning with low latency and cost",
    },
    {
      value: "medium",
      label: "Medium",
      subtitle: "Balanced reasoning depth and response speed",
    },
    {
      value: "high",
      label: "High",
      subtitle: "Thorough reasoning for complex questions",
    },
    {
      value: "xhigh",
      label: "XHigh",
      subtitle: "Extended reasoning for hard tasks",
    },
    {
      value: "max",
      label: "Max",
      subtitle: "Maximum reasoning budget supported by the model",
    },
  ];
}

const SERVICE_TIER_OPTIONS: ReadonlyArray<PickerOption<AgentServiceTier>> = [
  {
    value: "auto",
    label: "Auto",
    subtitle: "Let OpenRouter choose the best available tier",
  },
  {
    value: "default",
    label: "Standard",
    subtitle: "Regular capacity and standard pricing",
  },
  {
    value: "flex",
    label: "Flex",
    subtitle: "Lower cost with higher latency when available",
  },
  {
    value: "priority",
    label: "Priority",
    subtitle: "Faster queue and lower latency at priority rates",
  },
  {
    value: "ultrafast",
    label: "Ultrafast",
    subtitle: "Fastest endpoints first, falling back to priority",
  },
];

function openOptionSheet<T>(options: {
  host: HTMLElement;
  opener: HTMLElement;
  title: string;
  ariaLabel: string;
  items: ReadonlyArray<PickerOption<T>>;
  selected: T;
  footer?: string | undefined;
  onSelect: (value: T) => void;
}): void {
  openSheet(options.host, options.opener, options.title, (sheet, dismiss) => {
    const group = el("div", "tg-section");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", options.ariaLabel);
    for (const item of options.items) {
      group.appendChild(
        createRadioRow({
          label: item.label,
          subtitle: item.subtitle,
          selected: item.value === options.selected,
          onSelect: () => {
            dismiss();
            options.onSelect(item.value);
          },
        }),
      );
    }
    sheet.appendChild(group);
    if (options.footer) {
      sheet.appendChild(el("p", "tg-section-footer", options.footer));
    }
  });
}

let screenAbortController: AbortController | null = null;

export function cleanupModelScreen(): void {
  screenAbortController?.abort();
  screenAbortController = null;
}

function formatResolvedModelSummary(model: AdminModelInfo): string {
  const parts = [model.name];
  if (model.contextLength !== null) {
    parts.push(`${formatCompactNumber(model.contextLength)} ctx`);
  }
  if (model.supportsImages) {
    parts.push("Vision");
  }
  return parts.join(" · ");
}

function createModelCombobox(options: {
  field: "model" | "compactionModel";
  value: string;
  getSavedValue: () => string | null;
  placeholder: string;
  catalog: readonly AdminModelInfo[];
  catalogById: ReadonlyMap<string, AdminModelInfo>;
  catalogStatus: ScreenContext["data"]["modelCatalogStatus"];
  initialError?: string | undefined;
  signal: AbortSignal;
  onValueChange: (value: string, save: DraftSaveMode) => void;
  onBlur?: (() => void) | undefined;
}): {
  elements: HTMLElement[];
} {
  const listboxId = `model-listbox-${options.field}`;
  const canShowList =
    options.catalogStatus === "ready" ||
    options.catalogStatus === "loading" ||
    options.catalog.length > 0;
  let isOpen = false;
  let activeIndex = -1;
  let visibleModels: AdminModelInfo[] = [];

  const inputRow = el("div", "tg-row tg-model-combobox-row");
  const inputWrap = el("div", "tg-model-input-wrap");

  const input = el(
    "input",
    `tg-inline-input tg-inline-input--left tg-inline-input--mono tg-model-input${
      options.initialError ? " tg-inline-input--error" : ""
    }`,
  );
  input.type = "text";
  input.value = options.value;
  input.placeholder = options.placeholder;
  input.autocomplete = "off";
  input.autocapitalize = "off";
  input.spellcheck = false;
  input.setAttribute("autocorrect", "off");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", listboxId);
  input.dataset.modelField = options.field;
  input.dataset.fieldKey = options.field;

  const clearBtn = el("button", "tg-model-clear-btn", "×");
  clearBtn.type = "button";
  clearBtn.setAttribute("aria-label", "Clear model");
  clearBtn.hidden = input.value.length === 0;

  inputWrap.append(input, clearBtn);
  inputRow.appendChild(inputWrap);

  const metaRow = el("div", "tg-model-meta");
  metaRow.hidden = true;

  const listbox = el("div", "tg-model-listbox");
  listbox.id = listboxId;
  listbox.setAttribute("role", "listbox");
  listbox.setAttribute("aria-label", "OpenRouter models");
  listbox.hidden = true;

  const syncClearButton = (): void => {
    clearBtn.hidden = input.value.length === 0;
  };

  const syncMetaRow = (): void => {
    if (isOpen || options.catalogStatus !== "ready") {
      metaRow.hidden = true;
      return;
    }
    const trimmed = input.value.trim();
    const matched = options.catalogById.get(trimmed);
    if (matched) {
      metaRow.textContent = formatResolvedModelSummary(matched);
      metaRow.hidden = false;
      return;
    }
    const savedValue = options.getSavedValue();
    if (
      trimmed.length > 0 &&
      savedValue !== null &&
      trimmed === savedValue.trim()
    ) {
      metaRow.textContent = "Not in current OpenRouter catalog";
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
      options.onBlur?.();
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

    if (options.catalogStatus === "loading" && options.catalog.length === 0) {
      visibleModels = [];
      activeIndex = -1;
      listbox.appendChild(
        el("div", "tg-model-empty", "Loading OpenRouter models…"),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    visibleModels = filterModelSuggestions(options.catalog, input.value, 30);
    if (visibleModels.length === 0) {
      activeIndex = -1;
      listbox.appendChild(
        el("div", "tg-model-empty", "No matching OpenRouter models"),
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
      if (model.supportsImages) {
        badges.appendChild(
          el("span", "tg-model-badge tg-model-badge--vision", "Vision"),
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
        // Prevent blur before click so touch & desktop taps always select cleanly.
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

  const isInsideCombobox = (target: EventTarget | null): boolean =>
    target instanceof Node &&
    (inputRow.contains(target) || listbox.contains(target));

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
    if (isInsideCombobox(event.relatedTarget)) {
      return;
    }
    options.onBlur?.();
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
        activeIndex = Math.max(0, options.catalog.length - 1);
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

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (isOpen && !isInsideCombobox(event.target)) {
        closeList(true);
      }
    },
    { signal: options.signal },
  );

  document.addEventListener(
    "focusin",
    (event) => {
      if (isOpen && !isInsideCombobox(event.target)) {
        closeList(true);
      }
    },
    { signal: options.signal },
  );

  syncMetaRow();

  return {
    elements: [inputRow, metaRow, listbox],
  };
}

function formatInheritedLabel(model: string, provider: string | null): string {
  return provider ? `Inheriting ${model} · ${provider}` : `Inheriting ${model}`;
}

function formatProviderSubtitle(
  provider: string | null,
  allowFallbacks: boolean,
): string | undefined {
  if (!provider) {
    return undefined;
  }
  return `${provider} · ${allowFallbacks ? "Fallbacks allowed" : "Strict pin"}`;
}

export function renderModelScreen(ctx: ScreenContext): HTMLElement {
  screenAbortController?.abort();
  screenAbortController = new AbortController();
  const signal = screenAbortController.signal;

  const container = el("div", "screen-inner");
  const sheetHost = el("div");
  const { draft, modelCatalog, modelCatalogStatus, modelEndpointsByModel } =
    ctx.data;

  const catalogById = new Map<string, AdminModelInfo>();
  for (const item of modelCatalog) {
    catalogById.set(item.id, item);
  }

  container.appendChild(el("div", "tg-subscreen-heading", "AI & Model"));

  // Primary Model Section
  const primarySection = createSection({
    header: "Primary Model",
    rows: [],
    errorKeys: [
      "model",
      "modelProvider",
      "modelReasoningEffort",
      "modelServiceTier",
    ],
    errorFooter:
      ctx.errors.model ??
      ctx.errors.modelProvider ??
      ctx.errors.modelReasoningEffort ??
      ctx.errors.modelServiceTier,
  });
  const primaryCard = primarySection.querySelector(
    ".tg-section",
  ) as HTMLElement;

  let compactionToggleSubtitleEl: HTMLElement | null = null;

  const primaryCombobox = createModelCombobox({
    field: "model",
    value: draft.model,
    getSavedValue: () => ctx.data.saved.model,
    placeholder: "provider/model-name",
    catalog: modelCatalog,
    catalogById,
    catalogStatus: modelCatalogStatus,
    initialError: ctx.errors.model,
    signal,
    onValueChange: (val, save) => {
      const trimmed = val.trim();
      const switchedModel =
        trimmed !== ctx.data.draft.model.trim() &&
        (save === "immediate" || catalogById.has(trimmed));
      if (switchedModel && ctx.data.draft.modelProvider !== null) {
        ctx.updateDraftBatch(
          { model: val, modelProvider: null },
          { rerender: save === "immediate", save },
        );
        if (save === "immediate") {
          ctx.showToast("Provider pin cleared for new model");
        }
      } else {
        ctx.updateDraft("model", val, { save });
      }
      if (switchedModel && trimmed) {
        void ctx.loadModelEndpoints(trimmed);
      }
      if (
        ctx.data.draft.compactionModel === null &&
        compactionToggleSubtitleEl
      ) {
        compactionToggleSubtitleEl.textContent = formatInheritedLabel(
          val,
          ctx.data.draft.modelProvider,
        );
      }
    },
    onBlur: ctx.flushSave,
  });

  primaryCard.append(...primaryCombobox.elements);
  const primaryEndpoints = modelEndpointsByModel.get(
    draft.model.trim(),
  )?.endpoints;
  const primaryProviderRow = createNavRow({
    label: "Provider",
    subtitle: formatProviderSubtitle(
      draft.modelProvider,
      draft.modelProviderAllowFallbacks,
    ),
    value: formatProviderSummaryValue(draft.modelProvider, primaryEndpoints),
    valueTone: draft.modelProvider ? "accent" : "default",
    onClick: () => ctx.navigate({ name: "provider", target: "primary" }),
  });
  primaryProviderRow.classList.add("tg-model-provider-row");
  primaryCard.appendChild(primaryProviderRow);

  const primaryEffortRow = createNavRow({
    label: "Reasoning Effort",
    value: formatReasoningEffortLabel(draft.modelReasoningEffort),
    valueTone: draft.modelReasoningEffort !== null ? "accent" : "default",
    onClick: () => {
      openOptionSheet({
        host: sheetHost,
        opener: primaryEffortRow,
        title: "Reasoning Effort",
        ariaLabel: "Primary model reasoning effort",
        items: getReasoningEffortOptions("primary"),
        selected: draft.modelReasoningEffort,
        footer:
          "Models that do not support the selected effort level automatically fall back to their default.",
        onSelect: (value) => {
          ctx.updateDraft("modelReasoningEffort", value, {
            rerender: true,
            save: "immediate",
          });
        },
      });
    },
  });
  primaryEffortRow.setAttribute("aria-haspopup", "dialog");
  primaryCard.appendChild(primaryEffortRow);

  const primaryTierRow = createNavRow({
    label: "Service Tier",
    value: formatServiceTierLabel(draft.modelServiceTier),
    valueTone: draft.modelServiceTier !== "auto" ? "accent" : "default",
    onClick: () => {
      openOptionSheet({
        host: sheetHost,
        opener: primaryTierRow,
        title: "Service Tier",
        ariaLabel: "Primary model service tier",
        items: SERVICE_TIER_OPTIONS,
        selected: draft.modelServiceTier,
        footer:
          "Priority and Ultrafast reduce latency at higher per-token rates when supported by the provider.",
        onSelect: (value) => {
          ctx.updateDraft("modelServiceTier", value, {
            rerender: true,
            save: "immediate",
          });
        },
      });
    },
  });
  primaryTierRow.setAttribute("aria-haspopup", "dialog");
  primaryCard.appendChild(primaryTierRow);

  if (modelCatalogStatus === "loading") {
    const statusWrap = el("div");
    statusWrap.appendChild(
      el("p", "tg-section-footer", "Loading OpenRouter models…"),
    );
    primarySection.appendChild(statusWrap);
  } else if (modelCatalogStatus === "unavailable") {
    const row = el("div", "tg-section-footer-row");
    row.appendChild(
      el(
        "span",
        undefined,
        "OpenRouter model catalog is unavailable. Basic model ID validation is active.",
      ),
    );
    const retryBtn = el("button", "tg-model-retry-btn", "Retry");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      void ctx.loadModelCatalog({ force: true });
    });
    row.appendChild(retryBtn);
    primarySection.appendChild(row);
  }
  container.appendChild(primarySection);

  // Compaction Model Section
  const inheritsPrimary = draft.compactionModel === null;
  const compactionToggleRow = createToggleRow({
    label: "Use Primary Model",
    subtitle: inheritsPrimary
      ? formatInheritedLabel(draft.model, draft.modelProvider)
      : "Using dedicated model for memory compaction",
    checked: inheritsPrimary,
    onChange: (checked) => {
      if (checked) {
        ctx.updateDraftBatch(
          { compactionModel: null, compactionProvider: null },
          { rerender: true },
        );
      } else {
        const nextCompactionModel =
          ctx.data.defaults.compactionModel ?? draft.model;
        ctx.updateDraft("compactionModel", nextCompactionModel, {
          rerender: true,
        });
        if (nextCompactionModel.trim()) {
          void ctx.loadModelEndpoints(nextCompactionModel.trim());
        }
      }
    },
  });
  compactionToggleSubtitleEl =
    compactionToggleRow.querySelector(".tg-row-subtitle");

  const compactionRows: HTMLElement[] = [compactionToggleRow];
  const compactionSection = createSection({
    header: "Compaction Model",
    rows: compactionRows,
    errorKeys: [
      "compactionModel",
      "compactionProvider",
      "compactionReasoningEffort",
      "compactionServiceTier",
    ],
    errorFooter:
      ctx.errors.compactionModel ??
      ctx.errors.compactionProvider ??
      ctx.errors.compactionReasoningEffort ??
      ctx.errors.compactionServiceTier,
    footer:
      "Used to summarize older group messages into Tier 1 episodes and Tier 2 archives.",
  });
  const compactionCard = compactionSection.querySelector(
    ".tg-section",
  ) as HTMLElement;

  if (!inheritsPrimary) {
    const compactionCombobox = createModelCombobox({
      field: "compactionModel",
      value: draft.compactionModel ?? "",
      getSavedValue: () => ctx.data.saved.compactionModel,
      placeholder: "provider/fast-summary-model",
      catalog: modelCatalog,
      catalogById,
      catalogStatus: modelCatalogStatus,
      initialError: ctx.errors.compactionModel,
      signal,
      onValueChange: (val, save) => {
        const trimmed = val.trim();
        const prev = ctx.data.draft.compactionModel?.trim() ?? "";
        const switchedModel =
          trimmed !== prev &&
          (save === "immediate" || catalogById.has(trimmed));
        if (switchedModel && ctx.data.draft.compactionProvider !== null) {
          ctx.updateDraftBatch(
            { compactionModel: val, compactionProvider: null },
            { rerender: save === "immediate", save },
          );
          if (save === "immediate") {
            ctx.showToast("Provider pin cleared for new compaction model");
          }
        } else {
          ctx.updateDraft("compactionModel", val, { save });
        }
        if (switchedModel && trimmed) {
          void ctx.loadModelEndpoints(trimmed);
        }
      },
      onBlur: ctx.flushSave,
    });
    compactionCard.append(...compactionCombobox.elements);

    const compactionModelId = (draft.compactionModel ?? "").trim();
    const compactionEndpoints =
      modelEndpointsByModel.get(compactionModelId)?.endpoints;
    const compactionProviderRow = createNavRow({
      label: "Provider",
      subtitle: formatProviderSubtitle(
        draft.compactionProvider,
        draft.compactionProviderAllowFallbacks,
      ),
      value: formatProviderSummaryValue(
        draft.compactionProvider,
        compactionEndpoints,
      ),
      valueTone: draft.compactionProvider ? "accent" : "default",
      onClick: () => ctx.navigate({ name: "provider", target: "compaction" }),
    });
    compactionProviderRow.classList.add("tg-model-provider-row");
    compactionCard.appendChild(compactionProviderRow);
  }

  const compactionEffortRow = createNavRow({
    label: "Reasoning Effort",
    value: formatReasoningEffortLabel(draft.compactionReasoningEffort),
    valueTone:
      draft.compactionReasoningEffort !== "none" ? "accent" : "default",
    onClick: () => {
      openOptionSheet({
        host: sheetHost,
        opener: compactionEffortRow,
        title: "Compaction Effort",
        ariaLabel: "Compaction model reasoning effort",
        items: getReasoningEffortOptions("compaction"),
        selected: draft.compactionReasoningEffort,
        footer:
          "Off disables reasoning during memory compaction for faster, lower-cost summaries.",
        onSelect: (value) => {
          ctx.updateDraft("compactionReasoningEffort", value, {
            rerender: true,
            save: "immediate",
          });
        },
      });
    },
  });
  compactionEffortRow.setAttribute("aria-haspopup", "dialog");
  compactionCard.appendChild(compactionEffortRow);

  const compactionTierRow = createNavRow({
    label: "Service Tier",
    value: formatServiceTierLabel(draft.compactionServiceTier),
    valueTone: draft.compactionServiceTier !== "auto" ? "accent" : "default",
    onClick: () => {
      openOptionSheet({
        host: sheetHost,
        opener: compactionTierRow,
        title: "Compaction Tier",
        ariaLabel: "Compaction model service tier",
        items: SERVICE_TIER_OPTIONS,
        selected: draft.compactionServiceTier,
        footer:
          "Background compaction is independent of primary replies; Auto or Flex avoids priority billing.",
        onSelect: (value) => {
          ctx.updateDraft("compactionServiceTier", value, {
            rerender: true,
            save: "immediate",
          });
        },
      });
    },
  });
  compactionTierRow.setAttribute("aria-haspopup", "dialog");
  compactionCard.appendChild(compactionTierRow);

  container.appendChild(compactionSection);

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

  container.appendChild(sheetHost);
  return container;
}
