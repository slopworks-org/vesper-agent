import type { LogFields } from "./log.ts";

export type CompactionOutcome =
  | "skipped"
  | "within-budget"
  | "compacted"
  | "empty-summary"
  | "conflict"
  | "failed";

export type ReplyOutcome = "ok" | "empty" | "failed";

export type ReplyFailedStage =
  | "voice"
  | "compaction"
  | "media"
  | "tool_resolve"
  | "llm"
  | "telegram_send"
  | "unknown";

export interface VoiceResolutionStats {
  durationMs: number;
  candidateCount: number;
  transcribedCount: number;
  cacheHitCount: number;
  failedCount: number;
}

export interface MediaResolutionStats {
  /** Number of image parts actually included in the returned AgentMessage[]. */
  activeImageCount: number;
  /** Unique image lookups resolved from the in-memory LRU cache (or coalesced in-flight). */
  cacheHits: number;
  /** Unique image lookups that triggered a fresh download attempt (including fresh failures). */
  cacheMisses: number;
  /** Unique failed lookups served from the negative cache (subset of `failedCount`). */
  negativeCacheHits: number;
  /** Unique image lookups that failed to load (includes `negativeCacheHits`). */
  failedCount: number;
  /** Image slots omitted due to count/byte caps or disabled images. */
  omittedCount: number;
  /** Exact UTF-8 byte length of serialized `imageUrl` payloads included in the returned messages. */
  serializedImageBytes: number;
}

export interface OpenRouterUsageTelemetry {
  model?: string | undefined;
  inputTokens?: number | undefined;
  cachedTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  outputTokens?: number | undefined;
  cost?: number | undefined;
  serviceTier?: string | undefined;
  provider?: string | undefined;
}

export interface AgentReplyTelemetry {
  toolResolveMs: number;
  toolCount: number;
  mcpToolCount: number;
  mcpLazyDiscoveryTriggered: boolean;
  mcpLazyDiscoveryCount: number;
  mcpLazyDiscoveryMs: number;
  llmTtftMs?: number | undefined;
  llmTotalMs: number;
  toolSteps: number;
  failedStage?: "tool_resolve" | "llm" | undefined;
  usage: OpenRouterUsageTelemetry;
}

export interface ReplyTelemetrySnapshot {
  threadKey: string;
  outcome: ReplyOutcome;
  failedStage?: ReplyFailedStage | undefined;
  voiceMs: number;
  voiceCandidates: number;
  voiceTranscribed: number;
  voiceCacheHits: number;
  voiceFailed: number;
  compactionMs: number;
  compactionRan: boolean;
  compactionOutcome: CompactionOutcome;
  backgroundCompactionScheduled: boolean;
  mediaResolveMs: number;
  mediaActiveImages: number;
  mediaCacheHits: number;
  mediaCacheMisses: number;
  mediaNegativeCacheHits: number;
  mediaFailedCount: number;
  mediaOmittedImages: number;
  mediaPayloadBytes: number;
  toolResolveMs: number;
  toolCount: number;
  mcpToolCount: number;
  mcpLazyDiscoveryTriggered: boolean;
  mcpLazyDiscoveryMs: number;
  llmTtftMs?: number | undefined;
  llmTotalMs: number;
  toolSteps: number;
  telegramSendMs: number;
  totalMs: number;
  model?: string | undefined;
  inputTokens?: number | undefined;
  cachedTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  outputTokens?: number | undefined;
  cost?: number | undefined;
  serviceTier?: string | undefined;
  provider?: string | undefined;
}

export interface ReplyMetricsSink {
  record(snapshot: ReplyTelemetrySnapshot): void;
}

interface LatencySummary {
  count: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

interface ReplyMetricsSummary {
  windowSize: number;
  sampleCount: number;
  completedCount: number;
  emptyCount: number;
  failedCount: number;
  stages: {
    voice: LatencySummary;
    compaction: LatencySummary;
    mediaResolve: LatencySummary;
    toolResolve: LatencySummary;
    llmTtft: LatencySummary;
    llmTotal: LatencySummary;
    telegramSend: LatencySummary;
    total: LatencySummary;
  };
  mediaCacheHitRate: number | null;
  voiceCacheHitRate: number | null;
  promptCacheHitRate: number | null;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalReasoningTokens: number;
  totalOutputTokens: number;
  totalCost: number;
}

export interface ReplyTelemetryCollector {
  now(): number;
  recordVoice(stats: VoiceResolutionStats): void;
  recordCompaction(params: {
    durationMs: number;
    ran: boolean;
    outcome: CompactionOutcome;
  }): void;
  recordBackgroundCompactionScheduled(scheduled: boolean): void;
  recordMedia(
    durationMs: number,
    stats: MediaResolutionStats,
    options?: { isIncremental?: boolean | undefined },
  ): void;
  recordAgentTelemetry(telemetry: AgentReplyTelemetry): void;
  addTelegramSendMs(durationMs: number): void;
  finalize(params: {
    outcome: ReplyOutcome;
    failedStage?: ReplyFailedStage | undefined;
  }): ReplyTelemetrySnapshot;
}

export interface ReplyMetricsTracker extends ReplyMetricsSink {
  getSummary(): ReplyMetricsSummary;
}

const MAX_ERROR_MESSAGE_LENGTH = 512;
const DEFAULT_METRICS_WINDOW_SIZE = 200;

const TELEGRAM_BOT_TOKEN_PATTERN = /bot\d+:[A-Za-z0-9_-]{10,}/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const OPENROUTER_KEY_PATTERN = /\bsk-or-[A-Za-z0-9_-]+/gi;
const GENERIC_SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}/g;

const COMPACTION_OUTCOME_PRIORITY: Readonly<Record<CompactionOutcome, number>> =
  {
    skipped: 0,
    "within-budget": 1,
    conflict: 2,
    "empty-summary": 3,
    compacted: 4,
    failed: 5,
  };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toFiniteNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.round(value);
}

/**
 * Redacts explicit secret values and common credential patterns from error
 * messages before writing them to structured logs.
 */
export function sanitizeReplyErrorMessage(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error);

  let sanitized = raw;
  for (const secret of secrets) {
    if (!secret) {
      continue;
    }
    sanitized = sanitized.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      sanitized = sanitized.split(encoded).join("[REDACTED]");
    }
  }

  sanitized = sanitized
    .replace(TELEGRAM_BOT_TOKEN_PATTERN, "bot[REDACTED]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]")
    .replace(OPENROUTER_KEY_PATTERN, "[REDACTED]")
    .replace(GENERIC_SK_KEY_PATTERN, "[REDACTED]");

  if (sanitized.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`;
  }
  return sanitized;
}

function extractProviderFromResponse(response: unknown): string | undefined {
  if (!isRecord(response)) {
    return undefined;
  }
  const metadata = isRecord(response.openrouterMetadata)
    ? response.openrouterMetadata
    : isRecord(response.openrouter_metadata)
      ? response.openrouter_metadata
      : undefined;
  if (!metadata) {
    return undefined;
  }

  const endpoints = isRecord(metadata.endpoints)
    ? metadata.endpoints
    : undefined;
  if (endpoints && Array.isArray(endpoints.available)) {
    for (const endpoint of endpoints.available) {
      if (isRecord(endpoint) && endpoint.selected === true) {
        const provider = toNonEmptyString(endpoint.provider);
        if (provider !== undefined) {
          return provider;
        }
      }
    }
  }

  if (Array.isArray(metadata.attempts)) {
    for (let i = metadata.attempts.length - 1; i >= 0; i -= 1) {
      const attempt = metadata.attempts[i];
      if (isRecord(attempt)) {
        const provider = toNonEmptyString(attempt.provider);
        if (provider !== undefined) {
          return provider;
        }
      }
    }
  }

  return undefined;
}

function extractUsageFieldsFromObject(
  usage: unknown,
): Omit<OpenRouterUsageTelemetry, "model" | "serviceTier" | "provider"> | null {
  if (!isRecord(usage)) {
    return null;
  }
  if (usage.modelCalls === 0) {
    return null;
  }
  const inputDetails = isRecord(usage.inputTokensDetails)
    ? usage.inputTokensDetails
    : isRecord(usage.input_tokens_details)
      ? usage.input_tokens_details
      : undefined;
  const outputDetails = isRecord(usage.outputTokensDetails)
    ? usage.outputTokensDetails
    : isRecord(usage.output_tokens_details)
      ? usage.output_tokens_details
      : undefined;

  const inputTokens =
    toFiniteNonNegativeNumber(usage.inputTokens) ??
    toFiniteNonNegativeNumber(usage.input_tokens);
  const cachedTokens =
    toFiniteNonNegativeNumber(inputDetails?.cachedTokens) ??
    toFiniteNonNegativeNumber(inputDetails?.cached_tokens) ??
    toFiniteNonNegativeNumber(usage.cachedTokens);
  const outputTokens =
    toFiniteNonNegativeNumber(usage.outputTokens) ??
    toFiniteNonNegativeNumber(usage.output_tokens);
  const reasoningTokens =
    toFiniteNonNegativeNumber(outputDetails?.reasoningTokens) ??
    toFiniteNonNegativeNumber(outputDetails?.reasoning_tokens) ??
    toFiniteNonNegativeNumber(usage.reasoningTokens);
  const cost = toFiniteNonNegativeNumber(usage.cost);

  if (
    inputTokens === undefined &&
    cachedTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined &&
    cost === undefined
  ) {
    return null;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

function aggregateCompletedEventUsage(
  completedEvents: readonly unknown[],
): Omit<OpenRouterUsageTelemetry, "model" | "serviceTier" | "provider"> | null {
  let hasAny = false;
  let hasInput = false;
  let hasCached = false;
  let hasReasoning = false;
  let hasOutput = false;
  let hasCost = false;
  let inputTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  let outputTokens = 0;
  let cost = 0;

  for (const event of completedEvents) {
    if (!isRecord(event)) {
      continue;
    }
    const response = isRecord(event.response) ? event.response : undefined;
    const parsed = extractUsageFieldsFromObject(response?.usage);
    if (!parsed) {
      continue;
    }
    hasAny = true;
    if (parsed.inputTokens !== undefined) {
      hasInput = true;
      inputTokens += parsed.inputTokens;
    }
    if (parsed.cachedTokens !== undefined) {
      hasCached = true;
      cachedTokens += parsed.cachedTokens;
    }
    if (parsed.reasoningTokens !== undefined) {
      hasReasoning = true;
      reasoningTokens += parsed.reasoningTokens;
    }
    if (parsed.outputTokens !== undefined) {
      hasOutput = true;
      outputTokens += parsed.outputTokens;
    }
    if (parsed.cost !== undefined) {
      hasCost = true;
      cost += parsed.cost;
    }
  }

  if (!hasAny) {
    return null;
  }

  return {
    ...(hasInput ? { inputTokens } : {}),
    ...(hasCached ? { cachedTokens } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
    ...(hasCost ? { cost } : {}),
  };
}

function getLastCompletedResponse(
  completedEvents: readonly unknown[],
): Record<string, unknown> | undefined {
  for (let i = completedEvents.length - 1; i >= 0; i -= 1) {
    const event = completedEvents[i];
    if (isRecord(event) && isRecord(event.response)) {
      return event.response;
    }
  }
  return undefined;
}

/**
 * Safely extracts non-sensitive OpenRouter usage, cache, cost, service tier,
 * and selected endpoint provider metadata from a model result and/or captured
 * `response.completed` stream events. Never throws.
 */
export async function extractOpenRouterUsageTelemetry(input: {
  getUsage?: (() => Promise<unknown>) | undefined;
  getResponse?: (() => Promise<unknown>) | undefined;
  completedEvents?: readonly unknown[] | undefined;
  fallbackModel?: string | undefined;
}): Promise<OpenRouterUsageTelemetry> {
  const completedEvents = input.completedEvents ?? [];

  let usageObj: unknown;
  if (typeof input.getUsage === "function") {
    try {
      usageObj = await input.getUsage();
    } catch {
      usageObj = undefined;
    }
  }

  let responseObj: unknown;
  if (typeof input.getResponse === "function") {
    try {
      responseObj = await input.getResponse();
    } catch {
      responseObj = undefined;
    }
  }

  const lastCompletedResponse = getLastCompletedResponse(completedEvents);
  const responseRecord = isRecord(responseObj) ? responseObj : undefined;

  const aggregatedUsage =
    extractUsageFieldsFromObject(usageObj) ??
    aggregateCompletedEventUsage(completedEvents) ??
    extractUsageFieldsFromObject(responseRecord?.usage);

  const model =
    toNonEmptyString(responseRecord?.model) ??
    toNonEmptyString(lastCompletedResponse?.model) ??
    toNonEmptyString(input.fallbackModel);

  const serviceTier =
    toNonEmptyString(responseRecord?.serviceTier) ??
    toNonEmptyString(responseRecord?.service_tier) ??
    toNonEmptyString(lastCompletedResponse?.serviceTier) ??
    toNonEmptyString(lastCompletedResponse?.service_tier);

  const provider =
    extractProviderFromResponse(responseRecord) ??
    extractProviderFromResponse(lastCompletedResponse);

  return {
    ...(model !== undefined ? { model } : {}),
    ...aggregatedUsage,
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(provider !== undefined ? { provider } : {}),
  };
}

/**
 * Creates a per-turn monotonic telemetry collector that accumulates stage
 * timings and non-sensitive stats across drain rounds and steering calls.
 */
export function createReplyTelemetryCollector(options: {
  threadKey: string;
  now?: (() => number) | undefined;
}): ReplyTelemetryCollector {
  const nowFn = options.now ?? (() => performance.now());
  const startedAt = nowFn();

  let voiceMs = 0;
  let voiceCandidates = 0;
  let voiceTranscribed = 0;
  let voiceCacheHits = 0;
  let voiceFailed = 0;

  let compactionMs = 0;
  let compactionRan = false;
  let compactionOutcome: CompactionOutcome = "skipped";
  let backgroundCompactionScheduled = false;

  let mediaResolveMs = 0;
  let mediaActiveImages = 0;
  let mediaCacheHits = 0;
  let mediaCacheMisses = 0;
  let mediaNegativeCacheHits = 0;
  let mediaFailedCount = 0;
  let mediaOmittedImages = 0;
  let mediaPayloadBytes = 0;

  let toolResolveMs = 0;
  let toolCount = 0;
  let mcpToolCount = 0;
  let mcpLazyDiscoveryTriggered = false;
  let mcpLazyDiscoveryMs = 0;

  let llmTtftMs: number | undefined;
  let llmTotalMs = 0;
  let toolSteps = 0;

  let telegramSendMs = 0;

  let usage: OpenRouterUsageTelemetry = {};

  return {
    now: () => nowFn(),

    recordVoice(stats: VoiceResolutionStats): void {
      voiceMs += Math.max(0, stats.durationMs);
      voiceCandidates += Math.max(0, stats.candidateCount);
      voiceTranscribed += Math.max(0, stats.transcribedCount);
      voiceCacheHits += Math.max(0, stats.cacheHitCount);
      voiceFailed += Math.max(0, stats.failedCount);
    },

    recordCompaction(params: {
      durationMs: number;
      ran: boolean;
      outcome: CompactionOutcome;
    }): void {
      compactionMs += Math.max(0, params.durationMs);
      compactionRan = compactionRan || params.ran;
      if (
        COMPACTION_OUTCOME_PRIORITY[params.outcome] >=
        COMPACTION_OUTCOME_PRIORITY[compactionOutcome]
      ) {
        compactionOutcome = params.outcome;
      }
    },

    recordBackgroundCompactionScheduled(scheduled: boolean): void {
      backgroundCompactionScheduled =
        backgroundCompactionScheduled || scheduled;
    },

    recordMedia(
      durationMs: number,
      stats: MediaResolutionStats,
      recordOptions?: { isIncremental?: boolean | undefined },
    ): void {
      mediaResolveMs += Math.max(0, durationMs);
      mediaCacheHits += Math.max(0, stats.cacheHits);
      mediaCacheMisses += Math.max(0, stats.cacheMisses);
      mediaNegativeCacheHits += Math.max(0, stats.negativeCacheHits);
      mediaFailedCount += Math.max(0, stats.failedCount);
      if (recordOptions?.isIncremental) {
        mediaActiveImages += Math.max(0, stats.activeImageCount);
        mediaOmittedImages += Math.max(0, stats.omittedCount);
        mediaPayloadBytes += Math.max(0, stats.serializedImageBytes);
      } else {
        mediaActiveImages = Math.max(0, stats.activeImageCount);
        mediaOmittedImages = Math.max(0, stats.omittedCount);
        mediaPayloadBytes = Math.max(0, stats.serializedImageBytes);
      }
    },

    recordAgentTelemetry(telemetry: AgentReplyTelemetry): void {
      toolResolveMs = Math.max(0, telemetry.toolResolveMs);
      toolCount = Math.max(0, telemetry.toolCount);
      mcpToolCount = Math.max(0, telemetry.mcpToolCount);
      mcpLazyDiscoveryTriggered = telemetry.mcpLazyDiscoveryTriggered;
      mcpLazyDiscoveryMs = Math.max(0, telemetry.mcpLazyDiscoveryMs);
      llmTtftMs =
        telemetry.llmTtftMs !== undefined
          ? Math.max(0, telemetry.llmTtftMs)
          : undefined;
      llmTotalMs = Math.max(0, telemetry.llmTotalMs);
      toolSteps = Math.max(0, telemetry.toolSteps);
      usage = telemetry.usage;
    },

    addTelegramSendMs(durationMs: number): void {
      telegramSendMs += Math.max(0, durationMs);
    },

    finalize(params: {
      outcome: ReplyOutcome;
      failedStage?: ReplyFailedStage | undefined;
    }): ReplyTelemetrySnapshot {
      const totalMs = roundMs(nowFn() - startedAt);
      return {
        threadKey: options.threadKey,
        outcome: params.outcome,
        ...(params.failedStage !== undefined
          ? { failedStage: params.failedStage }
          : {}),
        voiceMs: roundMs(voiceMs),
        voiceCandidates,
        voiceTranscribed,
        voiceCacheHits,
        voiceFailed,
        compactionMs: roundMs(compactionMs),
        compactionRan,
        compactionOutcome,
        backgroundCompactionScheduled,
        mediaResolveMs: roundMs(mediaResolveMs),
        mediaActiveImages,
        mediaCacheHits,
        mediaCacheMisses,
        mediaNegativeCacheHits,
        mediaFailedCount,
        mediaOmittedImages,
        mediaPayloadBytes,
        toolResolveMs: roundMs(toolResolveMs),
        toolCount,
        mcpToolCount,
        mcpLazyDiscoveryTriggered,
        mcpLazyDiscoveryMs: roundMs(mcpLazyDiscoveryMs),
        ...(llmTtftMs !== undefined ? { llmTtftMs: roundMs(llmTtftMs) } : {}),
        llmTotalMs: roundMs(llmTotalMs),
        toolSteps,
        telegramSendMs: roundMs(telegramSendMs),
        totalMs,
        ...(usage.model !== undefined ? { model: usage.model } : {}),
        ...(usage.inputTokens !== undefined
          ? { inputTokens: usage.inputTokens }
          : {}),
        ...(usage.cachedTokens !== undefined
          ? { cachedTokens: usage.cachedTokens }
          : {}),
        ...(usage.reasoningTokens !== undefined
          ? { reasoningTokens: usage.reasoningTokens }
          : {}),
        ...(usage.outputTokens !== undefined
          ? { outputTokens: usage.outputTokens }
          : {}),
        ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
        ...(usage.serviceTier !== undefined
          ? { serviceTier: usage.serviceTier }
          : {}),
        ...(usage.provider !== undefined ? { provider: usage.provider } : {}),
      };
    },
  };
}

/**
 * Formats an allowlisted flat map of safe primitive log fields for
 * `reply_completed` / `reply_failed`, compatible with both JSON and pretty logs.
 */
export function formatReplyLogFields(
  snapshot: ReplyTelemetrySnapshot,
  options?: {
    error?: unknown;
    secrets?: readonly (string | undefined)[] | undefined;
  },
): LogFields {
  const fields: LogFields = {
    threadKey: snapshot.threadKey,
    outcome: snapshot.outcome,
    voiceMs: roundMs(snapshot.voiceMs),
    voiceCandidates: snapshot.voiceCandidates,
    voiceTranscribed: snapshot.voiceTranscribed,
    voiceCacheHits: snapshot.voiceCacheHits,
    voiceFailed: snapshot.voiceFailed,
    compactionMs: roundMs(snapshot.compactionMs),
    compactionRan: snapshot.compactionRan,
    compactionOutcome: snapshot.compactionOutcome,
    backgroundCompactionScheduled: snapshot.backgroundCompactionScheduled,
    mediaResolveMs: roundMs(snapshot.mediaResolveMs),
    mediaActiveImages: snapshot.mediaActiveImages,
    mediaCacheHits: snapshot.mediaCacheHits,
    mediaCacheMisses: snapshot.mediaCacheMisses,
    mediaNegativeCacheHits: snapshot.mediaNegativeCacheHits,
    mediaFailedCount: snapshot.mediaFailedCount,
    mediaOmittedImages: snapshot.mediaOmittedImages,
    mediaPayloadBytes: snapshot.mediaPayloadBytes,
    toolResolveMs: roundMs(snapshot.toolResolveMs),
    toolCount: snapshot.toolCount,
    mcpToolCount: snapshot.mcpToolCount,
    mcpLazyDiscoveryTriggered: snapshot.mcpLazyDiscoveryTriggered,
    mcpLazyDiscoveryMs: roundMs(snapshot.mcpLazyDiscoveryMs),
    llmTotalMs: roundMs(snapshot.llmTotalMs),
    toolSteps: snapshot.toolSteps,
    telegramSendMs: roundMs(snapshot.telegramSendMs),
    totalMs: roundMs(snapshot.totalMs),
  };

  if (snapshot.failedStage !== undefined) {
    fields.failedStage = snapshot.failedStage;
  }
  if (snapshot.llmTtftMs !== undefined) {
    fields.llmTtftMs = roundMs(snapshot.llmTtftMs);
  }
  if (snapshot.model !== undefined) {
    fields.model = snapshot.model;
  }
  if (snapshot.inputTokens !== undefined) {
    fields.inputTokens = snapshot.inputTokens;
  }
  if (snapshot.cachedTokens !== undefined) {
    fields.cachedTokens = snapshot.cachedTokens;
  }
  if (snapshot.reasoningTokens !== undefined) {
    fields.reasoningTokens = snapshot.reasoningTokens;
  }
  if (snapshot.outputTokens !== undefined) {
    fields.outputTokens = snapshot.outputTokens;
  }
  if (snapshot.cost !== undefined) {
    fields.cost = snapshot.cost;
  }
  if (snapshot.serviceTier !== undefined) {
    fields.serviceTier = snapshot.serviceTier;
  }
  if (snapshot.provider !== undefined) {
    fields.provider = snapshot.provider;
  }

  if (snapshot.outcome === "failed" && options?.error !== undefined) {
    fields.error = sanitizeReplyErrorMessage(options.error, options.secrets);
    if (options.error instanceof Error) {
      fields.errorName = options.error.name;
    }
  }

  return fields;
}

function summarizeLatencies(values: readonly number[]): LatencySummary {
  if (values.length === 0) {
    return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = values.toSorted((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) {
    sum += v;
  }
  const percentile = (p: number): number => {
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil(p * sorted.length) - 1),
    );
    return roundMs(sorted[idx]!);
  };
  return {
    count: sorted.length,
    avgMs: roundMs(sum / sorted.length),
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    maxMs: roundMs(sorted.at(-1)!),
  };
}

/**
 * Tracks a bounded rolling window of reply telemetry snapshots for future
 * runtime health/admin observability endpoints.
 */
export function createReplyMetricsTracker(options?: {
  windowSize?: number | undefined;
}): ReplyMetricsTracker {
  const windowSize = Math.max(
    1,
    Math.floor(options?.windowSize ?? DEFAULT_METRICS_WINDOW_SIZE),
  );
  const samples: ReplyTelemetrySnapshot[] = [];

  return {
    record(snapshot: ReplyTelemetrySnapshot): void {
      if (samples.length >= windowSize) {
        samples.shift();
      }
      samples.push(snapshot);
    },

    getSummary(): ReplyMetricsSummary {
      let completedCount = 0;
      let emptyCount = 0;
      let failedCount = 0;

      const voiceValues: number[] = [];
      const compactionValues: number[] = [];
      const mediaResolveValues: number[] = [];
      const toolResolveValues: number[] = [];
      const llmTtftValues: number[] = [];
      const llmTotalValues: number[] = [];
      const telegramSendValues: number[] = [];
      const totalValues: number[] = [];

      let mediaHits = 0;
      let mediaLookups = 0;
      let voiceHits = 0;
      let voiceCandidates = 0;
      let totalInputTokens = 0;
      let totalCachedTokens = 0;
      let totalReasoningTokens = 0;
      let totalOutputTokens = 0;
      let totalCost = 0;

      for (const sample of samples) {
        if (sample.outcome === "ok") {
          completedCount += 1;
        } else if (sample.outcome === "empty") {
          emptyCount += 1;
        } else {
          failedCount += 1;
        }

        voiceValues.push(sample.voiceMs);
        compactionValues.push(sample.compactionMs);
        mediaResolveValues.push(sample.mediaResolveMs);
        toolResolveValues.push(sample.toolResolveMs);
        if (sample.llmTtftMs !== undefined) {
          llmTtftValues.push(sample.llmTtftMs);
        }
        llmTotalValues.push(sample.llmTotalMs);
        telegramSendValues.push(sample.telegramSendMs);
        totalValues.push(sample.totalMs);

        mediaHits += sample.mediaCacheHits;
        mediaLookups +=
          sample.mediaCacheHits +
          sample.mediaCacheMisses +
          sample.mediaNegativeCacheHits;
        voiceHits += sample.voiceCacheHits;
        voiceCandidates += sample.voiceCandidates;

        totalInputTokens += sample.inputTokens ?? 0;
        totalCachedTokens += sample.cachedTokens ?? 0;
        totalReasoningTokens += sample.reasoningTokens ?? 0;
        totalOutputTokens += sample.outputTokens ?? 0;
        totalCost += sample.cost ?? 0;
      }

      return {
        windowSize,
        sampleCount: samples.length,
        completedCount,
        emptyCount,
        failedCount,
        stages: {
          voice: summarizeLatencies(voiceValues),
          compaction: summarizeLatencies(compactionValues),
          mediaResolve: summarizeLatencies(mediaResolveValues),
          toolResolve: summarizeLatencies(toolResolveValues),
          llmTtft: summarizeLatencies(llmTtftValues),
          llmTotal: summarizeLatencies(llmTotalValues),
          telegramSend: summarizeLatencies(telegramSendValues),
          total: summarizeLatencies(totalValues),
        },
        mediaCacheHitRate: mediaLookups > 0 ? mediaHits / mediaLookups : null,
        voiceCacheHitRate:
          voiceCandidates > 0 ? voiceHits / voiceCandidates : null,
        promptCacheHitRate:
          totalInputTokens > 0 ? totalCachedTokens / totalInputTokens : null,
        totalInputTokens,
        totalCachedTokens,
        totalReasoningTokens,
        totalOutputTokens,
        totalCost,
      };
    },
  };
}
