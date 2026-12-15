import type { AgentImageDetail } from "../../../agent.ts";
import type { AdminModelInfo } from "../../types.ts";
import {
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import {
  filterModelSuggestions,
  formatCompactNumber,
  validateDraftSettings,
} from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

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
  savedValue: string | null;
  placeholder: string;
  catalog: readonly AdminModelInfo[];
  catalogById: ReadonlyMap<string, AdminModelInfo>;
  catalogStatus: ScreenContext["data"]["modelCatalogStatus"];
  initialError?: string | undefined;
  signal: AbortSignal;
  onValueChange: (value: string) => string | undefined;
}): {
  elements: HTMLElement[];
  setError: (error: string | undefined) => void;
} {
  const listboxId = `model-listbox-${options.field}`;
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
    if (
      trimmed.length > 0 &&
      options.savedValue !== null &&
      trimmed === options.savedValue.trim()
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

  const closeList = (): void => {
    if (!isOpen) {
      return;
    }
    isOpen = false;
    activeIndex = -1;
    listbox.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    syncMetaRow();
  };

  const selectModel = (model: AdminModelInfo): void => {
    input.value = model.id;
    syncClearButton();
    const error = options.onValueChange(model.id);
    setError(error);
    haptics.selection();
    closeList();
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
    if (
      options.catalogStatus !== "ready" &&
      options.catalogStatus !== "loading" &&
      options.catalog.length === 0
    ) {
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

  const setError = (error: string | undefined): void => {
    input.classList.toggle("tg-inline-input--error", Boolean(error));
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
    const error = options.onValueChange(input.value);
    setError(error);
    activeIndex = -1;
    if (
      options.catalogStatus === "ready" ||
      options.catalogStatus === "loading" ||
      options.catalog.length > 0
    ) {
      openList();
    } else {
      syncMetaRow();
    }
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
          closeList();
        }
      }
      return;
    }

    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      closeList();
    }
  });

  clearBtn.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });
  clearBtn.addEventListener("click", () => {
    input.value = "";
    syncClearButton();
    activeIndex = -1;
    const error = options.onValueChange("");
    setError(error);
    haptics.selection();
    input.focus({ preventScroll: true });
    openList();
  });

  const isInsideCombobox = (target: EventTarget | null): boolean =>
    target instanceof Node &&
    (inputRow.contains(target) || listbox.contains(target));

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (isOpen && !isInsideCombobox(event.target)) {
        closeList();
      }
    },
    { signal: options.signal },
  );

  document.addEventListener(
    "focusin",
    (event) => {
      if (isOpen && !isInsideCombobox(event.target)) {
        closeList();
      }
    },
    { signal: options.signal },
  );

  syncMetaRow();

  return {
    elements: [inputRow, metaRow, listbox],
    setError,
  };
}

export function renderModelScreen(ctx: ScreenContext): HTMLElement {
  screenAbortController?.abort();
  screenAbortController = new AbortController();
  const signal = screenAbortController.signal;

  const container = el("div", "screen-inner");
  const { draft, modelCatalog, modelCatalogStatus } = ctx.data;

  const catalogById = new Map<string, AdminModelInfo>();
  for (const item of modelCatalog) {
    catalogById.set(item.id, item);
  }
  const validModelIds =
    modelCatalogStatus === "ready" ? new Set(catalogById.keys()) : null;

  const getClientError = (
    field: "model" | "compactionModel",
  ): string | undefined =>
    validateDraftSettings(ctx.data.draft, {
      validModelIds,
      saved: ctx.data.saved,
    })[field];

  container.appendChild(el("div", "tg-subscreen-heading", "AI & Model"));

  // Primary Model Section
  const primarySection = createSection({
    header: "Primary Model",
    rows: [],
  });
  const primaryCard = primarySection.querySelector(
    ".tg-section",
  ) as HTMLElement;
  const primaryFooterWrap = el("div");
  primarySection.appendChild(primaryFooterWrap);

  let compactionToggleSubtitleEl: HTMLElement | null = null;

  const renderPrimaryFooter = (errorText: string | undefined): void => {
    primaryFooterWrap.replaceChildren();
    if (errorText) {
      primaryFooterWrap.appendChild(
        el("p", "tg-section-footer tg-section-footer--error", errorText),
      );
    }

    if (modelCatalogStatus === "loading") {
      primaryFooterWrap.appendChild(
        el("p", "tg-section-footer", "Loading OpenRouter models…"),
      );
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
      primaryFooterWrap.appendChild(row);
    }
  };

  const primaryCombobox = createModelCombobox({
    field: "model",
    value: draft.model,
    savedValue: ctx.data.saved.model,
    placeholder: "provider/model-name",
    catalog: modelCatalog,
    catalogById,
    catalogStatus: modelCatalogStatus,
    initialError: ctx.errors.model,
    signal,
    onValueChange: (val) => {
      ctx.updateDraft("model", val);
      if (
        ctx.data.draft.compactionModel === null &&
        compactionToggleSubtitleEl
      ) {
        compactionToggleSubtitleEl.textContent = `Inheriting ${val}`;
      }
      const nextError = getClientError("model");
      renderPrimaryFooter(nextError);
      return nextError;
    },
  });

  primaryCard.append(...primaryCombobox.elements);
  renderPrimaryFooter(ctx.errors.model);
  container.appendChild(primarySection);

  // Compaction Model Section
  const inheritsPrimary = draft.compactionModel === null;
  const compactionToggleRow = createToggleRow({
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
  });
  compactionToggleSubtitleEl =
    compactionToggleRow.querySelector(".tg-row-subtitle");

  const compactionRows: HTMLElement[] = [compactionToggleRow];
  const compactionSection = createSection({
    header: "Compaction Model",
    rows: compactionRows,
  });
  const compactionCard = compactionSection.querySelector(
    ".tg-section",
  ) as HTMLElement;
  const compactionFooterEl = el("p", "tg-section-footer");
  compactionSection.appendChild(compactionFooterEl);

  const renderCompactionFooter = (errorText: string | undefined): void => {
    if (errorText) {
      compactionFooterEl.className =
        "tg-section-footer tg-section-footer--error";
      compactionFooterEl.textContent = errorText;
    } else {
      compactionFooterEl.className = "tg-section-footer";
      compactionFooterEl.textContent =
        "Used to summarize older group messages into Tier 1 episodes and Tier 2 archives.";
    }
  };

  if (!inheritsPrimary) {
    const compactionCombobox = createModelCombobox({
      field: "compactionModel",
      value: draft.compactionModel ?? "",
      savedValue: ctx.data.saved.compactionModel,
      placeholder: "provider/fast-summary-model",
      catalog: modelCatalog,
      catalogById,
      catalogStatus: modelCatalogStatus,
      initialError: ctx.errors.compactionModel,
      signal,
      onValueChange: (val) => {
        ctx.updateDraft("compactionModel", val);
        const nextError = getClientError("compactionModel");
        renderCompactionFooter(nextError);
        return nextError;
      },
    });
    compactionCard.append(...compactionCombobox.elements);
  }

  renderCompactionFooter(ctx.errors.compactionModel);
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

  return container;
}
