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

describe("fetchOpenRouterModels", () => {
  test("parses OpenRouter models, deduplicates IDs, and normalizes fields", async () => {
    let requestedUrl = "";
    let requestedAccept = "";

    const mockFetch = (async (input, init) => {
      requestedUrl = String(input);
      requestedAccept = new Headers(init?.headers).get("accept") ?? "";
      return new Response(
        JSON.stringify({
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
            {
              id: "openai/gpt-5.4",
              name: "Duplicate should be skipped",
              context_length: 128_000,
            },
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
            {
              id: "",
              name: "Invalid empty ID",
            },
            null,
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const models = await fetchOpenRouterModels({ fetchFn: mockFetch });
    expect(requestedUrl).toBe(OPENROUTER_MODELS_URL);
    expect(requestedAccept).toBe("application/json");
    expect(models).toEqual([
      {
        id: "openai/gpt-5.4",
        name: "OpenAI: GPT-5.4",
        contextLength: 400_000,
        supportsImages: true,
        inputModalities: ["text", "image"],
        reasoning: {
          mandatory: false,
          defaultEnabled: false,
          defaultEffort: "medium",
          supportedEfforts: ["none", "low", "medium", "high", "xhigh"],
        },
      },
      {
        id: "deepseek/deepseek-r1",
        name: "deepseek/deepseek-r1",
        contextLength: null,
        supportsImages: false,
        inputModalities: ["text"],
        reasoning: {
          mandatory: true,
          defaultEnabled: true,
          defaultEffort: "high",
          supportedEfforts: ["high", "max"],
        },
      },
      {
        id: "custom/param-only-reasoning",
        name: "Param Only",
        contextLength: 64_000,
        supportsImages: false,
        reasoning: {
          mandatory: false,
          defaultEnabled: null,
          defaultEffort: null,
          supportedEfforts: null,
        },
      },
      {
        id: "meta-llama/llama-3.3-70b-instruct",
        name: "Llama 3.3 70B",
        contextLength: 131_072,
        supportsImages: false,
        reasoning: null,
      },
    ]);
  });

  test("normalizes full architecture.input_modalities and preserves supportsImages compatibility", async () => {
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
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
              architecture: {
                input_modalities: ["TEXT", "Audio"],
              },
            },
            {
              id: "vendor/no-architecture",
              name: "No Architecture",
              context_length: 32_000,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const models = await fetchOpenRouterModels({ fetchFn: mockFetch });
    expect(models).toEqual([
      {
        id: "google/gemini-2.5-pro",
        name: "Google: Gemini 2.5 Pro",
        contextLength: 1_048_576,
        supportsImages: true,
        inputModalities: ["text", "image", "audio", "video", "file"],
        reasoning: null,
      },
      {
        id: "vendor/text-and-audio",
        name: "Text and Audio",
        contextLength: 64_000,
        supportsImages: false,
        inputModalities: ["text", "audio"],
        reasoning: null,
      },
      {
        id: "vendor/no-architecture",
        name: "No Architecture",
        contextLength: 32_000,
        supportsImages: false,
        reasoning: null,
      },
    ]);

    // Custom catalog loader normalizes inputModalities and syncs supportsImages
    const catalog = createOpenRouterModelCatalog({
      loader: async () => [
        {
          id: "custom/modalities-sync",
          name: "Modalities Sync",
          contextLength: 128_000,
          supportsImages: false,
          inputModalities: ["Text", " IMAGE ", "File", "image"],
        },
        {
          id: "custom/legacy-vision",
          name: "Legacy Vision",
          contextLength: 128_000,
          supportsImages: true,
        },
      ],
    });
    const res = await catalog.getCatalog();
    expect(res.models).toEqual([
      {
        id: "custom/modalities-sync",
        name: "Modalities Sync",
        contextLength: 128_000,
        supportsImages: true,
        inputModalities: ["text", "image", "file"],
      },
      {
        id: "custom/legacy-vision",
        name: "Legacy Vision",
        contextLength: 128_000,
        supportsImages: true,
      },
    ]);
  });

  test("rejects non-OK HTTP responses and malformed payloads", async () => {
    const httpErrorFetch = (async () =>
      new Response("Service Unavailable", {
        status: 503,
      })) as unknown as typeof fetch;
    await expect(
      fetchOpenRouterModels({ fetchFn: httpErrorFetch }),
    ).rejects.toThrow("HTTP 503");

    const badPayloadFetch = (async () =>
      new Response(JSON.stringify({ models: [] }), {
        status: 200,
      })) as unknown as typeof fetch;
    await expect(
      fetchOpenRouterModels({ fetchFn: badPayloadFetch }),
    ).rejects.toThrow("Unexpected OpenRouter models payload");
  });

  test("rejects empty model catalog payloads and responses with only malformed items", async () => {
    const emptyListFetch = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
      })) as unknown as typeof fetch;
    await expect(
      fetchOpenRouterModels({ fetchFn: emptyListFetch }),
    ).rejects.toThrow("empty model catalog");

    const malformedItemsFetch = (async () =>
      new Response(
        JSON.stringify({ data: [null, { id: "   " }, { name: "Missing ID" }] }),
        {
          status: 200,
        },
      )) as unknown as typeof fetch;
    await expect(
      fetchOpenRouterModels({ fetchFn: malformedItemsFetch }),
    ).rejects.toThrow("empty model catalog");
  });
});

describe("createOpenRouterModelCatalog", () => {
  const sampleModels: AdminModelInfo[] = [
    {
      id: "deepseek/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      contextLength: 128_000,
      supportsImages: false,
    },
    {
      id: "anthropic/claude-sonnet-4.6",
      name: "Claude Sonnet 4.6",
      contextLength: 1_000_000,
      supportsImages: true,
    },
  ];

  test("caches within TTL, refetches after expiry, and coalesces concurrent calls", async () => {
    let now = 1_000;
    let loadCalls = 0;
    let resolveLoad: ((models: AdminModelInfo[]) => void) | undefined;

    const catalog = createOpenRouterModelCatalog({
      ttlMs: 5_000,
      nowMs: () => now,
      loader: () => {
        loadCalls += 1;
        return new Promise<AdminModelInfo[]>((resolve) => {
          resolveLoad = resolve;
        });
      },
    });

    const p1 = catalog.getCatalog();
    const p2 = catalog.getCatalog();
    expect(loadCalls).toBe(1);

    resolveLoad!(sampleModels);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.available).toBe(true);
    expect(r1.cachedAt).toBe(1_000);
    expect(r1.models).toEqual(sampleModels);
    expect(r1.idSet.has("anthropic/claude-sonnet-4.6")).toBe(true);
    expect(r2.models).toEqual(sampleModels);

    // Within TTL -> cache hit
    now = 5_999;
    const hit = await catalog.getCatalog();
    expect(loadCalls).toBe(1);
    expect(hit.cachedAt).toBe(1_000);

    // Past TTL -> refetches
    now = 6_000;
    const updatedList: AdminModelInfo[] = [
      ...sampleModels,
      {
        id: "openai/gpt-5.4",
        name: "GPT-5.4",
        contextLength: 400_000,
        supportsImages: true,
      },
    ];
    const p3 = catalog.getCatalog();
    expect(loadCalls).toBe(2);
    resolveLoad!(updatedList);
    const r3 = await p3;
    expect(r3.cachedAt).toBe(6_000);
    expect(r3.idSet.has("openai/gpt-5.4")).toBe(true);
  });

  test("returns stale cache when upstream fails after prior success, and unavailable on cold cache failure", async () => {
    let now = 10_000;
    let shouldFail = true;
    const logs: string[] = [];
    const logger = createLogger("pretty", (record) => {
      logs.push(`${record.level}:${record.msg}`);
    });

    const coldCatalog = createOpenRouterModelCatalog({
      ttlMs: 1_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        if (shouldFail) {
          throw new Error("network down");
        }
        return sampleModels;
      },
    });

    const coldRes = await coldCatalog.getCatalog();
    expect(coldRes.available).toBe(false);
    expect(coldRes.models).toEqual([]);
    expect(coldRes.cachedAt).toBeNull();
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);

    // Succeeds next
    shouldFail = false;
    const warmRes = await coldCatalog.getCatalog();
    expect(warmRes.available).toBe(true);
    expect(warmRes.models).toEqual(sampleModels);
    expect(warmRes.cachedAt).toBe(10_000);

    // Fails after TTL expires -> serves stale cache
    now = 12_000;
    shouldFail = true;
    const staleRes = await coldCatalog.getCatalog();
    expect(staleRes.available).toBe(true);
    expect(staleRes.models).toEqual(sampleModels);
    expect(staleRes.cachedAt).toBe(10_000);
    expect(logs).toHaveLength(2);
  });

  test("treats empty loader result as unavailable on cold cache and falls back to stale cache on warm cache", async () => {
    let now = 20_000;
    let returnEmpty = true;
    const logs: string[] = [];
    const logger = createLogger("pretty", (record) => {
      logs.push(`${record.level}:${record.msg}`);
    });

    const catalog = createOpenRouterModelCatalog({
      ttlMs: 1_000,
      nowMs: () => now,
      logger,
      loader: async () => (returnEmpty ? [] : sampleModels),
    });

    const coldRes = await catalog.getCatalog();
    expect(coldRes.available).toBe(false);
    expect(coldRes.models).toEqual([]);
    expect(coldRes.idSet.size).toBe(0);
    expect(coldRes.cachedAt).toBeNull();
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);

    // Subsequent valid response populates cache
    returnEmpty = false;
    const warmRes = await catalog.getCatalog();
    expect(warmRes.available).toBe(true);
    expect(warmRes.models).toEqual(sampleModels);
    expect(warmRes.cachedAt).toBe(20_000);

    // Empty loader response after TTL expires -> preserves stale cache rather than caching empty idSet
    now = 22_000;
    returnEmpty = true;
    const staleRes = await catalog.getCatalog();
    expect(staleRes.available).toBe(true);
    expect(staleRes.models).toEqual(sampleModels);
    expect(staleRes.idSet.has("anthropic/claude-sonnet-4.6")).toBe(true);
    expect(staleRes.cachedAt).toBe(20_000);
    expect(logs).toHaveLength(2);
  });

  test("bypasses TTL cache on forceRefresh and preserves stale cache if forced refresh fails", async () => {
    let now = 30_000;
    let loadCalls = 0;
    let shouldFail = false;
    let currentModels: AdminModelInfo[] = [sampleModels[0]!];
    const logs: string[] = [];
    const logger = createLogger("pretty", (record) => {
      logs.push(`${record.level}:${record.msg}`);
    });

    const catalog = createOpenRouterModelCatalog({
      ttlMs: 60_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        loadCalls += 1;
        if (shouldFail) {
          throw new Error("forced refresh failed");
        }
        return currentModels;
      },
    });

    // Initial load populates cache
    const initial = await catalog.getCatalog();
    expect(loadCalls).toBe(1);
    expect(initial.models).toEqual([sampleModels[0]!]);
    expect(initial.cachedAt).toBe(30_000);

    // Within TTL without forceRefresh -> cache hit
    now = 35_000;
    currentModels = sampleModels;
    const cachedHit = await catalog.getCatalog();
    expect(loadCalls).toBe(1);
    expect(cachedHit.models).toEqual([sampleModels[0]!]);

    // Within TTL with forceRefresh: true -> re-invokes loader and updates cached data
    now = 40_000;
    const refreshed = await catalog.getCatalog({ forceRefresh: true });
    expect(loadCalls).toBe(2);
    expect(refreshed.available).toBe(true);
    expect(refreshed.models).toEqual(sampleModels);
    expect(refreshed.idSet.has("anthropic/claude-sonnet-4.6")).toBe(true);
    expect(refreshed.cachedAt).toBe(40_000);

    // If forced refresh fails within TTL -> falls back to previously cached catalog
    now = 45_000;
    shouldFail = true;
    const staleFallback = await catalog.getCatalog({ forceRefresh: true });
    expect(loadCalls).toBe(3);
    expect(staleFallback.available).toBe(true);
    expect(staleFallback.models).toEqual(sampleModels);
    expect(staleFallback.cachedAt).toBe(40_000);
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);
  });
});

describe("fetchOpenRouterDecisionModels", () => {
  test("uses OPENROUTER_DECISION_MODELS_URL by default and normalizes decision models", async () => {
    let requestedUrl = "";

    const mockFetch = (async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "google/gemini-decision-2",
              name: "Google: Gemini Decision 2",
              context_length: 128_000,
              architecture: { input_modalities: ["text"] },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const models = await fetchOpenRouterDecisionModels({ fetchFn: mockFetch });
    expect(requestedUrl).toBe(OPENROUTER_DECISION_MODELS_URL);
    expect(models).toEqual([
      {
        id: "google/gemini-decision-2",
        name: "Google: Gemini Decision 2",
        contextLength: 128_000,
        supportsImages: false,
        inputModalities: ["text"],
        reasoning: null,
      },
    ]);
  });

  test("allows overriding url when fetching decision models", async () => {
    let requestedUrl = "";
    const customUrl = "https://example.test/decision-models";

    const mockFetch = (async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          data: [{ id: "openai/decision-mini", name: "Decision Mini" }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const models = await fetchOpenRouterDecisionModels({
      fetchFn: mockFetch,
      url: customUrl,
    });
    expect(requestedUrl).toBe(customUrl);
    expect(models).toHaveLength(1);
  });
});

describe("createOpenRouterDecisionModelCatalog", () => {
  const decisionModels: AdminModelInfo[] = [
    {
      id: "google/gemini-decision-2",
      name: "Google: Gemini Decision 2",
      contextLength: 128_000,
      supportsImages: false,
    },
  ];

  test("caches within TTL and falls back to stale cache or unavailable on loader errors", async () => {
    let now = 5_000;
    let loadCalls = 0;
    let shouldFail = false;
    const logs: string[] = [];
    const logger = createLogger("pretty", (record) => {
      logs.push(`${record.level}:${record.msg}`);
    });

    const coldFailingCatalog = createOpenRouterDecisionModelCatalog({
      ttlMs: 1_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        throw new Error("upstream unavailable");
      },
    });
    const coldRes = await coldFailingCatalog.getCatalog();
    expect(coldRes.available).toBe(false);
    expect(coldRes.models).toEqual([]);
    expect(coldRes.cachedAt).toBeNull();
    expect(logs).toEqual(["warn:openrouter_models_fetch_failed"]);

    const catalog = createOpenRouterDecisionModelCatalog({
      ttlMs: 2_000,
      nowMs: () => now,
      logger,
      loader: async () => {
        loadCalls += 1;
        if (shouldFail) {
          throw new Error("temporary outage");
        }
        return decisionModels;
      },
    });

    const first = await catalog.getCatalog();
    expect(first.available).toBe(true);
    expect(first.models).toEqual(decisionModels);
    expect(first.idSet.has("google/gemini-decision-2")).toBe(true);
    expect(first.cachedAt).toBe(5_000);
    expect(loadCalls).toBe(1);

    // Cache hit within TTL
    now = 6_500;
    const hit = await catalog.getCatalog();
    expect(hit.cachedAt).toBe(5_000);
    expect(loadCalls).toBe(1);

    // forceRefresh within TTL invokes loader
    now = 6_800;
    const forced = await catalog.getCatalog({ forceRefresh: true });
    expect(forced.cachedAt).toBe(6_800);
    expect(loadCalls).toBe(2);

    // Failure after TTL serves stale cache
    now = 9_500;
    shouldFail = true;
    const stale = await catalog.getCatalog();
    expect(stale.available).toBe(true);
    expect(stale.models).toEqual(decisionModels);
    expect(stale.cachedAt).toBe(6_800);
    expect(loadCalls).toBe(3);
    expect(logs).toHaveLength(2);
  });
});

describe("fetchOpenRouterTranscriptionModels and createOpenRouterTranscriptionModelCatalog", () => {
  test("queries OpenRouter transcription models URL and caches results", async () => {
    let requestedUrl = "";
    const mockFetch = (async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-4o-mini-transcribe",
              name: "OpenAI: GPT-4o Mini Transcribe",
              context_length: 16_000,
              architecture: { input_modalities: ["audio"] },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const models = await fetchOpenRouterTranscriptionModels({
      fetchFn: mockFetch,
    });
    expect(requestedUrl).toBe(OPENROUTER_TRANSCRIPTION_MODELS_URL);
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
