import { describe, expect, test } from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminModelEndpointInfo } from "../../types.ts";
import type { ModelEndpointsEntry, ProviderTarget } from "../state.ts";
import { renderProviderScreen, resetProviderScreenState } from "./provider.ts";
import {
  createMockScreenContext,
  installMockDom,
  makeDefaultSettings,
  type MockElement,
} from "./test-helpers.ts";

const mockDocument = installMockDom(resetProviderScreenState);

const SAMPLE_ENDPOINTS: AdminModelEndpointInfo[] = [
  {
    tag: "modelrun/fp8",
    providerName: "ModelRun",
    quantization: "fp8",
    serviceTier: null,
    contextLength: 1_048_576,
    promptPricePerMillion: 0.14,
    completionPricePerMillion: 0.42,
    latencyMsP50: 450,
    throughputTpsP50: 148,
    uptimePercent: 100,
    status: 0,
  },
  {
    tag: "particle-ai",
    providerName: "Particle AI",
    quantization: "fp8",
    serviceTier: null,
    contextLength: 1_048_576,
    promptPricePerMillion: 0.15,
    completionPricePerMillion: 0.45,
    latencyMsP50: 4_000,
    throughputTpsP50: 44,
    uptimePercent: 98.2,
    status: 0,
  },
];

function createHarness(options?: {
  target?: ProviderTarget;
  settings?: Partial<RuntimeSettings>;
  endpointsEntry?: ModelEndpointsEntry;
}) {
  const target = options?.target ?? "primary";
  const settings = makeDefaultSettings(options?.settings);
  const endpointsMap = new Map<string, ModelEndpointsEntry>();
  if (options?.endpointsEntry) {
    const modelId =
      target === "compaction"
        ? (settings.compactionModel ?? settings.model)
        : settings.model;
    endpointsMap.set(modelId, options.endpointsEntry);
  }
  const loadCalls: Array<{ model: string; force?: boolean | undefined }> = [];
  let root: MockElement | undefined;

  const { ctx, updates } = createMockScreenContext({
    settings,
    data: { modelEndpointsByModel: endpointsMap },
    onRerender: () => {
      root = renderProviderScreen(ctx, target) as unknown as MockElement;
    },
    overrides: {
      loadModelEndpoints: async (model, opts) => {
        loadCalls.push({ model, force: opts?.force });
      },
    },
  });

  root = renderProviderScreen(ctx, target) as unknown as MockElement;
  return {
    ctx,
    getRoot: () => root!,
    get updateCalls() {
      return updates.map(({ key, value }) => ({ key, value }));
    },
    loadCalls,
  };
}

function ready(endpoints = SAMPLE_ENDPOINTS): ModelEndpointsEntry {
  return { endpoints, status: "ready", cachedAt: Date.now() };
}

function catalog(count: number): AdminModelEndpointInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    ...SAMPLE_ENDPOINTS[0]!,
    tag: `provider-${i}/fp8`,
    providerName: `Provider ${i}`,
    latencyMsP50: 450 + 100 * i,
  }));
}

describe("renderProviderScreen", () => {
  test("compares the pin with the fastest alternative and highlights each better result", () => {
    const h = createHarness({
      settings: { modelProvider: "particle-ai" },
      endpointsEntry: ready([
        SAMPLE_ENDPOINTS[0]!,
        {
          ...SAMPLE_ENDPOINTS[1]!,
          serviceTier: "priority",
          throughputTpsP50: 162,
          promptPricePerMillion: 0.14,
          completionPricePerMillion: 0.39,
        },
      ]),
    });
    const root = h.getRoot();
    const headers = root.querySelectorAll(".tg-endpoint-header");
    expect(
      headers.map(
        (header) => header.querySelector(".tg-endpoint-role")?.textContent,
      ),
    ).toEqual(["Pinned", "Compare"]);
    expect(headers[0]!.textContent).toContain("Particle AIFP8 · Priority");
    expect(headers[1]!.textContent).toContain("ModelRun");
    expect(headers[1]!.querySelector(".tg-endpoint-avatar")!.textContent).toBe(
      "MR",
    );
    expect(
      root
        .querySelectorAll("tr")
        .slice(1)
        .map((row) => row.children.map((cell) => cell.textContent)),
    ).toEqual([
      ["First token", "4s", "0.45s"],
      ["Throughput", "162 tok/s", "148 tok/s"],
      ["Input / 1M", "$0.14", "$0.14"],
      ["Output / 1M", "$0.39", "$0.42"],
      ["Uptime", "98.2%", "100%"],
    ]);
    expect(
      root
        .querySelectorAll(".tg-endpoint-best")
        .map((cell) => cell.textContent),
    ).toEqual(["0.45s", "162 tok/s", "$0.39", "100%"]);
    const actions = root.querySelectorAll(".tg-endpoint-pin");
    expect(actions).toHaveLength(1);
    expect(actions[0]!.textContent).toBe("Pin ModelRun FP8");
    actions[0]!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("modelrun/fp8");
    expect(h.getRoot().querySelector(".tg-endpoint-pin")!.textContent).toBe(
      "Pin Particle AI FP8",
    );
  });

  test("omits wholly missing metrics and preserves partial and zero values without a winner", () => {
    const empty = {
      ...SAMPLE_ENDPOINTS[0]!,
      latencyMsP50: null,
      throughputTpsP50: null,
      promptPricePerMillion: null,
      completionPricePerMillion: null,
      uptimePercent: null,
      status: -1,
    };
    const h = createHarness({
      endpointsEntry: ready([
        empty,
        { ...empty, tag: "other", completionPricePerMillion: 0 },
      ]),
    });
    const root = h.getRoot();
    expect(root.textContent).toContain("Degraded");
    expect(root.textContent).not.toContain("Fastest");
    const rows = root.querySelectorAll("tr");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toBe("Output / 1M—$0");
    expect(root.querySelector(".tg-endpoint-best")).toBeNull();
  });

  test("Automatic can pin either endpoint in one tap, change fallbacks, and clear the pin", () => {
    const h = createHarness({ endpointsEntry: ready() });
    const root = h.getRoot();
    expect(
      root.querySelector('[role="radio"]')?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(root.querySelector('[role="switch"]')).toBeNull();
    expect(root.querySelector(".tg-endpoint-role")!.textContent).toBe(
      "Fastest",
    );
    const actions = root.querySelectorAll(".tg-endpoint-pin");
    expect(actions.map((action) => action.textContent)).toEqual([
      "Pin ModelRun FP8",
      "Pin Particle AI FP8",
    ]);
    actions[0]!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("modelrun/fp8");
    const toggle = h.getRoot().querySelector('[role="switch"]')!;
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    toggle.dispatch("change");
    expect(h.ctx.data.draft.modelProviderAllowFallbacks).toBe(false);
    h.getRoot().querySelector('[role="radio"]')!.click();
    expect(h.ctx.data.draft.modelProvider).toBeNull();
    h.getRoot().querySelectorAll(".tg-endpoint-pin")[1]!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("particle-ai");
  });

  test("wraps around challengers, keeps the pair after a pin, and resets on leaving", () => {
    const endpoints = catalog(5);
    const h = createHarness({ endpointsEntry: ready(endpoints) });
    const root = h.getRoot();
    const next = root.querySelector('[aria-label="Next endpoint"]')!;
    const previous = root.querySelector('[aria-label="Previous endpoint"]')!;
    expect(root.querySelectorAll(".tg-endpoint-dot")).toHaveLength(4);
    previous.click();
    expect(root.querySelector(".tg-endpoint-dot--active")).toBe(
      root.querySelectorAll(".tg-endpoint-dot")[3]!,
    );
    expect(root.querySelector('[role="status"]')!.textContent).toContain(
      "Provider 4",
    );
    next.click();
    next.click();
    expect(h.updateCalls).toEqual([]);
    root.querySelectorAll(".tg-endpoint-pin")[1]!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("provider-2/fp8");
    expect(h.getRoot().querySelector(".tg-endpoint-pin")!.textContent).toBe(
      "Pin Provider 0 FP8",
    );
    h.getRoot().querySelector('[aria-label="Next endpoint"]')!.click();
    h.ctx.rerender();
    expect(h.getRoot().querySelector(".tg-endpoint-pin")!.textContent).toBe(
      "Pin Provider 1 FP8",
    );
    resetProviderScreenState();
    h.ctx.rerender();
    expect(h.getRoot().querySelector(".tg-endpoint-pin")!.textContent).toBe(
      "Pin Provider 0 FP8",
    );
  });

  test("tracks the selected challenger by tag when a refresh reorders or removes endpoints", () => {
    const endpoints = catalog(4);
    const h = createHarness({
      settings: { modelProvider: "provider-0/fp8" },
      endpointsEntry: ready(endpoints),
    });
    h.getRoot().querySelector('[aria-label="Next endpoint"]')!.click();
    const refresh = (items: AdminModelEndpointInfo[]): string => {
      h.ctx.data.modelEndpointsByModel.set(
        h.ctx.data.draft.model,
        ready(items),
      );
      h.ctx.rerender();
      return h.getRoot().querySelector(".tg-endpoint-pin")!.textContent;
    };
    expect(refresh([endpoints[2]!, endpoints[0]!, endpoints[1]!])).toBe(
      "Pin Provider 2 FP8",
    );
    expect(refresh([endpoints[0]!, endpoints[1]!])).toBe("Pin Provider 1 FP8");
    expect(h.updateCalls).toEqual([]);
  });

  test("opens details for either column, restores focus on dismissal, and pins from the sheet", () => {
    const h = createHarness({
      settings: { modelProvider: "modelrun/fp8" },
      endpointsEntry: ready([
        SAMPLE_ENDPOINTS[0]!,
        {
          ...SAMPLE_ENDPOINTS[1]!,
          status: -1,
          serviceTier: "priority",
          throughputTpsP50: null,
        },
      ]),
    });
    const root = h.getRoot();
    const [left, right] = root.querySelectorAll(".tg-endpoint-header");
    left!.click();
    const pinned = root.querySelector("dialog")!;
    expect(pinned.getAttribute("aria-label")).toBe("Endpoint details");
    expect(pinned.textContent).toContain("Pinned endpoint");
    expect(pinned.querySelector(".tg-endpoint-pin")).toBeNull();
    expect(pinned.querySelector(".tg-row-subtitle--mono")!.textContent).toBe(
      "modelrun/fp8",
    );
    pinned.querySelector(".tg-text-btn")!.click();
    expect(root.querySelector("dialog")).toBeNull();
    expect(mockDocument.activeElement).toBe(left!);

    right!.click();
    const details = root.querySelector("dialog")!;
    expect(details.textContent).toContain("FP8 · Priority");
    expect(details.textContent).toContain("1,048,576 tokens");
    expect(details.textContent).toContain("Throughput—");
    expect(details.querySelector(".tg-pill--warn")?.textContent).toBe(
      "Degraded",
    );
    const done = details.querySelector(".tg-text-btn")!;
    const action = details.querySelector(".tg-endpoint-pin")!;
    expect(mockDocument.activeElement).toBe(done);
    details.dispatch("keydown", {
      key: "Tab",
      target: done,
      shiftKey: true,
      preventDefault() {},
    });
    expect(mockDocument.activeElement).toBe(action);
    details.dispatch("keydown", {
      key: "Tab",
      target: action,
      preventDefault() {},
    });
    expect(mockDocument.activeElement).toBe(done);
    details.dispatch("cancel", { preventDefault() {} });
    expect(root.querySelector("dialog")).toBeNull();
    expect(mockDocument.activeElement).toBe(right!);
    expect(h.updateCalls).toHaveLength(0);
    right!.click();
    root.querySelector("dialog")!.querySelector(".tg-endpoint-pin")!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("particle-ai");
    expect(h.getRoot().querySelector("dialog")).toBeNull();
  });

  test("shows a single endpoint without a challenger or duplicate pin action", () => {
    const h = createHarness({
      target: "compaction",
      settings: { compactionModel: "small" },
      endpointsEntry: ready([
        { ...SAMPLE_ENDPOINTS[0]!, contextLength: null, quantization: null },
      ]),
    });
    const root = h.getRoot();
    expect(root.querySelector(".tg-endpoint-pager")).toBeNull();
    expect(root.querySelectorAll(".tg-endpoint-header")).toHaveLength(1);
    expect(root.querySelectorAll("td")).toHaveLength(5);
    expect(root.querySelector(".tg-endpoint-best")).toBeNull();
    root.querySelector(".tg-endpoint-header")!.click();
    const details = root.querySelector("dialog")!;
    expect(details.textContent).not.toContain("Context length");
    details.dispatch("keydown", { key: "Escape", preventDefault() {} });
    expect(root.querySelector("dialog")).toBeNull();
    expect(root.querySelector(".tg-endpoint-pin")!.textContent).toBe(
      "Pin ModelRun",
    );
    root.querySelector(".tg-endpoint-pin")!.click();
    expect(h.updateCalls).toEqual([
      { key: "compactionProvider", value: "modelrun/fp8" },
    ]);
    expect(h.getRoot().querySelector(".tg-endpoint-role")?.textContent).toBe(
      "Pinned",
    );
    expect(h.getRoot().querySelector(".tg-endpoint-pin")).toBeNull();
  });

  test("offers quick selection at six endpoints and switches from dots to a counter after seven challengers", () => {
    for (const count of [6, 8, 9, 25]) {
      const h = createHarness({ endpointsEntry: ready(catalog(count)) });
      const root = h.getRoot();
      const position = root.querySelector(".tg-endpoint-position")!;
      expect(position.tagName).toBe("button");
      expect(position.querySelectorAll(".tg-endpoint-dot")).toHaveLength(
        count <= 8 ? count - 1 : 0,
      );
      if (count > 8) expect(position.textContent).toBe(`1 / ${count - 1}`);
      position.click();
      const picker = root.querySelector("dialog")!;
      expect(picker.querySelectorAll('[role="radio"]')).toHaveLength(count - 1);
      expect(picker.textContent).not.toContain("provider-0/fp8");
      const input = picker.querySelector("input")!;
      input.value = "missing";
      input.dispatch("input");
      expect(picker.textContent).toContain("No matching endpoints");
      input.value = `provider-${count - 1} fp8`;
      input.dispatch("input");
      picker.querySelector('[role="radio"]')!.click();
      expect(root.querySelector("dialog")).toBeNull();
      expect(mockDocument.activeElement).toBe(position);
      expect(h.updateCalls).toHaveLength(0);
      expect(root.querySelectorAll(".tg-endpoint-pin")[1]!.textContent).toBe(
        `Pin Provider ${count - 1} FP8`,
      );
      if (count > 8)
        expect(position.textContent).toBe(`${count - 1} / ${count - 1}`);
      resetProviderScreenState();
    }
  });

  test("keeps refresh, loading, empty and unlisted routing states", () => {
    const loading = createHarness().getRoot();
    expect(loading.textContent).toContain("Loading OpenRouter endpoints");
    expect(loading.querySelector(".tg-text-btn")!.disabled).toBe(true);
    const empty = createHarness({ endpointsEntry: ready([]) }).getRoot();
    expect(empty.textContent).toContain("No selectable endpoints");
    const h = createHarness({
      settings: { modelProvider: "unlisted" },
      endpointsEntry: ready(),
    });
    expect(h.getRoot().textContent).toContain(
      "Custom provider slug (not listed",
    );
    expect(h.getRoot().querySelector(".tg-endpoint-role--pinned")).toBeNull();
    expect(h.getRoot().querySelector('[role="switch"]')).not.toBeNull();
    h.getRoot().querySelector(".tg-text-btn")!.click();
    expect(h.loadCalls).toEqual([
      { model: h.ctx.data.draft.model, force: true },
    ]);
  });

  test("supports pinning a custom base provider slug and validates whitespace", () => {
    const h = createHarness({
      endpointsEntry: {
        endpoints: SAMPLE_ENDPOINTS,
        status: "ready",
        cachedAt: Date.now(),
      },
    });

    const input = h.getRoot().querySelector("input");
    const pinBtn = h.getRoot().querySelector(".tg-primary-btn-sm");
    expect(input).not.toBeNull();
    expect(pinBtn).not.toBeNull();

    // Whitespace rejected
    input!.value = "bad slug";
    input!.dispatch("input");
    pinBtn!.click();
    expect(h.ctx.data.draft.modelProvider).toBeNull();
    expect(h.getRoot().textContent).toContain("must not contain spaces");

    // Valid base slug accepted and displayed with Provider pill
    const nextInput = h.getRoot().querySelector("input");
    const nextPinBtn = h.getRoot().querySelector(".tg-primary-btn-sm");
    nextInput!.value = "modelrun";
    nextInput!.dispatch("input");
    nextPinBtn!.click();
    expect(h.ctx.data.draft.modelProvider).toBe("modelrun");
    expect(h.getRoot().textContent).toContain("Pinned base provider");
  });

  test("shows Retry action when endpoints are unavailable and inheritance notice for inherited compaction", () => {
    const unavailable = createHarness({
      endpointsEntry: {
        endpoints: [],
        status: "unavailable",
        cachedAt: null,
      },
    });
    expect(unavailable.getRoot().textContent).toContain(
      "OpenRouter endpoints are unavailable.",
    );
    const retryBtn = unavailable.getRoot().querySelector(".tg-model-retry-btn");
    expect(retryBtn).not.toBeNull();
    retryBtn!.click();
    expect(unavailable.loadCalls).toEqual([
      { model: "deepseek/deepseek-v4.1-flash", force: true },
    ]);

    const input = unavailable.getRoot().querySelector("input")!;
    input.value = "custom/fast";
    input.dispatch("input");
    unavailable.getRoot().querySelector(".tg-primary-btn-sm")!.click();
    expect(unavailable.ctx.data.draft.modelProvider).toBe("custom/fast");
    expect(unavailable.getRoot().textContent).toContain("Pinned provider slug");

    const inherited = createHarness({
      target: "compaction",
      settings: { compactionModel: null, modelProvider: "modelrun/fp8" },
    });
    expect(inherited.getRoot().textContent).toContain(
      "Compaction currently inherits deepseek/deepseek-v4.1-flash (modelrun/fp8).",
    );
  });
});
