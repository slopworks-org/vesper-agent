import type {
  AgentImageDetail,
  AgentReasoningEffort,
  AgentServiceTier,
} from "../../../agent.ts";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminModelInfo } from "../../types.ts";
import {
  createInfoRow,
  createNavRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
  openSheet,
  type ValueTone,
} from "../components.ts";
import {
  filterModelSuggestions,
  formatCompactNumber,
  formatProviderSummaryValue,
  formatReasoningEffortLabel,
  formatServiceTierLabel,
  isReasoningEffortCompatible,
  isServiceTierCompatible,
  type ModelEndpointsEntry,
  resolveModelReasoningCapabilities,
  resolveModelServiceTierCapabilities,
} from "../state.ts";
import { haptics } from "../tg.ts";
import type { DraftSaveMode, ScreenContext } from "./context-types.ts";

const SUGGESTION_CHECKMARK_SVG = `<svg class="tg-model-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true"><path d="m4 12.5 5.3 5.3L20 6.5" stroke-width="2.7"/></svg>`;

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

const EFFORT_OPTION_META: Record<
  AgentReasoningEffort,
  {
    label: string;
    subtitle: string;
    compactionLabel?: string;
    compactionSubtitle?: string;
  }
> = {
  none: {
    label: "Off",
    subtitle: "Disable reasoning tokens when supported",
    compactionLabel: "Off (Recommended)",
    compactionSubtitle: "Disable reasoning for fast, low-cost summaries",
  },
  minimal: {
    label: "Minimal",
    subtitle: "Lightest reasoning pass for quick replies",
  },
  low: {
    label: "Low",
    subtitle: "Brief reasoning with low latency and cost",
  },
  medium: {
    label: "Medium",
    subtitle: "Balanced reasoning depth and response speed",
  },
  high: {
    label: "High",
    subtitle: "Thorough reasoning for complex questions",
  },
  xhigh: {
    label: "XHigh",
    subtitle: "Extended reasoning for hard tasks",
  },
  max: {
    label: "Max",
    subtitle: "Maximum reasoning budget supported by the model",
  },
};

const SERVICE_TIER_META: Record<
  AgentServiceTier,
  { label: string; subtitle: string }
> = {
  auto: {
    label: "Auto",
    subtitle: "Let OpenRouter choose the best available tier",
  },
  default: {
    label: "Standard",
    subtitle: "Regular capacity and standard pricing",
  },
  flex: {
    label: "Flex",
    subtitle: "Lower cost with higher latency when available",
  },
  priority: {
    label: "Priority",
    subtitle: "Faster queue and lower latency at priority rates",
  },
  ultrafast: {
    label: "Ultrafast",
    subtitle: "Fastest endpoints first, falling back to priority",
  },
};

function buildReasoningEffortOptions(
  mode: "primary" | "compaction",
  model: AdminModelInfo | undefined,
  currentValue: AgentReasoningEffort | null,
): {
  items: PickerOption<AgentReasoningEffort | null>[];
  footer: string;
} {
  const caps = resolveModelReasoningCapabilities(model);
  const items: PickerOption<AgentReasoningEffort | null>[] = [
    {
      value: null,
      label: caps.defaultLabel,
      subtitle: "Use the model's built-in reasoning setting",
    },
  ];

  for (const effort of caps.allowedEfforts) {
    const meta = EFFORT_OPTION_META[effort];
    items.push({
      value: effort,
      label:
        mode === "compaction" && meta.compactionLabel
          ? meta.compactionLabel
          : meta.label,
      subtitle:
        mode === "compaction" && meta.compactionSubtitle
          ? meta.compactionSubtitle
          : meta.subtitle,
    });
  }

  if (
    currentValue !== null &&
    !isReasoningEffortCompatible(model, currentValue)
  ) {
    items.push({
      value: currentValue,
      label: `${formatReasoningEffortLabel(currentValue)} (Unsupported)`,
      subtitle: "Not supported by this model — falls back to default",
    });
  }

  const footer = !caps.supported
    ? "This model does not support reasoning effort overrides."
    : caps.mandatory
      ? "This model requires reasoning; Off is not available."
      : mode === "compaction"
        ? "Off disables reasoning during memory compaction for faster, lower-cost summaries."
        : model?.reasoning
          ? "Options reflect the reasoning effort levels supported by this model."
          : "Models that do not support the selected effort level automatically fall back to their default.";

  return { items, footer };
}

function buildServiceTierOptions(
  mode: "primary" | "compaction",
  entry: ModelEndpointsEntry | undefined,
  currentValue: AgentServiceTier,
): {
  items: PickerOption<AgentServiceTier>[];
  footer: string;
} {
  const caps = resolveModelServiceTierCapabilities(entry);
  const items: PickerOption<AgentServiceTier>[] = caps.allowedTiers.map(
    (tier) => ({
      value: tier,
      label: SERVICE_TIER_META[tier].label,
      subtitle: SERVICE_TIER_META[tier].subtitle,
    }),
  );

  if (!isServiceTierCompatible(entry, currentValue)) {
    items.push({
      value: currentValue,
      label: `${formatServiceTierLabel(currentValue)} (Unavailable)`,
      subtitle: "No endpoints with this tier are listed for this model",
    });
  }

  const footer =
    mode === "compaction"
      ? "Background compaction is independent of primary replies; Auto or Flex avoids priority billing."
      : caps.known
        ? "Options reflect the service tiers currently available for this model."
        : "Priority and Ultrafast reduce latency at higher per-token rates when supported by the provider.";

  return { items, footer };
}

function createReasoningEffortRow(options: {
  mode: "primary" | "compaction";
  model: AdminModelInfo | undefined;
  currentValue: AgentReasoningEffort | null;
  sheetHost: HTMLElement;
  onSelect: (value: AgentReasoningEffort | null) => void;
}): HTMLElement {
  const caps = resolveModelReasoningCapabilities(options.model);
  const compatible = isReasoningEffortCompatible(
    options.model,
    options.currentValue,
  );

  if (!caps.supported && options.currentValue === null) {
    return createInfoRow({
      label: "Reasoning Effort",
      value: "Not supported",
    });
  }

  const valueText = !compatible
    ? `${formatReasoningEffortLabel(options.currentValue)} · Unsupported`
    : options.currentValue === null
      ? caps.defaultLabel
      : formatReasoningEffortLabel(options.currentValue);

  let valueTone: ValueTone = "default";
  if (!compatible) {
    valueTone = "warn";
  } else if (options.mode === "primary") {
    valueTone = options.currentValue !== null ? "accent" : "default";
  } else {
    const compactionDefault: AgentReasoningEffort | null =
      caps.allowedEfforts.includes("none") ? "none" : null;
    valueTone =
      options.currentValue !== compactionDefault ? "accent" : "default";
  }

  const row = createNavRow({
    label: "Reasoning Effort",
    value: valueText,
    valueTone,
    onClick: () => {
      const { items, footer } = buildReasoningEffortOptions(
        options.mode,
        options.model,
        options.currentValue,
      );
      openOptionSheet({
        host: options.sheetHost,
        opener: row,
        title:
          options.mode === "compaction"
            ? "Compaction Effort"
            : "Reasoning Effort",
        ariaLabel:
          options.mode === "compaction"
            ? "Compaction model reasoning effort"
            : "Primary model reasoning effort",
        items,
        selected: options.currentValue,
        footer,
        onSelect: options.onSelect,
      });
    },
  });
  row.setAttribute("aria-haspopup", "dialog");
  return row;
}

function createServiceTierRow(options: {
  mode: "primary" | "compaction";
  endpointsEntry: ModelEndpointsEntry | undefined;
  currentValue: AgentServiceTier;
  sheetHost: HTMLElement;
  onSelect: (value: AgentServiceTier) => void;
}): HTMLElement {
  const caps = resolveModelServiceTierCapabilities(options.endpointsEntry);
  const compatible = isServiceTierCompatible(
    options.endpointsEntry,
    options.currentValue,
  );

  if (
    caps.known &&
    !caps.hasSpecialTiers &&
    (options.currentValue === "auto" || options.currentValue === "default")
  ) {
    return createInfoRow({
      label: "Service Tier",
      value: "Standard only",
    });
  }

  const valueText = !compatible
    ? `${formatServiceTierLabel(options.currentValue)} · Unavailable`
    : formatServiceTierLabel(options.currentValue);
  const valueTone: ValueTone = !compatible
    ? "warn"
    : options.currentValue !== "auto"
      ? "accent"
      : "default";

  const row = createNavRow({
    label: "Service Tier",
    value: valueText,
    valueTone,
    onClick: () => {
      const { items, footer } = buildServiceTierOptions(
        options.mode,
        options.endpointsEntry,
        options.currentValue,
      );
      openOptionSheet({
        host: options.sheetHost,
        opener: row,
        title:
          options.mode === "compaction" ? "Compaction Tier" : "Service Tier",
        ariaLabel:
          options.mode === "compaction"
            ? "Compaction model service tier"
            : "Primary model service tier",
        items,
        selected: options.currentValue,
        footer,
        onSelect: options.onSelect,
      });
    },
  });
  row.setAttribute("aria-haspopup", "dialog");
  return row;
}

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

interface DisplayInputModality {
  key: string;
  label: string;
}

const INPUT_MODALITY_ORDER = ["image", "audio", "video", "file"] as const;

type KnownInputModality = (typeof INPUT_MODALITY_ORDER)[number];

const INPUT_MODALITY_LABELS: Readonly<Record<KnownInputModality, string>> = {
  image: "Vision",
  audio: "Audio",
  video: "Video",
  file: "Files",
};

const INPUT_MODALITY_ICONS: Readonly<Record<KnownInputModality, string>> = {
  image: `<svg class="tg-model-modality-icon tg-model-modality-icon--image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="3"/><circle cx="8" cy="9.3" r="1.85" fill="currentColor" stroke="none"/><path d="m3 17 4-4a1.6 1.6 0 0 1 2.3 0l2.4 2.4 4.1-4.5a1.6 1.6 0 0 1 2.4 0l3.2 3.5"/></svg>`,
  audio: `<svg class="tg-model-modality-icon tg-model-modality-icon--audio" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true"><path d="M2.5 10v4m4.75-8v12M12 3v18m4.75-13v8m4.75-6v4" stroke-width="2.2"/></svg>`,
  video: `<svg class="tg-model-modality-icon tg-model-modality-icon--video" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true"><rect x="2" y="5.5" width="13.5" height="13" rx="2.8"/><path d="m15.5 10 5.1-3.5q1.4-.8 1.4 1v9q0 1.8-1.4 1L15.5 14"/></svg>`,
  file: `<svg class="tg-model-modality-icon tg-model-modality-icon--file" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true"><path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H14l5 5v12.5a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 5 19.5Z"/><path d="M13 2v5a1 1 0 0 0 1 1h5M8.8 12.5h6.4m-6.4 4h4.5"/></svg>`,
};

function isKnownInputModality(key: string): key is KnownInputModality {
  return (INPUT_MODALITY_ORDER as readonly string[]).includes(key);
}

function formatModalityLabel(modality: string): string {
  if (isKnownInputModality(modality)) {
    return INPUT_MODALITY_LABELS[modality];
  }
  return modality.charAt(0).toUpperCase() + modality.slice(1);
}

function getDisplayInputModalities(
  model: Pick<AdminModelInfo, "inputModalities" | "supportsImages">,
): DisplayInputModality[] {
  const rawModalities =
    model.inputModalities !== undefined
      ? model.inputModalities
      : model.supportsImages
        ? ["image"]
        : [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of rawModalities) {
    const key = item.trim().toLowerCase();
    if (!key || key === "text" || seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push(key);
  }
  normalized.sort((a, b) => {
    const aIdx = INPUT_MODALITY_ORDER.indexOf(a as KnownInputModality);
    const bIdx = INPUT_MODALITY_ORDER.indexOf(b as KnownInputModality);
    if (aIdx !== -1 && bIdx !== -1) {
      return aIdx - bIdx;
    }
    if (aIdx !== -1) {
      return -1;
    }
    if (bIdx !== -1) {
      return 1;
    }
    return 0;
  });

  return normalized.map((key) => ({
    key,
    label: formatModalityLabel(key),
  }));
}

function renderResolvedModelSummary(
  container: HTMLElement,
  model: AdminModelInfo,
): void {
  const topLine = el("div", "tg-model-meta-top");
  topLine.appendChild(el("span", "tg-model-meta-name", model.name));
  if (model.contextLength !== null) {
    topLine.appendChild(
      el(
        "span",
        "tg-model-meta-ctx",
        `${formatCompactNumber(model.contextLength)} ctx`,
      ),
    );
  }

  const modalities = getDisplayInputModalities(model);
  const detailsText =
    modalities.length > 0
      ? modalities.map((m) => m.label).join(" · ")
      : "Text only";
  const detailsLine = el("div", "tg-model-meta-details", detailsText);

  container.replaceChildren(topLine, detailsLine);
}

function createModalityLegend(): HTMLElement {
  const legend = el("div", "tg-model-legend");
  legend.hidden = true;
  for (const key of INPUT_MODALITY_ORDER) {
    const item = el("span", "tg-model-legend-item");
    item.insertAdjacentHTML("beforeend", INPUT_MODALITY_ICONS[key]);
    item.appendChild(document.createTextNode(INPUT_MODALITY_LABELS[key]));
    legend.appendChild(item);
  }
  return legend;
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
  metaRow.setAttribute("aria-live", "polite");
  metaRow.hidden = true;

  const listbox = el("div", "tg-model-listbox");
  listbox.id = listboxId;
  listbox.setAttribute("role", "listbox");
  listbox.setAttribute("aria-label", "OpenRouter models");
  listbox.hidden = true;

  const legend = createModalityLegend();
  legend.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });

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
      renderResolvedModelSummary(metaRow, matched);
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
    legend.hidden = true;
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
      legend.hidden = true;
      listbox.appendChild(
        el("div", "tg-model-empty", "Loading OpenRouter models…"),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    visibleModels = filterModelSuggestions(options.catalog, input.value, 30);
    if (visibleModels.length === 0) {
      activeIndex = -1;
      legend.hidden = true;
      listbox.appendChild(
        el("div", "tg-model-empty", "No matching OpenRouter models"),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    legend.hidden = false;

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

      const top = el("span", "tg-model-option-top");
      const title = el("span", "tg-model-option-title");
      title.appendChild(el("span", "tg-model-option-name", model.name));
      if (isSelected) {
        title.insertAdjacentHTML("beforeend", SUGGESTION_CHECKMARK_SVG);
      }
      top.appendChild(title);
      if (model.contextLength !== null) {
        top.appendChild(
          el(
            "span",
            "tg-model-option-ctx",
            formatCompactNumber(model.contextLength),
          ),
        );
      }

      const modalities = getDisplayInputModalities(model);
      const icons = el("span", "tg-model-option-icons");
      icons.setAttribute("role", "img");
      icons.setAttribute(
        "aria-label",
        modalities.length > 0
          ? modalities.map((m) => m.label).join(", ")
          : "Text only",
      );
      for (const modality of modalities) {
        if (isKnownInputModality(modality.key)) {
          icons.insertAdjacentHTML(
            "beforeend",
            INPUT_MODALITY_ICONS[modality.key],
          );
        } else {
          icons.appendChild(
            el("span", "tg-model-modality-fallback", modality.label),
          );
        }
      }

      const bottom = el("span", "tg-model-option-bottom");
      bottom.append(el("span", "tg-model-option-id", model.id), icons);

      option.append(top, bottom);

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
    (inputRow.contains(target) ||
      listbox.contains(target) ||
      legend.contains(target));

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
    elements: [inputRow, metaRow, listbox, legend],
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
      if (switchedModel) {
        const nextModel = catalogById.get(trimmed);
        const nextEndpoints = modelEndpointsByModel.get(trimmed);
        const patch: Partial<RuntimeSettings> = { model: val };
        const clearedLabels: string[] = [];

        if (ctx.data.draft.modelProvider !== null) {
          patch.modelProvider = null;
          clearedLabels.push("provider pin");
        }
        if (
          ctx.data.draft.modelReasoningEffort !== null &&
          !isReasoningEffortCompatible(
            nextModel,
            ctx.data.draft.modelReasoningEffort,
          )
        ) {
          patch.modelReasoningEffort = null;
          clearedLabels.push("reasoning effort");
        }
        if (
          ctx.data.draft.modelServiceTier !== "auto" &&
          !isServiceTierCompatible(
            nextEndpoints,
            ctx.data.draft.modelServiceTier,
          )
        ) {
          patch.modelServiceTier = "auto";
          clearedLabels.push("service tier");
        }
        if (
          ctx.data.draft.compactionModel === null &&
          ctx.data.draft.compactionReasoningEffort !== null &&
          !isReasoningEffortCompatible(
            nextModel,
            ctx.data.draft.compactionReasoningEffort,
          )
        ) {
          patch.compactionReasoningEffort = null;
        }

        if (Object.keys(patch).length > 1) {
          ctx.updateDraftBatch(patch, { rerender: save === "immediate", save });
        } else {
          ctx.updateDraft("model", val, {
            rerender: save === "immediate",
            save,
          });
        }
        if (save === "immediate" && clearedLabels.length > 0) {
          const summary = clearedLabels.join(" & ");
          ctx.showToast(
            `${summary.charAt(0).toUpperCase()}${summary.slice(1)} reset for new model`,
          );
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
  const primaryModelId = draft.model.trim();
  const primaryModelInfo = catalogById.get(primaryModelId);
  const primaryEndpointsEntry = modelEndpointsByModel.get(primaryModelId);
  const primaryEndpoints = primaryEndpointsEntry?.endpoints;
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

  primaryCard.appendChild(
    createReasoningEffortRow({
      mode: "primary",
      model: primaryModelInfo,
      currentValue: draft.modelReasoningEffort,
      sheetHost,
      onSelect: (value) => {
        ctx.updateDraft("modelReasoningEffort", value, {
          rerender: true,
          save: "immediate",
        });
      },
    }),
  );

  primaryCard.appendChild(
    createServiceTierRow({
      mode: "primary",
      endpointsEntry: primaryEndpointsEntry,
      currentValue: draft.modelServiceTier,
      sheetHost,
      onSelect: (value) => {
        ctx.updateDraft("modelServiceTier", value, {
          rerender: true,
          save: "immediate",
        });
      },
    }),
  );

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
        if (switchedModel) {
          const nextModel = catalogById.get(trimmed);
          const nextEndpoints = modelEndpointsByModel.get(trimmed);
          const patch: Partial<RuntimeSettings> = { compactionModel: val };
          const clearedLabels: string[] = [];

          if (ctx.data.draft.compactionProvider !== null) {
            patch.compactionProvider = null;
            clearedLabels.push("provider pin");
          }
          if (
            ctx.data.draft.compactionReasoningEffort !== null &&
            !isReasoningEffortCompatible(
              nextModel,
              ctx.data.draft.compactionReasoningEffort,
            )
          ) {
            const nextCaps = resolveModelReasoningCapabilities(nextModel);
            patch.compactionReasoningEffort = nextCaps.allowedEfforts.includes(
              "none",
            )
              ? "none"
              : null;
            clearedLabels.push("reasoning effort");
          }
          if (
            ctx.data.draft.compactionServiceTier !== "auto" &&
            !isServiceTierCompatible(
              nextEndpoints,
              ctx.data.draft.compactionServiceTier,
            )
          ) {
            patch.compactionServiceTier = "auto";
            clearedLabels.push("service tier");
          }

          if (Object.keys(patch).length > 1) {
            ctx.updateDraftBatch(patch, {
              rerender: save === "immediate",
              save,
            });
          } else {
            ctx.updateDraft("compactionModel", val, {
              rerender: save === "immediate",
              save,
            });
          }
          if (save === "immediate" && clearedLabels.length > 0) {
            const summary = clearedLabels.join(" & ");
            ctx.showToast(
              `${summary.charAt(0).toUpperCase()}${summary.slice(1)} reset for new compaction model`,
            );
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

  const effectiveCompactionModelId = inheritsPrimary
    ? primaryModelId
    : (draft.compactionModel ?? "").trim();
  const effectiveCompactionModelInfo = catalogById.get(
    effectiveCompactionModelId,
  );
  const effectiveCompactionEndpointsEntry = modelEndpointsByModel.get(
    effectiveCompactionModelId,
  );

  compactionCard.appendChild(
    createReasoningEffortRow({
      mode: "compaction",
      model: effectiveCompactionModelInfo,
      currentValue: draft.compactionReasoningEffort,
      sheetHost,
      onSelect: (value) => {
        ctx.updateDraft("compactionReasoningEffort", value, {
          rerender: true,
          save: "immediate",
        });
      },
    }),
  );

  compactionCard.appendChild(
    createServiceTierRow({
      mode: "compaction",
      endpointsEntry: effectiveCompactionEndpointsEntry,
      currentValue: draft.compactionServiceTier,
      sheetHost,
      onSelect: (value) => {
        ctx.updateDraft("compactionServiceTier", value, {
          rerender: true,
          save: "immediate",
        });
      },
    }),
  );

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
