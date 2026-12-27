import { describe, expect, test } from "bun:test";
import { createLogger } from "../log.ts";
import {
  createOpenRouterDecisionModelCatalog,
  createOpenRouterModelCatalog,
  createOpenRouterTranscriptionModelCatalog,
  fetchOpenRouterDecisionModels,
  fetchOpenRouterModels,
  fetchOpenRouterTranscriptionModels,
  OPENROUTER_DECISION_MODELS_URL,
  OPENROUTER_MODELS_URL,
  OPENROUTER_TRANSCRIPTION_MODELS_URL,
} from "./openrouter-models.ts";
import type { AdminModelInfo } from "./types.ts";

function makeJsonFetch(
  body: unknown,
  opts?: { status?: number; onReq?: (url: string, headers: Headers) => void },
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    opts?.onReq?.(String(input), new Headers(init?.headers));
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      {
        status: opts?.status ?? 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;
}

function makeTestLogger() {
  const logs: string[] = [];
  const logger = createLogger("pretty", (r) =>
    logs.push(`${r.level}:${r.msg}`),
  );
  return { logs, logger };
}

const mk = (
  id: string,
  name: string,
  contextLength: number | null,
  supportsImages: boolean,
  extra?: Partial<AdminModelInfo>,
): AdminModelInfo => ({ id, name, contextLength, supportsImages, ...extra });

describe("fetchOpenRouterModels", () => {
  test("parses OpenRouter models, deduplicates IDs, and normalizes fields", async () => {
    let url = "";
    let accept = "";
    const mockFetch = makeJsonFetch(
      {
        data: [
          {
            id: " openai/gpt-5.4 ",
            name: "  OpenAI: GPT-5.4  ",
            context_length: 400_000,
            architecture: { input_modalities: ["text", "image"] },
            reasoning: {
              mandatory: false,
              default_enabled: false,
              default_effort: "medium",
              supported_efforts: ["xhigh", "high", "medium", "low", "none"],
            },
          },
          { id: "openai/gpt-5.4", name: "Duplicate", context_length: 128_000 },
          {
            id: "deepseek/deepseek-r1",
            name: "   ",
            context_length: 0,
            architecture: { input_modalities: ["text"] },
            reasoning: {
              mandatory: true,
              default_enabled: true,
              default_effort: "high",
              supported_efforts: ["max", "high", "none"],
            },
          },
          {
            id: "custom/param-only-reasoning",
            name: "Param Only",
            context_length: 64_000,
            supported_parameters: ["reasoning", "temperature"],
          },
          {
            id: "meta-llama/llama-3.3-70b-instruct",
            name: "Llama 3.3 70B",
            context_length: 131_072,
            supported_parameters: ["temperature"],
          },
          { id: "", name: "Invalid empty ID" },
          null,
        ],
      },
      {
        onReq: (u, h) => {
          url = u;
          accept = h.get("accept") ?? "";
        },
      },
    );

    const models = await fetchOpenRouterModels({ fetchFn: mockFetch });
    expect([url, accept]).toEqual([OPENROUTER_MODELS_URL, "application/json"]);
    expect(models).toEqual([
      mk("openai/gpt-5.4", "OpenAI: GPT-5.4", 400_000, true, {
        inputModalities: ["text", "image"],
        reasoning: {
          mandatory: false,
          defaultEnabled: false,
          defaultEffort: "medium",
          supportedEfforts: ["none", "low", "medium", "high", "xhigh"],
        },
      }),
      mk("deepseek/deepseek-r1", "deepseek/deepseek-r1", null, false, {
        inputModalities: ["text"],
        reasoning: {
          mandatory: true,
          defaultEnabled: true,
          defaultEffort: "high",
          supportedEfforts: ["high", "max"],
        },
      }),
      mk("custom/param-only-reasoning", "Param Only", 64_000, false, {
        reasoning: {
          mandatory: false,
          defaultEnabled: null,
          defaultEffort: null,
          supportedEfforts: null,
        },
      }),
      mk("meta-llama/llama-3.3-70b-instruct", "Llama 3.3 70B", 131_072, false, {
        reasoning: null,
      }),
    ]);
  });

  test("normalizes full architecture.input_modalities and preserves supportsImages compatibility", async () => {
    const mockFetch = makeJsonFetch({
      data: [
        {
          id: "google/gemini-2.5-pro",
          name: "Google: Gemini 2.5 Pro",
          context_length: 1_048_576,
          architecture: {
            input_modalities: [
              " Text ",
              "IMAGE",
              "audio",
              "Video",
              "file",
              "image",
              "  ",
              42,
              null,
            ],
          },
        },
        {
          id: "vendor/text-and-audio",
          name: "Text and Audio",
          context_length: 64_000,
          architecture: { input_modalities: ["TEXT", "Audio"] },
        },
        {
          id: "vendor/no-architecture",
          name: "No Architecture",
          context_length: 32_000,
        },
      ],
    });

    expect(await fetchOpenRouterModels({ fetchFn: mockFetch })).toEqual([
      mk("google/gemini-2.5-pro", "Google: Gemini 2.5 Pro", 1_048_576, true, {
        inputModalities: ["text", "image", "audio", "video", "file"],
        reasoning: null,
      }),
      mk("vendor/text-and-audio", "Text and Audio", 64_000, false, {
        inputModalities: ["text", "audio"],
        reasoning: null,
      }),
      mk("vendor/no-architecture", "No Architecture", 32_000, false, {
        reasoning: null,
      }),
    ]);

    const catalog = createOpenRouterModelCatalog({
      loader: async () => [
        mk("custom/modalities-sync", "Modalities Sync", 128_000, false, {
          inputModalities: ["Text", " IMAGE ", "File", "image"],
        }),
        mk("custom/legacy-vision", "Legacy Vision", 128_000, true),
      ],
    });
    expect((await catalog.getCatalog()).models).toEqual([
      mk("custom/modalities-sync", "Modalities Sync", 128_000, true, {
        inputModalities: ["text", "image", "file"],
      }),
      mk("custom/legacy-vision", "Legacy Vision", 128_000, true),
    ]);
  });

  test("rejects non-OK HTTP responses and malformed payloads", async () => {
    await expect(
      fetchOpenRouterModels({
        fetchFn: makeJsonFetch("Service Unavailable", { status: 503 }),
      }),
    ).rejects.toThrow("HTTP 503");
    await expect(
      fetchOpenRouterModels({ fetchFn: makeJsonFetch({ models: [] }) }),
    ).rejects.toThrow("Unexpected OpenRouter models payload");
  });

  test("rejects empty model catalog payloads and responses with only malformed items", async () => {
    await expect(
      fetchOpenRouterModels({ fetchFn: makeJsonFetch({ data: [] }) }),
    ).rejects.toThrow("empty model catalog");
    await expect(
      fetchOpenRouterModels({
        fetchFn: makeJsonFetch({
          data: [null, { id: "   " }, { name: "Missing ID" }],
        }),
      }),
    ).rejects.toThrow("empty model catalog");
  });
});

describe("createOpenRouterModelCatalog", () => {
  const sampleModels: AdminModelInfo[] = [
    mk("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 128_000, false),
    mk("anthropic/claude-sonnet-4.6", "Claude Sonnet 4.6", 1_000_000, true),
  ];

  test("caches within TTL, refetches after expiry, and coalesces concurrent calls", async () => {
    let now = 1_000;
    let calls = 0;
    let resolveLoad: ((models: AdminModelInfo[]) => void) | undefined;
    const catalog = createOpenRouterModelCatalog({
      ttlMs: 5_000,
      nowMs: () => now,
      loader: () => {
        calls += 1;
        return new Promise((resolve) => {
          resolveLoad = resolve;
        });
      },
    });

    const p1 = catalog.getCatalog();
    const p2 = catalog.getCatalog();
    expect(calls).toBe(1);

    resolveLoad!(sampleModels);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({
      available: true,
      cachedAt: 1_000,
      models: sampleModels,
    });
    expect(r1.idSet.has("anthropic/claude-sonnet-4.6")).toBe(true);
    expect(r2.models).toEqual(sampleModels);

    now = 5_999;
    expect((await catalog.getCatalog()).cachedAt).toBe(1_000);
    expect(calls).toBe(1);

    now = 6_000;
    const p3 = catalog.getCatalog();
    expect(calls).toBe(2);
    resolveLoad!([
      ...sampleModels,
      mk("openai/gpt-5.4", "GPT-5.4", 400_000, true),
    ]);
    const r3 = await p3;
    expect(r3.cachedAt).toBe(6_000);
    expect(r3.idSet.has("openai/gpt-5.4")).toBe(true);
  });

  test("returns stale cache when upstream fails after prior success, and unavailable on cold cache failure", async () => {
    let now = 10_000;
    let shouldFail = true;
    const { logs, logger } = makeTestLogger();
    const catalog = createOpenRouterModelCatalog({
      ttlMs: 1_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        if (shouldFail) throw new Error("network down");
        return sampleModels;
      },
    });

    expect(await catalog.getCatalog()).toMatchObject({
      available: false,
      models: [],
      cachedAt: null,
    });
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);

    shouldFail = false;
    expect(await catalog.getCatalog()).toMatchObject({
      available: true,
      models: sampleModels,
      cachedAt: 10_000,
    });

    now = 12_000;
    shouldFail = true;
    expect(await catalog.getCatalog()).toMatchObject({
      available: true,
      models: sampleModels,
      cachedAt: 10_000,
    });
    expect(logs).toHaveLength(2);
  });

  test("treats empty loader result as unavailable on cold cache and falls back to stale cache on warm cache", async () => {
    let now = 20_000;
    let returnEmpty = true;
    const { logs, logger } = makeTestLogger();
    const catalog = createOpenRouterModelCatalog({
      ttlMs: 1_000,
      nowMs: () => now,
      logger,
      loader: async () => (returnEmpty ? [] : sampleModels),
    });

    const coldRes = await catalog.getCatalog();
    expect(coldRes).toMatchObject({
      available: false,
      models: [],
      cachedAt: null,
    });
    expect(coldRes.idSet.size).toBe(0);
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);

    returnEmpty = false;
    expect(await catalog.getCatalog()).toMatchObject({
      available: true,
      models: sampleModels,
      cachedAt: 20_000,
    });

    now = 22_000;
    returnEmpty = true;
    const staleRes = await catalog.getCatalog();
    expect(staleRes).toMatchObject({
      available: true,
      models: sampleModels,
      cachedAt: 20_000,
    });
    expect(staleRes.idSet.has("anthropic/claude-sonnet-4.6")).toBe(true);
    expect(logs).toHaveLength(2);
  });

  test("bypasses TTL cache on forceRefresh and preserves stale cache if forced refresh fails", async () => {
    let now = 30_000;
    let calls = 0;
    let shouldFail = false;
    let current: AdminModelInfo[] = [sampleModels[0]!];
    const { logs, logger } = makeTestLogger();
    const catalog = createOpenRouterModelCatalog({
      ttlMs: 60_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        calls += 1;
        if (shouldFail) throw new Error("forced refresh failed");
        return current;
      },
    });

    expect(await catalog.getCatalog()).toMatchObject({
      models: [sampleModels[0]!],
      cachedAt: 30_000,
    });
    expect(calls).toBe(1);

    now = 35_000;
    current = sampleModels;
    expect((await catalog.getCatalog()).models).toEqual([sampleModels[0]!]);
    expect(calls).toBe(1);

    now = 40_000;
    const refreshed = await catalog.getCatalog({ forceRefresh: true });
    expect(calls).toBe(2);
    expect(refreshed).toMatchObject({
      available: true,
      models: sampleModels,
      cachedAt: 40_000,
    });
    expect(refreshed.idSet.has("anthropic/claude-sonnet-4.6")).toBe(true);

    now = 45_000;
    shouldFail = true;
    expect(await catalog.getCatalog({ forceRefresh: true })).toMatchObject({
      available: true,
      models: sampleModels,
      cachedAt: 40_000,
    });
    expect(calls).toBe(3);
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);
  });
});

describe("fetchOpenRouterDecisionModels", () => {
  test("uses OPENROUTER_DECISION_MODELS_URL by default and normalizes decision models", async () => {
    let url = "";
    const models = await fetchOpenRouterDecisionModels({
      fetchFn: makeJsonFetch(
        {
          data: [
            {
              id: "google/gemini-decision-2",
              name: "Google: Gemini Decision 2",
              context_length: 128_000,
              architecture: { input_modalities: ["text"] },
            },
          ],
        },
        { onReq: (u) => (url = u) },
      ),
    });
    expect(url).toBe(OPENROUTER_DECISION_MODELS_URL);
    expect(models).toEqual([
      mk(
        "google/gemini-decision-2",
        "Google: Gemini Decision 2",
        128_000,
        false,
        {
          inputModalities: ["text"],
          reasoning: null,
        },
      ),
    ]);
  });

  test("allows overriding url when fetching decision models", async () => {
    let url = "";
    const customUrl = "https://example.test/decision-models";
    const models = await fetchOpenRouterDecisionModels({
      url: customUrl,
      fetchFn: makeJsonFetch(
        { data: [{ id: "openai/decision-mini", name: "Decision Mini" }] },
        { onReq: (u) => (url = u) },
      ),
    });
    expect(url).toBe(customUrl);
    expect(models).toHaveLength(1);
  });
});

describe("createOpenRouterDecisionModelCatalog", () => {
  const decisionModels = [
    mk("google/gemini-decision-2", "Google: Gemini Decision 2", 128_000, false),
  ];

  test("caches within TTL and falls back to stale cache or unavailable on loader errors", async () => {
    let now = 5_000;
    let calls = 0;
    let shouldFail = false;
    const { logs, logger } = makeTestLogger();

    const cold = createOpenRouterDecisionModelCatalog({
      ttlMs: 1_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        throw new Error("upstream unavailable");
      },
    });
    expect(await cold.getCatalog()).toMatchObject({
      available: false,
      models: [],
      cachedAt: null,
    });
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);

    const catalog = createOpenRouterDecisionModelCatalog({
      ttlMs: 2_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        calls += 1;
        if (shouldFail) throw new Error("temporary outage");
        return decisionModels;
      },
    });

    const first = await catalog.getCatalog();
    expect(first).toMatchObject({
      available: true,
      models: decisionModels,
      cachedAt: 5_000,
    });
    expect(first.idSet.has("google/gemini-decision-2")).toBe(true);
    expect(calls).toBe(1);

    now = 6_500;
    expect((await catalog.getCatalog()).cachedAt).toBe(5_000);
    expect(calls).toBe(1);

    now = 6_800;
    expect((await catalog.getCatalog({ forceRefresh: true })).cachedAt).toBe(
      6_800,
    );
    expect(calls).toBe(2);

    now = 9_500;
    shouldFail = true;
    expect(await catalog.getCatalog()).toMatchObject({
      available: true,
      models: decisionModels,
      cachedAt: 6_800,
    });
    expect(calls).toBe(3);
    expect(logs).toHaveLength(2);
  });
});

describe("fetchOpenRouterTranscriptionModels and createOpenRouterTranscriptionModelCatalog", () => {
  test("queries OpenRouter transcription models URL and caches results", async () => {
    let url = "";
    const models = await fetchOpenRouterTranscriptionModels({
      fetchFn: makeJsonFetch(
        {
          data: [
            {
              id: "openai/gpt-4o-mini-transcribe",
              name: "OpenAI: GPT-4o Mini Transcribe",
              context_length: 16_000,
              architecture: { input_modalities: ["audio"] },
            },
          ],
        },
        { onReq: (u) => (url = u) },
      ),
    });
    expect(url).toBe(OPENROUTER_TRANSCRIPTION_MODELS_URL);
    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe("openai/gpt-4o-mini-transcribe");

    const catalog = createOpenRouterTranscriptionModelCatalog({
      loader: async () => models,
    });
    const res = await catalog.getCatalog();
    expect(res.available).toBe(true);
    expect(res.idSet.has("openai/gpt-4o-mini-transcribe")).toBe(true);
  });
});
