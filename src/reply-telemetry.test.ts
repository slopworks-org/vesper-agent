import { describe, expect, test } from "bun:test";
import { formatLog } from "./log.ts";
import {
  createReplyMetricsTracker,
  createReplyTelemetryCollector,
  extractOpenRouterUsageTelemetry,
  formatReplyLogFields,
  type ReplyTelemetrySnapshot,
  sanitizeReplyErrorMessage,
} from "./reply-telemetry.ts";

function makeSnapshot(
  overrides: Partial<ReplyTelemetrySnapshot>,
): ReplyTelemetrySnapshot {
  return {
    threadKey: "-1001",
    outcome: "ok",
    voiceMs: 0,
    voiceCandidates: 0,
    voiceTranscribed: 0,
    voiceCacheHits: 0,
    voiceFailed: 0,
    compactionMs: 0,
    compactionRan: false,
    compactionOutcome: "skipped",
    backgroundCompactionScheduled: false,
    mediaResolveMs: 0,
    mediaActiveImages: 0,
    mediaCacheHits: 0,
    mediaCacheMisses: 0,
    mediaNegativeCacheHits: 0,
    mediaFailedCount: 0,
    mediaOmittedImages: 0,
    mediaPayloadBytes: 0,
    toolResolveMs: 0,
    toolCount: 0,
    mcpToolCount: 0,
    mcpLazyDiscoveryTriggered: false,
    mcpLazyDiscoveryMs: 0,
    llmTotalMs: 0,
    toolSteps: 0,
    telegramSendMs: 0,
    totalMs: 0,
    ...overrides,
  };
}

describe("reply-telemetry", () => {
  test("accumulates stage timings, counts, and rounds durations cleanly", () => {
    let clock = 100.2;
    const collector = createReplyTelemetryCollector({
      threadKey: "-1001:0",
      now: () => clock,
    });

    collector.recordVoice({
      durationMs: 12.4,
      candidateCount: 2,
      transcribedCount: 1,
      cacheHitCount: 1,
      failedCount: 0,
    });
    collector.recordVoice({
      durationMs: 7.8,
      candidateCount: 1,
      transcribedCount: 0,
      cacheHitCount: 0,
      failedCount: 1,
    });

    collector.recordCompaction({
      durationMs: 45.6,
      ran: true,
      outcome: "compacted",
    });
    // Later within-budget round must not downgrade compacted outcome.
    collector.recordCompaction({
      durationMs: 1.2,
      ran: false,
      outcome: "within-budget",
    });
    collector.recordBackgroundCompactionScheduled(true);

    collector.recordMedia(18.7, {
      activeImageCount: 1,
      cacheHits: 1,
      cacheMisses: 1,
      negativeCacheHits: 0,
      failedCount: 0,
      omittedCount: 1,
      serializedImageBytes: 256,
    });
    // Full prompt re-resolution replaces active image count/bytes while summing cache lookups.
    collector.recordMedia(10.4, {
      activeImageCount: 2,
      cacheHits: 2,
      cacheMisses: 0,
      negativeCacheHits: 1,
      failedCount: 1,
      omittedCount: 0,
      serializedImageBytes: 512,
    });
    // Incremental steering adds active image count/bytes and omittedCount on top of the latest full round.
    collector.recordMedia(
      5.1,
      {
        activeImageCount: 1,
        cacheHits: 0,
        cacheMisses: 1,
        negativeCacheHits: 0,
        failedCount: 0,
        omittedCount: 2,
        serializedImageBytes: 128,
      },
      { isIncremental: true },
    );

    collector.recordAgentTelemetry({
      toolResolveMs: 9.6,
      toolCount: 4,
      mcpToolCount: 2,
      mcpLazyDiscoveryTriggered: true,
      mcpLazyDiscoveryCount: 1,
      mcpLazyDiscoveryMs: 7.4,
      llmTtftMs: 120.4,
      llmTotalMs: 450.8,
      toolSteps: 2,
      usage: {
        model: "anthropic/claude-sonnet-4.5",
        inputTokens: 1_000,
        cachedTokens: 600,
        reasoningTokens: 120,
        outputTokens: 250,
        cost: 0.0123,
        serviceTier: "priority",
        provider: "Anthropic",
      },
    });

    collector.addTelegramSendMs(31.2);
    collector.addTelegramSendMs(14.9);

    clock = 785.9;
    const snapshot = collector.finalize({ outcome: "ok" });

    expect(snapshot).toEqual({
      threadKey: "-1001:0",
      outcome: "ok",
      voiceMs: 20,
      voiceCandidates: 3,
      voiceTranscribed: 1,
      voiceCacheHits: 1,
      voiceFailed: 1,
      compactionMs: 47,
      compactionRan: true,
      compactionOutcome: "compacted",
      backgroundCompactionScheduled: true,
      mediaResolveMs: 34,
      mediaActiveImages: 3,
      mediaCacheHits: 3,
      mediaCacheMisses: 2,
      mediaNegativeCacheHits: 1,
      mediaFailedCount: 1,
      mediaOmittedImages: 2,
      mediaPayloadBytes: 640,
      toolResolveMs: 10,
      toolCount: 4,
      mcpToolCount: 2,
      mcpLazyDiscoveryTriggered: true,
      mcpLazyDiscoveryMs: 7,
      llmTtftMs: 120,
      llmTotalMs: 451,
      toolSteps: 2,
      telegramSendMs: 46,
      totalMs: 686,
      model: "anthropic/claude-sonnet-4.5",
      inputTokens: 1_000,
      cachedTokens: 600,
      reasoningTokens: 120,
      outputTokens: 250,
      cost: 0.0123,
      serviceTier: "priority",
      provider: "Anthropic",
    });
  });

  test("extracts OpenRouter metadata from getUsage/getResponse and falls back safely", async () => {
    const fromMethods = await extractOpenRouterUsageTelemetry({
      getUsage: async () => ({
        inputTokens: 800,
        cachedTokens: 500,
        reasoningTokens: 90,
        outputTokens: 200,
        cost: 0.0042,
      }),
      getResponse: async () => ({
        model: "deepseek/deepseek-v4.1-flash",
        serviceTier: "priority",
        openrouterMetadata: {
          endpoints: {
            available: [
              { model: "x", provider: "Fireworks", selected: false },
              { model: "x", provider: "DeepInfra", selected: true },
            ],
          },
          attempts: [{ model: "x", provider: "FallbackProvider", status: 200 }],
        },
      }),
      fallbackModel: "fallback/model",
    });

    expect(fromMethods).toEqual({
      model: "deepseek/deepseek-v4.1-flash",
      inputTokens: 800,
      cachedTokens: 500,
      reasoningTokens: 90,
      outputTokens: 200,
      cost: 0.0042,
      serviceTier: "priority",
      provider: "DeepInfra",
    });

    // Multi-round aggregation from response.completed events + attempts fallback + throwing getters.
    const fromStream = await extractOpenRouterUsageTelemetry({
      getUsage: async () => {
        throw new Error("usage unavailable");
      },
      getResponse: async () => {
        throw new Error("response unavailable");
      },
      completedEvents: [
        {
          type: "response.completed",
          response: {
            model: "openai/gpt-5",
            usage: {
              inputTokens: 100,
              inputTokensDetails: { cachedTokens: 40 },
              outputTokens: 50,
              outputTokensDetails: { reasoningTokens: 10 },
              cost: 0.001,
            },
          },
        },
        {
          type: "response.completed",
          response: {
            model: "openai/gpt-5",
            serviceTier: "default",
            openrouterMetadata: {
              endpoints: { available: [] },
              attempts: [{ model: "openai/gpt-5", provider: "OpenAI" }],
            },
            usage: {
              inputTokens: 250,
              inputTokensDetails: { cachedTokens: 200 },
              outputTokens: 80,
              outputTokensDetails: { reasoningTokens: 25 },
              cost: 0.0025,
            },
          },
        },
      ],
      fallbackModel: "fallback/model",
    });

    expect(fromStream).toEqual({
      model: "openai/gpt-5",
      inputTokens: 350,
      cachedTokens: 240,
      reasoningTokens: 35,
      outputTokens: 130,
      cost: 0.0035,
      serviceTier: "default",
      provider: "OpenAI",
    });

    const fallbackOnly = await extractOpenRouterUsageTelemetry({
      fallbackModel: "google/gemini-2.5-flash",
    });
    expect(fallbackOnly).toEqual({ model: "google/gemini-2.5-flash" });

    // Ignore zero-call usage summaries returned on pre-response failures.
    const zeroCalls = await extractOpenRouterUsageTelemetry({
      getUsage: async () => ({
        modelCalls: 0,
        inputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }),
      fallbackModel: "deepseek/deepseek-v4.1-flash",
    });
    expect(zeroCalls).toEqual({ model: "deepseek/deepseek-v4.1-flash" });
  });

  test("redacts secrets in reply_failed errors and formats json/pretty logs cleanly", () => {
    const rawError = new Error(
      "Fetch failed for https://api.telegram.org/bot123456:ABCDEF_secret_token_99/sendMessage with Authorization: Bearer topsecret.jwt.token key=sk-or-v1-abc123def456 custom=my-private-token",
    );
    const sanitized = sanitizeReplyErrorMessage(rawError, ["my-private-token"]);
    expect(sanitized).not.toContain("ABCDEF_secret_token_99");
    expect(sanitized).not.toContain("topsecret.jwt.token");
    expect(sanitized).not.toContain("sk-or-v1-abc123def456");
    expect(sanitized).not.toContain("my-private-token");
    expect(sanitized).toContain("bot[REDACTED]");
    expect(sanitized).toContain("Bearer [REDACTED]");
    expect(sanitized).toContain("[REDACTED]");

    const collector = createReplyTelemetryCollector({
      threadKey: "-1001",
      now: () => 50,
    });
    const failedSnapshot = collector.finalize({
      outcome: "failed",
      failedStage: "llm",
    });
    const fields = formatReplyLogFields(failedSnapshot, {
      error: rawError,
      secrets: ["my-private-token"],
    });

    // All values must be flat primitives and free of undefined.
    for (const value of Object.values(fields)) {
      expect(["string", "number", "boolean"]).toContain(typeof value);
    }
    expect(fields.failedStage).toBe("llm");
    expect(fields.errorName).toBe("Error");
    expect(String(fields.error)).not.toContain("my-private-token");
    expect("llmTtftMs" in fields).toBe(false);

    const fixedDate = new Date("2026-12-22T12:00:00.000Z");
    const jsonLine = formatLog(
      { level: "error", msg: "reply_failed", fields, now: fixedDate },
      "json",
    );
    const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
    expect(parsed.msg).toBe("reply_failed");
    expect(parsed.failedStage).toBe("llm");
    expect(parsed.outcome).toBe("failed");

    const prettyLine = formatLog(
      { level: "error", msg: "reply_failed", fields, now: fixedDate },
      "pretty",
    );
    expect(prettyLine).toContain("ERROR reply_failed");
    expect(prettyLine).toContain("threadKey=-1001");
    expect(prettyLine).toContain("failedStage=llm");
    expect(prettyLine).not.toContain("ABCDEF_secret_token_99");
  });

  test("tracks bounded rolling summary metrics including percentiles and cache hit rates", () => {
    const tracker = createReplyMetricsTracker({ windowSize: 2 });

    // Dropped once windowSize (2) is exceeded.
    tracker.record(makeSnapshot({ totalMs: 9999, outcome: "failed" }));
    tracker.record(
      makeSnapshot({
        outcome: "ok",
        totalMs: 100,
        llmTtftMs: 40,
        llmTotalMs: 80,
        mediaCacheHits: 1,
        mediaCacheMisses: 1,
        voiceCandidates: 2,
        voiceCacheHits: 1,
        inputTokens: 100,
        cachedTokens: 50,
        outputTokens: 20,
        reasoningTokens: 5,
        cost: 0.01,
      }),
    );
    tracker.record(
      makeSnapshot({
        outcome: "empty",
        totalMs: 300,
        llmTtftMs: 120,
        llmTotalMs: 240,
        mediaCacheHits: 2,
        mediaCacheMisses: 0,
        inputTokens: 300,
        cachedTokens: 250,
        outputTokens: 40,
        cost: 0.02,
      }),
    );

    const summary = tracker.getSummary();
    expect(summary.windowSize).toBe(2);
    expect(summary.sampleCount).toBe(2);
    expect(summary.completedCount).toBe(1);
    expect(summary.emptyCount).toBe(1);
    expect(summary.failedCount).toBe(0);
    expect(summary.stages.total).toEqual({
      count: 2,
      avgMs: 200,
      p50Ms: 100,
      p95Ms: 300,
      maxMs: 300,
    });
    expect(summary.stages.llmTtft.avgMs).toBe(80);
    expect(summary.mediaCacheHitRate).toBeCloseTo(0.75, 5);
    expect(summary.voiceCacheHitRate).toBeCloseTo(0.5, 5);
    expect(summary.promptCacheHitRate).toBeCloseTo(0.75, 5);
    expect(summary.totalInputTokens).toBe(400);
    expect(summary.totalCachedTokens).toBe(300);
    expect(summary.totalReasoningTokens).toBe(5);
    expect(summary.totalOutputTokens).toBe(60);
    expect(summary.totalCost).toBeCloseTo(0.03, 5);
  });
});
