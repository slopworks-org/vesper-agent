import type { AdminModelInfo } from "../types.ts";
import { el } from "./components.ts";
import type { DraftSaveMode } from "./screens/context-types.ts";
import {
  type AppData,
  filterModelSuggestions,
  formatCompactNumber,
} from "./state.ts";
import { haptics } from "./tg.ts";

const SUGGESTION_CHECKMARK_SVG = `<svg class="tg-model-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true"><path d="m4 12.5 5.3 5.3L20 6.5" stroke-width="2.7"/></svg>`;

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
  isStt: boolean,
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
  const detailParts = modalities.map((m) => m.label);
  if (isStt) {
    detailParts.push("Dedicated STT");
  }
  const detailsText =
    detailParts.length > 0 ? detailParts.join(" · ") : "Text only";
  const detailsLine = el("div", "tg-model-meta-details", detailsText);

  container.replaceChildren(topLine, detailsLine);
}

function createModalityLegend(
  modalities: readonly KnownInputModality[] = INPUT_MODALITY_ORDER,
): HTMLElement {
  const legend = el("div", "tg-model-legend");
  legend.hidden = true;
  for (const key of modalities) {
    const item = el("span", "tg-model-legend-item");
    item.insertAdjacentHTML("beforeend", INPUT_MODALITY_ICONS[key]);
    item.appendChild(document.createTextNode(INPUT_MODALITY_LABELS[key]));
    legend.appendChild(item);
  }
  return legend;
}

export interface ModelComboboxOptions {
  field: string;
  value: string;
  getSavedValue: () => string | null;
  placeholder: string;
  catalog: readonly AdminModelInfo[];
  catalogById: ReadonlyMap<string, AdminModelInfo>;
  catalogStatus: AppData["modelCatalogStatus"];
  catalogComplete?: boolean | undefined;
  initialError?: string | undefined;
  signal: AbortSignal;
  label?: string | undefined;
  rowClassName?: string | undefined;
  ariaLabel?: string | undefined;
  clearAriaLabel?: string | undefined;
  loadingText?: string | undefined;
  emptyText?: string | undefined;
  notInCatalogText?: string | undefined;
  showModalities?: boolean | undefined;
  legendModalities?: readonly KnownInputModality[] | undefined;
  sttModelIds?: ReadonlySet<string> | undefined;
  onValueChange: (value: string, save: DraftSaveMode) => void;
  onBlur?: (() => void) | undefined;
}

export function createModelCombobox(options: ModelComboboxOptions): {
  elements: HTMLElement[];
} {
  const listboxId = `model-listbox-${options.field}`;
  const showModalities = options.showModalities ?? true;
  const catalogComplete =
    options.catalogComplete ?? options.catalogStatus === "ready";
  const canShowList =
    options.catalogStatus === "ready" ||
    options.catalogStatus === "loading" ||
    options.catalog.length > 0;
  let isOpen = false;
  let activeIndex = -1;
  let visibleModels: AdminModelInfo[] = [];

  const inputRow = el(
    "div",
    options.rowClassName ?? "tg-row tg-model-combobox-row",
  );
  if (options.label) {
    inputRow.appendChild(el("span", "tg-row-label", options.label));
  }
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
  if (options.label) {
    input.setAttribute("aria-label", options.label);
  }
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", listboxId);
  input.dataset.modelField = options.field;
  input.dataset.fieldKey = options.field;

  const clearBtn = el("button", "tg-model-clear-btn", "×");
  clearBtn.type = "button";
  clearBtn.setAttribute("aria-label", options.clearAriaLabel ?? "Clear model");
  clearBtn.hidden = input.value.length === 0;

  inputWrap.append(input, clearBtn);
  inputRow.appendChild(inputWrap);

  const metaRow = el("div", "tg-model-meta");
  metaRow.setAttribute("aria-live", "polite");
  metaRow.hidden = true;

  const listbox = el("div", "tg-model-listbox");
  listbox.id = listboxId;
  listbox.setAttribute("role", "listbox");
  listbox.setAttribute("aria-label", options.ariaLabel ?? "OpenRouter models");
  listbox.hidden = true;

  const legend = createModalityLegend(options.legendModalities);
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
      if (showModalities) {
        renderResolvedModelSummary(
          metaRow,
          matched,
          options.sttModelIds?.has(matched.id) ?? false,
        );
      } else {
        const parts = [matched.name];
        if (matched.contextLength !== null) {
          parts.push(`${formatCompactNumber(matched.contextLength)} ctx`);
        }
        metaRow.textContent = parts.join(" · ");
      }
      metaRow.hidden = false;
      return;
    }
    const savedValue = options.getSavedValue();
    if (
      catalogComplete &&
      trimmed.length > 0 &&
      savedValue !== null &&
      trimmed === savedValue.trim()
    ) {
      metaRow.textContent =
        options.notInCatalogText ?? "Not in current OpenRouter catalog";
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
        el(
          "div",
          "tg-model-empty",
          options.loadingText ?? "Loading OpenRouter models…",
        ),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    visibleModels = filterModelSuggestions(options.catalog, input.value, 30);
    if (visibleModels.length === 0) {
      activeIndex = -1;
      legend.hidden = true;
      listbox.appendChild(
        el(
          "div",
          "tg-model-empty",
          options.emptyText ?? "No matching OpenRouter models",
        ),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    if (showModalities) {
      legend.hidden = false;
    }

    if (activeIndex >= visibleModels.length) {
      activeIndex = visibleModels.length - 1;
    }

    for (const [index, model] of visibleModels.entries()) {
      const isSelected = model.id === selectedId;
      const isStt = options.sttModelIds?.has(model.id) ?? false;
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

      if (showModalities) {
        const modalities = getDisplayInputModalities(model);
        const icons = el("span", "tg-model-option-icons");
        icons.setAttribute("role", "img");
        const ariaParts = modalities.map((m) => m.label);
        if (isStt) {
          ariaParts.push("STT");
        }
        icons.setAttribute(
          "aria-label",
          ariaParts.length > 0 ? ariaParts.join(", ") : "Text only",
        );
        if (isStt) {
          icons.appendChild(el("span", "tg-model-modality-fallback", "STT"));
        }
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
      } else {
        option.append(top, el("span", "tg-model-option-id", model.id));
      }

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
    typeof Node !== "undefined" &&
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
    elements: showModalities
      ? [inputRow, metaRow, listbox, legend]
      : [inputRow, metaRow, listbox],
  };
}
