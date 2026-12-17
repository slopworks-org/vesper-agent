import { describe, expect, test } from "bun:test";
import {
  buildValidProviderSlugs,
  createOpenRouterEndpointsCatalog,
  fetchOpenRouterModelEndpoints,
  parseOpenRouterModelSlug,
} from "./openrouter-endpoints.ts";
import type { AdminModelEndpointInfo } from "./types.ts";

describe("parseOpenRouterModelSlug", () => {
  test("splits valid author/slug IDs and rejects invalid ones", () => {
    expect(parseOpenRouterModelSlug("deepseek/deepseek-v4.1-flash")).toEqual({
      author: "deepseek",
      slug: "deepseek-v4.1-flash",
    });
    expect(parseOpenRouterModelSlug("  deepseek/deepseek-r1:free  ")).toEqual({
      author: "deepseek",
      slug: "deepseek-r1:free",
    });

    for (const invalid of [
      "",
      "   ",
      "no-slash",
      "/missing-author",
      "missing-slug/",
      "a/b/c",
      "deep seek/model",
    ]) {
      expect(parseOpenRouterModelSlug(invalid)).toBeNull();
    }
  });
});

describe("buildValidProviderSlugs", () => {
  test("includes both exact endpoint tags and base provider slugs", () => {
    const slugs = buildValidProviderSlugs([
      {
        tag: "modelrun/fp8",
        providerName: "ModelRun",
        quantization: "fp8",
        serviceTier: null,
        contextLength: 128_000,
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
        quantization: null,
        serviceTier: null,
        contextLength: 128_000,
        promptPricePerMillion: 0.15,
        completionPricePerMillion: 0.45,
        latencyMsP50: 4_000,
        throughputTpsP50: 44,
        uptimePercent: 98.2,
        status: 0,
      },
    ]);

    expect(slugs.has("modelrun/fp8")).toBe(true);
    expect(slugs.has("modelrun")).toBe(true);
    expect(slugs.has("particle-ai")).toBe(true);
    expect(slugs.has("deepinfra")).toBe(false);
  });
});

describe("fetchOpenRouterModelEndpoints", () => {
  test("parses endpoints, passes Authorization header when apiKey provided, normalizes fields, and sorts by health + latency", async () => {
    let seenUrl = "";
    const seenAuthHeaders: Array<string | null> = [];
    const mockFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      seenUrl = String(input);
      seenAuthHeaders.push(new Headers(init?.headers).get("authorization"));
      return new Response(
        JSON.stringify({
          data: {
            id: "deepseek/deepseek-v4.1-flash",
            endpoints: [
              {
                tag: "particle-ai",
                provider_name: "Particle AI",
                quantization: "unknown",
                service_tier: null,
                context_length: 1_048_576,
                pricing: { prompt: "0.00000015", completion: "0.00000045" },
                latency_last_30m: {
                  p50: 4_000,
                  p75: 5_000,
                  p90: 6_000,
                  p99: 8_000,
                },
                throughput_last_30m: { p50: 44 },
                uptime_last_30m: 98.2,
                status: 0,
              },
              {
                tag: "degraded/fast",
                provider_name: "Degraded",
                quantization: "fp8",
                service_tier: null,
                context_length: 1_048_576,
                pricing: { prompt: "0.0000001", completion: "0.0000002" },
                latency_last_30m: { p50: 200 },
                throughput_last_30m: { p50: 200 },
                uptime_last_30m: 60,
                status: -2,
              },
              {
                tag: "modelrun/fp8",
                provider_name: "ModelRun",
                quantization: "fp8",
                service_tier: "priority",
                context_length: 1_048_576,
                pricing: { prompt: "0.00000014", completion: "0.00000042" },
                latency_last_30m: { p50: 450 },
                throughput_last_30m: { p50: 148 },
                uptime_last_30m: 100,
                status: 0,
              },
              {
                // Duplicate tag should be ignored
                tag: "modelrun/fp8",
                provider_name: "Duplicate",
                status: 0,
              },
              {
                tag: "no-latency",
                provider_name: "NoLatency",
                quantization: null,
                service_tier: null,
                context_length: 128_000,
                pricing: { prompt: "-1", completion: "-1" },
                latency_last_30m: null,
                throughput_last_30m: null,
                uptime_last_30m: null,
                status: 0,
              },
            ],
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const endpoints = await fetchOpenRouterModelEndpoints(
      "deepseek/deepseek-v4.1-flash",
      {
        apiKey: "sk-or-secret",
        fetchFn: mockFetch,
      },
    );

    expect(seenUrl).toBe(
      "https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash/endpoints",
    );
    expect(seenAuthHeaders).toEqual(["Bearer sk-or-secret"]);
    expect(endpoints.map((e) => e.tag)).toEqual([
      "modelrun/fp8",
      "particle-ai",
      "no-latency",
      "degraded/fast",
    ]);
    expect(endpoints[0]).toEqual({
      tag: "modelrun/fp8",
      providerName: "ModelRun",
      quantization: "fp8",
      serviceTier: "priority",
      contextLength: 1_048_576,
      promptPricePerMillion: 0.14,
      completionPricePerMillion: 0.42,
      latencyMsP50: 450,
      throughputTpsP50: 148,
      uptimePercent: 100,
      status: 0,
    });
    expect(endpoints[1]?.quantization).toBeNull();
    expect(endpoints[2]?.promptPricePerMillion).toBeNull();
  });

  test("rejects invalid model IDs, HTTP failures, and malformed payloads", async () => {
    await expect(fetchOpenRouterModelEndpoints("invalid-slug")).rejects.toThrow(
      "Invalid OpenRouter model ID",
    );

    await expect(
      fetchOpenRouterModelEndpoints("a/b", {
        fetchFn: (async () =>
          new Response("nope", { status: 503 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("HTTP 503");

    await expect(
      fetchOpenRouterModelEndpoints("a/b", {
        fetchFn: (async () =>
          new Response(JSON.stringify({ data: {} }), {
            status: 200,
          })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("Unexpected OpenRouter endpoints payload");
  });
});

describe("createOpenRouterEndpointsCatalog", () => {
  const sampleEndpoint: AdminModelEndpointInfo = {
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
  };

  test("caches per model with TTL, coalesces concurrent requests, supports force refresh, and falls back to stale cache", async () => {
    let now = 1_000;
    let calls = 0;
    let shouldFail = false;

    const catalog = createOpenRouterEndpointsCatalog({
      ttlMs: 10_000,
      nowMs: () => now,
      loader: async (modelId) => {
        calls += 1;
        await Bun.sleep(10);
        if (shouldFail) {
          throw new Error(`Upstream failure for ${modelId}`);
        }
        return [sampleEndpoint];
      },
    });

    // Coalesce concurrent requests for the same model
    const [r1, r2] = await Promise.all([
      catalog.getEndpoints("deepseek/deepseek-v4.1-flash"),
      catalog.getEndpoints("deepseek/deepseek-v4.1-flash"),
    ]);
    expect(calls).toBe(1);
    expect(r1.available).toBe(true);
    expect(r2.available).toBe(true);
    expect(r1.validSlugs.has("modelrun/fp8")).toBe(true);
    expect(r1.validSlugs.has("modelrun")).toBe(true);

    // Within TTL uses cache
    now += 5_000;
    await catalog.getEndpoints("deepseek/deepseek-v4.1-flash");
    expect(calls).toBe(1);

    // Force refresh bypasses TTL
    await catalog.getEndpoints("deepseek/deepseek-v4.1-flash", { force: true });
    expect(calls).toBe(2);

    // After TTL with error, falls back to stale cache
    now += 20_000;
    shouldFail = true;
    const stale = await catalog.getEndpoints("deepseek/deepseek-v4.1-flash");
    expect(calls).toBe(3);
    expect(stale.available).toBe(true);
    expect(stale.endpoints).toHaveLength(1);

    // Uncached model on error returns available: false
    const uncached = await catalog.getEndpoints("anthropic/claude-sonnet-4.6");
    expect(uncached.available).toBe(false);
    expect(uncached.endpoints).toEqual([]);
  });
});
