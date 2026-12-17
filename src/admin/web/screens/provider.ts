import type { AdminModelEndpointInfo } from "../../types.ts";
import {
  createActionRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import {
  filterEndpointSuggestions,
  getEndpointMetrics,
  type ProviderTarget,
} from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

let challengerTag: string | null = null;
let customSlugDraft = "";
let customSlugError: string | null = null;

export function resetProviderScreenState(): void {
  challengerTag = null;
  customSlugDraft = "";
  customSlugError = null;
}

function endpointName(endpoint: AdminModelEndpointInfo): string {
  return [endpoint.providerName, endpoint.quantization?.toUpperCase()]
    .filter(Boolean)
    .join(" ");
}

function endpointGrade(endpoint: AdminModelEndpointInfo): string {
  const tier = endpoint.serviceTier;
  return [
    endpoint.quantization?.toUpperCase(),
    tier && tier.charAt(0).toUpperCase() + tier.slice(1),
  ]
    .filter(Boolean)
    .join(" · ");
}

function isDegraded(endpoint: AdminModelEndpointInfo): boolean {
  return endpoint.status !== null && endpoint.status < 0;
}

function createAvatar(name: string): HTMLElement {
  const tones = ["orange", "purple", "blue", "indigo", "gray", "green", "teal"];
  let hash = 0;
  for (const char of name) {
    hash = (hash * 33 + char.charCodeAt(0)) >>> 0;
  }
  const initials = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[\s-]+/)
    .slice(0, 2)
    .map((word) => word.charAt(0))
    .join("")
    .toUpperCase();
  const avatar = el(
    "span",
    `tg-icon-badge tg-icon-badge--${tones[hash % tones.length]} tg-endpoint-avatar`,
    initials,
  );
  avatar.setAttribute("aria-hidden", "true");
  return avatar;
}

function pinButton(
  endpoint: AdminModelEndpointInfo,
  onPin: () => void,
): HTMLButtonElement {
  const button = el(
    "button",
    "tg-endpoint-pin",
    `Pin ${endpointName(endpoint)}`,
  );
  button.type = "button";
  button.title = endpoint.tag;
  button.addEventListener("click", onPin);
  return button;
}

function openSheet(
  host: HTMLElement,
  opener: HTMLElement,
  title: string,
  render: (content: HTMLElement, dismiss: () => void) => void,
): void {
  const dialog = el("dialog", "tg-endpoint-dialog");
  dialog.setAttribute("aria-label", title);
  const sheet = el("div", "tg-endpoint-sheet");
  const heading = el("div", "tg-endpoint-sheet-title", title);
  const done = el("button", "tg-text-btn", "Done");
  done.type = "button";
  const dismiss = (): void => {
    dialog.close?.();
    host.replaceChildren();
    opener.focus?.({ preventScroll: true });
  };
  done.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dismiss();
  });
  heading.appendChild(done);
  sheet.appendChild(heading);
  render(sheet, dismiss);
  dialog.appendChild(sheet);
  host.replaceChildren(dialog);
  // A modal dialog keeps keyboard focus and interactions inside the sheet.
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    done.focus?.();
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
      } else if (event.key === "Tab") {
        const last = Array.from(
          dialog.querySelectorAll<HTMLElement>("button, input"),
        ).at(-1);
        if (last && event.target === (event.shiftKey ? done : last)) {
          event.preventDefault();
          (event.shiftKey ? last : done).focus();
        }
      }
    });
  }
}

function renderDetails(
  sheet: HTMLElement,
  endpoint: AdminModelEndpointInfo,
  pinned: boolean,
  onPin: () => void,
): void {
  const identity = el("div", "tg-endpoint-identity");
  const name = el("div", "tg-row-main", endpoint.providerName);
  name.appendChild(
    el("span", "tg-row-subtitle", pinned ? "Pinned endpoint" : "OpenRouter"),
  );
  identity.append(createAvatar(endpoint.providerName), name);
  const details = el("div", "tg-section");
  const add = (
    label: string,
    value: string | null,
    className = "tg-endpoint-value",
  ): void => {
    const row = el("div", "tg-row");
    row.append(
      el("span", undefined, label),
      el("span", className, value ?? "—"),
    );
    details.appendChild(row);
  };
  add("Endpoint", endpoint.tag, "tg-endpoint-value tg-row-subtitle--mono");
  add("Precision", endpointGrade(endpoint) || null);
  if (endpoint.contextLength !== null) {
    add(
      "Context length",
      `${endpoint.contextLength.toLocaleString("en-US")} tokens`,
    );
  }
  if (isDegraded(endpoint)) {
    add("Status", "Degraded", "tg-pill tg-pill--warn");
  } else {
    add("Status", endpoint.status === null ? "Unknown" : "Available");
  }
  for (const metric of getEndpointMetrics(endpoint)) {
    add(metric.label, metric.left);
  }
  sheet.append(identity, details);
  if (!pinned) sheet.appendChild(pinButton(endpoint, onPin));
}

function renderPicker(
  sheet: HTMLElement,
  challengers: AdminModelEndpointInfo[],
  selected: AdminModelEndpointInfo,
  choose: (endpoint: AdminModelEndpointInfo) => void,
): void {
  const input = el("input", "tg-endpoint-search");
  input.type = "search";
  input.placeholder = "Filter providers…";
  input.setAttribute("aria-label", "Filter providers");
  const results = el("div", "tg-section tg-endpoint-results");
  results.setAttribute("role", "radiogroup");
  results.setAttribute("aria-label", "Challengers");
  const filter = (): void => {
    const matches = filterEndpointSuggestions(challengers, input.value);
    results.replaceChildren();
    results.scrollTop = 0;
    for (const endpoint of matches) {
      const row = createRadioRow({
        label: [
          endpoint.providerName,
          endpointGrade(endpoint),
          isDegraded(endpoint) ? "Degraded" : "",
        ]
          .filter(Boolean)
          .join(" · "),
        subtitle: endpoint.tag,
        monospaceSubtitle: true,
        selected: endpoint === selected,
        onSelect: () => choose(endpoint),
      });
      results.appendChild(row);
    }
    if (!matches.length) {
      results.appendChild(
        el("div", "tg-row tg-row--empty", "No matching endpoints."),
      );
    }
  };
  input.addEventListener("input", filter);
  filter();
  sheet.append(input, results);
}

function createEndpointHeader(
  endpoint: AdminModelEndpointInfo,
  label: "Pinned" | "First" | "Fastest" | "Compare" | "",
  host: HTMLElement,
  pin: (endpoint: AdminModelEndpointInfo) => void,
): HTMLElement {
  const cell = el("th");
  cell.scope = "col";
  const button = el("button", "tg-endpoint-header");
  button.type = "button";
  button.setAttribute("aria-haspopup", "dialog");
  button.title = `Details for ${endpoint.tag}`;
  const role = el("span", "tg-endpoint-role", label);
  if (label === "Pinned") {
    role.classList.add("tg-endpoint-role--pinned");
    role.insertAdjacentHTML(
      "afterbegin",
      '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="m15 3 6 6-2 1-4 4v4l-3-3-7 7-2-2 7-7-4-4h4l4-4z"/></svg>',
    );
  }
  if (label) button.appendChild(role);
  button.append(
    createAvatar(endpoint.providerName),
    el("strong", undefined, endpoint.providerName),
  );
  const grade = endpointGrade(endpoint);
  if (grade) button.appendChild(el("span", "tg-row-subtitle", grade));
  if (isDegraded(endpoint)) {
    button.appendChild(el("span", "tg-pill tg-pill--warn", "Degraded"));
  }
  button.addEventListener("click", () => {
    openSheet(host, button, "Endpoint details", (sheet, dismiss) => {
      renderDetails(sheet, endpoint, label === "Pinned", () => {
        dismiss();
        pin(endpoint);
      });
    });
  });
  cell.appendChild(button);
  return cell;
}

function appendMetricRows(
  table: HTMLTableElement,
  left: AdminModelEndpointInfo,
  right: AdminModelEndpointInfo | undefined,
): void {
  for (const metric of getEndpointMetrics(left, right)) {
    if (metric.left === null && metric.right === null) continue;
    const row = el("tr");
    const label = el("th", undefined, metric.label);
    label.scope = "row";
    row.appendChild(label);
    const addCell = (value: string | null, best: boolean): void => {
      const cell = el(
        "td",
        best ? "tg-endpoint-best" : undefined,
        value ?? "—",
      );
      if (best) cell.setAttribute("aria-label", `${value}, better result`);
      row.appendChild(cell);
    };
    addCell(metric.left, metric.winner === "left");
    if (right) addCell(metric.right, metric.winner === "right");
    table.appendChild(row);
  }
}

function renderComparison(
  section: HTMLElement,
  card: HTMLElement,
  endpoints: AdminModelEndpointInfo[],
  pinned: AdminModelEndpointInfo | undefined,
  selectProvider: (tag: string) => void,
): void {
  // The catalog already ranks healthy endpoints first, then by median latency.
  const left = pinned ?? endpoints[0]!;
  const challengers = endpoints.filter((endpoint) => endpoint !== left);
  const host = el("div");
  const actions = el("div", "tg-endpoint-actions");
  const table = el("table", "tg-endpoint-table");
  table.setAttribute("aria-label", "Endpoint metrics");
  card.appendChild(table);
  const pager = el("div", "tg-endpoint-pager");
  const jump = endpoints.length > 5;
  const position = el(jump ? "button" : "span", "tg-endpoint-position");
  const announcement = el("span", "tg-endpoint-announcement");
  announcement.setAttribute("role", "status");
  let index = Math.max(
    0,
    challengers.findIndex((endpoint) => endpoint.tag === challengerTag),
  );

  const pin = (endpoint: AdminModelEndpointInfo): void => {
    haptics.selection();
    challengerTag =
      endpoint === left ? (challengers[index]?.tag ?? null) : left.tag;
    selectProvider(endpoint.tag);
    document
      .querySelector?.<HTMLButtonElement>(".tg-endpoint-header")
      ?.focus?.({ preventScroll: true });
  };

  const draw = (): void => {
    const right = challengers[index];
    challengerTag = right?.tag ?? null;
    const head = el("tr");
    const role = pinned
      ? "Pinned"
      : !right
        ? ""
        : left.latencyMsP50 === null
          ? "First"
          : "Fastest";
    head.append(
      el("th", undefined, "Endpoint"),
      createEndpointHeader(left, role, host, pin),
    );
    if (right) {
      head.appendChild(createEndpointHeader(right, "Compare", host, pin));
    }
    table.replaceChildren(head);
    appendMetricRows(table, left, right);
    actions.replaceChildren();
    if (!pinned) actions.appendChild(pinButton(left, () => pin(left)));
    if (!right) return;
    actions.appendChild(pinButton(right, () => pin(right)));
    const count = challengers.length;
    const progress = `${index + 1} / ${count}`;
    position.replaceChildren();
    if (count > 7) {
      position.textContent = progress;
    } else {
      challengers.forEach((_, i) => {
        position.appendChild(
          el(
            "span",
            i === index
              ? "tg-endpoint-dot tg-endpoint-dot--active"
              : "tg-endpoint-dot",
          ),
        );
      });
    }
    if (jump) {
      position.setAttribute(
        "aria-label",
        `Choose endpoint to compare, ${progress}`,
      );
    }
    announcement.textContent = `Comparing with ${endpointName(right)}, ${progress}`;
  };

  const change = (next: number): void => {
    index = (next + challengers.length) % challengers.length;
    draw();
  };

  if (challengers.length > 1) {
    const arrow = (step: number): HTMLButtonElement => {
      const button = el("button", "tg-text-btn");
      button.type = "button";
      button.setAttribute(
        "aria-label",
        step < 0 ? "Previous endpoint" : "Next endpoint",
      );
      button.addEventListener("click", () => {
        haptics.selection();
        change(index + step);
      });
      return button;
    };
    if (jump) {
      position.setAttribute("type", "button");
      position.setAttribute("aria-haspopup", "dialog");
      position.addEventListener("click", () => {
        openSheet(host, position, "Compare with", (sheet, dismiss) => {
          renderPicker(sheet, challengers, challengers[index]!, (endpoint) => {
            dismiss();
            change(challengers.indexOf(endpoint));
          });
        });
      });
    }
    pager.append(arrow(-1), position, arrow(1));
    section.appendChild(pager);
  }
  draw();
  section.append(actions, announcement, host);
  section.appendChild(
    el(
      "p",
      "tg-section-footer",
      challengers.length
        ? "Blue values show the better result. Tap a provider name for endpoint details."
        : "Tap the provider name for endpoint details.",
    ),
  );
}

export function renderProviderScreen(
  ctx: ScreenContext,
  target: ProviderTarget,
): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft, modelEndpointsByModel } = ctx.data;

  const isCompaction = target === "compaction";
  const heading = isCompaction ? "Compaction Provider" : "Primary Provider";

  if (isCompaction && draft.compactionModel === null) {
    container.appendChild(el("div", "tg-subscreen-heading", heading));
    const emptyRow = el("div", "tg-row tg-row--empty");
    const main = el("div", "tg-row-main");
    main.appendChild(
      el(
        "span",
        "tg-row-subtitle",
        `Compaction currently inherits ${draft.model}${
          draft.modelProvider ? ` (${draft.modelProvider})` : ""
        }.`,
      ),
    );
    emptyRow.appendChild(main);

    container.appendChild(
      createSection({
        rows: [
          emptyRow,
          createActionRow({
            label: "Configure Primary Provider",
            tone: "accent",
            onClick: () =>
              ctx.navigate({ name: "provider", target: "primary" }),
          }),
        ],
      }),
    );
    return container;
  }

  const modelId = (
    isCompaction ? (draft.compactionModel ?? draft.model) : draft.model
  ).trim();
  const providerKey = isCompaction ? "compactionProvider" : "modelProvider";
  const fallbacksKey = isCompaction
    ? "compactionProviderAllowFallbacks"
    : "modelProviderAllowFallbacks";
  const currentProvider = draft[providerKey];
  const allowFallbacks = draft[fallbacksKey];

  const entry = modelEndpointsByModel.get(modelId);
  const endpoints = entry?.endpoints ?? [];
  const status = entry?.status ?? "loading";

  const headingWrap = el("div", "tg-subscreen-heading-wrap");
  headingWrap.appendChild(el("div", "tg-subscreen-heading", heading));
  headingWrap.appendChild(el("div", "tg-subscreen-subtitle", modelId));
  container.appendChild(headingWrap);

  const selectProvider = (nextProvider: string | null): void => {
    customSlugError = null;
    if (nextProvider === currentProvider) {
      return;
    }
    if (nextProvider === null) challengerTag = null;
    ctx.updateDraft(providerKey, nextProvider, {
      rerender: true,
      save: "immediate",
    });
  };

  // Section 1: Routing mode & fallback policy
  const routingRows: HTMLElement[] = [
    createRadioRow({
      label: "Automatic",
      subtitle: "Let OpenRouter choose the best available endpoint",
      selected: currentProvider === null,
      onSelect: () => selectProvider(null),
    }),
  ];

  const pinned = endpoints.find((endpoint) => endpoint.tag === currentProvider);

  if (currentProvider !== null && !pinned) {
    const matchesBaseProvider = endpoints.some(
      (endpoint) => endpoint.tag.split("/")[0] === currentProvider,
    );
    const customRow = createRadioRow({
      label: currentProvider,
      subtitle: matchesBaseProvider
        ? "Pinned base provider (any variant of this provider)"
        : status === "ready" && endpoints.length > 0
          ? "Custom provider slug (not listed for this model)"
          : "Pinned provider slug",
      monospaceSubtitle: false,
      selected: true,
      onSelect: () => {},
    });
    const labelEl = customRow.querySelector(".tg-row-label");
    if (labelEl) {
      labelEl.classList.add("tg-row-label--mono");
      labelEl.appendChild(
        el(
          "span",
          `tg-pill${
            matchesBaseProvider
              ? ""
              : status === "ready" && endpoints.length > 0
                ? " tg-pill--warn"
                : " tg-pill--muted"
          }`,
          matchesBaseProvider ? "Provider" : "Custom",
        ),
      );
    }
    routingRows.push(customRow);
  }

  if (currentProvider !== null) {
    routingRows.push(
      createToggleRow({
        label: "Allow Fallbacks",
        subtitle: allowFallbacks
          ? "Fall back to other providers if this endpoint is unavailable"
          : "Fail if this provider is unavailable",
        checked: allowFallbacks,
        onChange: (checked) => {
          ctx.updateDraft(fallbacksKey, checked, {
            rerender: true,
            save: "immediate",
          });
        },
      }),
    );
  }

  container.appendChild(
    createSection({
      header: "Routing",
      rows: routingRows,
    }),
  );

  // Section 2: Available OpenRouter Endpoints
  const refreshBtn = el(
    "button",
    "tg-text-btn",
    status === "loading" ? "Refreshing…" : "Refresh",
  );
  refreshBtn.type = "button";
  refreshBtn.disabled = status === "loading";
  refreshBtn.addEventListener("click", () => {
    haptics.impactLight();
    void ctx.loadModelEndpoints(modelId, { force: true });
  });

  const endpointsHeader =
    endpoints.length > 0 ? `Endpoints (${endpoints.length})` : "Endpoints";

  const endpointsSection = createSection({
    header: endpointsHeader,
    headerAction: refreshBtn,
    rows: [],
  });
  const endpointsCard = endpointsSection.querySelector(
    ".tg-section",
  ) as HTMLElement;

  if (endpoints.length > 0) {
    renderComparison(
      endpointsSection,
      endpointsCard,
      endpoints,
      pinned,
      selectProvider,
    );
  } else if (status === "loading") {
    const loadingRow = el("div", "tg-row tg-row--empty");
    loadingRow.appendChild(
      el("span", "tg-row-subtitle", "Loading OpenRouter endpoints…"),
    );
    endpointsCard.appendChild(loadingRow);
  } else if (status === "unavailable") {
    const unavailableRow = el("div", "tg-row tg-row--empty");
    unavailableRow.appendChild(
      el("span", "tg-row-subtitle", "OpenRouter endpoints are unavailable."),
    );
    endpointsCard.appendChild(unavailableRow);

    const retryRow = el("div", "tg-section-footer-row");
    retryRow.appendChild(
      el(
        "span",
        undefined,
        "You can still pin a provider slug manually below.",
      ),
    );
    const retryBtn = el("button", "tg-model-retry-btn", "Retry");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      void ctx.loadModelEndpoints(modelId, { force: true });
    });
    retryRow.appendChild(retryBtn);
    endpointsSection.appendChild(retryRow);
  } else {
    const emptyRow = el("div", "tg-row tg-row--empty");
    emptyRow.appendChild(
      el(
        "span",
        "tg-row-subtitle",
        "No selectable endpoints reported for this model.",
      ),
    );
    endpointsCard.appendChild(emptyRow);
  }

  container.appendChild(endpointsSection);

  // Section 3: Manual / Base Provider Slug
  const manualRow = el("div", "tg-row tg-add-row");
  const slugInput = el(
    "input",
    `tg-inline-input tg-inline-input--left tg-inline-input--mono${
      customSlugError || ctx.errors[providerKey]
        ? " tg-inline-input--error"
        : ""
    }`,
  );
  slugInput.type = "text";
  slugInput.value = customSlugDraft;
  slugInput.placeholder = "modelrun or deepinfra/fp8";
  slugInput.autocomplete = "off";
  slugInput.autocapitalize = "off";
  slugInput.spellcheck = false;
  slugInput.dataset.fieldKey = providerKey;

  const pinBtn = el("button", "tg-primary-btn-sm", "Pin");
  pinBtn.type = "button";
  pinBtn.disabled = customSlugDraft.trim().length === 0;

  const submitCustomSlug = (): void => {
    const trimmed = slugInput.value.trim();
    if (!trimmed) {
      customSlugError = "Enter a provider slug.";
      ctx.rerender();
      return;
    }
    if (trimmed.length > 120 || /\s/.test(trimmed)) {
      customSlugError = "Provider slug must not contain spaces.";
      ctx.rerender();
      return;
    }
    customSlugDraft = "";
    customSlugError = null;
    haptics.selection();
    ctx.updateDraft(providerKey, trimmed, {
      rerender: true,
      save: "immediate",
    });
  };

  slugInput.addEventListener("input", () => {
    customSlugDraft = slugInput.value;
    pinBtn.disabled = customSlugDraft.trim().length === 0;
    if (customSlugError) {
      customSlugError = null;
      ctx.rerender();
    }
  });

  slugInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitCustomSlug();
    }
  });

  pinBtn.addEventListener("click", submitCustomSlug);

  manualRow.append(slugInput, pinBtn);

  container.appendChild(
    createSection({
      header: "Custom Provider Slug",
      rows: [manualRow],
      errorKeys: [providerKey],
      errorFooter: customSlugError ?? ctx.errors[providerKey],
      footer:
        "Pin a base provider slug (like modelrun) to allow any of its endpoints.",
    }),
  );

  return container;
}
