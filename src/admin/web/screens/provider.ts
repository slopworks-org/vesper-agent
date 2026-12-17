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
  formatPricePerMillion,
  formatUptimePercent,
  formatLatencyMs,
  type ProviderTarget,
} from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

const ENDPOINT_CHECKMARK_SVG = `<svg class="tg-checkmark" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4 8-8.5"/></svg>`;

let filterQuery = "";
let customSlugDraft = "";
let customSlugError: string | null = null;

export function resetProviderScreenState(): void {
  filterQuery = "";
  customSlugDraft = "";
  customSlugError = null;
}

function getLatencyToneClass(latencyMs: number): string {
  if (latencyMs < 1_000) {
    return " tg-endpoint-latency--ok";
  }
  if (latencyMs >= 2_500) {
    return " tg-endpoint-latency--warn";
  }
  return "";
}

function createEndpointRow(options: {
  endpoint: AdminModelEndpointInfo;
  selected: boolean;
  onSelect: () => void;
}): HTMLButtonElement {
  const { endpoint, selected } = options;
  const row = el("button", "tg-row tg-row--interactive tg-endpoint-row");
  row.type = "button";
  row.setAttribute("role", "radio");
  row.setAttribute("aria-checked", String(selected));
  row.dataset.endpointTag = endpoint.tag;

  const main = el("div", "tg-row-main");
  const titleLine = el("div", "tg-endpoint-title");
  titleLine.appendChild(
    el("span", "tg-row-label tg-endpoint-name", endpoint.providerName),
  );

  if (endpoint.quantization) {
    titleLine.appendChild(el("span", "tg-model-badge", endpoint.quantization));
  }
  if (endpoint.serviceTier) {
    titleLine.appendChild(
      el(
        "span",
        `tg-model-badge${
          endpoint.serviceTier === "priority" ? " tg-model-badge--vision" : ""
        }`,
        endpoint.serviceTier,
      ),
    );
  }
  if (endpoint.status !== null && endpoint.status < 0) {
    titleLine.appendChild(
      el("span", "tg-pill tg-pill--warn tg-endpoint-pill", "Degraded"),
    );
  }
  main.appendChild(titleLine);

  main.appendChild(
    el("span", "tg-row-subtitle tg-row-subtitle--mono", endpoint.tag),
  );
  row.appendChild(main);

  const trailing = el("div", "tg-endpoint-trailing");
  if (endpoint.latencyMsP50 !== null) {
    const latencyEl = el(
      "span",
      `tg-endpoint-latency${getLatencyToneClass(endpoint.latencyMsP50)}`,
      formatLatencyMs(endpoint.latencyMsP50),
    );
    latencyEl.title = "Median time to first token (last 30m)";
    const latency = el("span", "tg-endpoint-stat");
    latency.append(el("span", "tg-endpoint-caption", "TTFT"), latencyEl);
    trailing.appendChild(latency);
  }
  trailing.insertAdjacentHTML("beforeend", ENDPOINT_CHECKMARK_SVG);
  const check = trailing.lastElementChild;
  if (check && selected) {
    check.classList.add("tg-checkmark--visible");
  }
  row.appendChild(trailing);

  const {
    throughputTpsP50,
    promptPricePerMillion,
    completionPricePerMillion,
    uptimePercent,
  } = endpoint;
  const speed =
    throughputTpsP50 !== null && throughputTpsP50 > 0
      ? Math.round(throughputTpsP50).toString()
      : null;
  if (
    speed !== null ||
    promptPricePerMillion !== null ||
    completionPricePerMillion !== null ||
    uptimePercent !== null
  ) {
    const stats = el("div", "tg-endpoint-stats");
    const addStat = (label: string, value: string | null): void => {
      const stat = el("span", "tg-endpoint-stat");
      stat.append(
        el("span", "tg-endpoint-caption", label),
        el(
          "span",
          value === null ? "tg-endpoint-missing" : undefined,
          value ?? "–",
        ),
      );
      stats.appendChild(stat);
    };
    addStat("tok/s", speed);
    addStat(
      "Input / 1M",
      promptPricePerMillion === null
        ? null
        : formatPricePerMillion(promptPricePerMillion),
    );
    addStat(
      "Output / 1M",
      completionPricePerMillion === null
        ? null
        : formatPricePerMillion(completionPricePerMillion),
    );
    addStat(
      "Uptime",
      uptimePercent === null ? null : formatUptimePercent(uptimePercent),
    );
    row.appendChild(stats);
  }

  row.addEventListener("click", () => {
    haptics.selection();
    options.onSelect();
  });

  return row;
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

  const matchesListedEndpoint =
    currentProvider !== null &&
    endpoints.some((endpoint) => endpoint.tag === currentProvider);

  if (currentProvider !== null && !matchesListedEndpoint) {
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
          : "Strict pin — fail instead of routing to other providers",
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

  const hasLatencyMetrics = endpoints.some(
    (endpoint) => endpoint.latencyMsP50 !== null,
  );
  const endpointsHeader =
    endpoints.length > 0 ? `Endpoints (${endpoints.length})` : "Endpoints";

  const endpointsSection = createSection({
    header: endpointsHeader,
    headerAction: refreshBtn,
    rows: [],
    footer: hasLatencyMetrics
      ? "Sorted by p50 time to first token (last 30m)."
      : undefined,
  });
  const endpointsCard = endpointsSection.querySelector(
    ".tg-section",
  ) as HTMLElement;

  if (endpoints.length > 0) {
    const listContainer = el("div", "tg-endpoint-list");

    const renderEndpointRows = (): void => {
      listContainer.replaceChildren();
      const filtered = filterEndpointSuggestions(endpoints, filterQuery);
      if (filtered.length === 0) {
        const emptyRow = el("div", "tg-row tg-row--empty");
        emptyRow.appendChild(
          el("span", "tg-row-subtitle", "No matching endpoints."),
        );
        listContainer.appendChild(emptyRow);
        return;
      }
      for (const endpoint of filtered) {
        listContainer.appendChild(
          createEndpointRow({
            endpoint,
            selected: currentProvider === endpoint.tag,
            onSelect: () => selectProvider(endpoint.tag),
          }),
        );
      }
    };

    if (endpoints.length > 6) {
      const filterRow = el("div", "tg-row tg-model-combobox-row");
      const filterInput = el(
        "input",
        "tg-inline-input tg-inline-input--left tg-endpoint-filter-input",
      );
      filterInput.type = "text";
      filterInput.value = filterQuery;
      filterInput.placeholder = "Filter providers…";
      filterInput.autocomplete = "off";
      filterInput.autocapitalize = "off";
      filterInput.spellcheck = false;
      filterInput.dataset.providerFilter = "1";
      filterInput.addEventListener("input", () => {
        filterQuery = filterInput.value;
        renderEndpointRows();
      });
      filterRow.appendChild(filterInput);
      endpointsCard.appendChild(filterRow);
    }

    renderEndpointRows();
    endpointsCard.appendChild(listContainer);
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
