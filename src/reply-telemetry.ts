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

export interface ReplyTelemetrySnapshot extends OpenRouterUsageTelemetry {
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

const MAX_ERROR_MESSAGE_LENGTH = 512;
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

const NUMERIC_USAGE_KEYS = [
  "inputTokens",
  "cachedTokens",
  "reasoningTokens",
  "outputTokens",
  "cost",
] as const;

type NumericUsageKey = (typeof NUMERIC_USAGE_KEYS)[number];

const USAGE_KEYS = [
  "model",
  ...NUMERIC_USAGE_KEYS,
  "serviceTier",
  "provider",
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function toFiniteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function roundMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function pickDefinedUsage(
  usage: OpenRouterUsageTelemetry,
): OpenRouterUsageTelemetry {
  const result: Record<string, string | number> = {};
  for (const key of USAGE_KEYS) {
    const value = usage[key];
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as OpenRouterUsageTelemetry;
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

  return sanitized.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
    : sanitized;
}

function extractProviderFromResponse(response: unknown): string | undefined {
  const record = asRecord(response);
  const metadata =
    asRecord(record?.openrouterMetadata) ??
    asRecord(record?.openrouter_metadata);
  if (!metadata) {
    return undefined;
  }

  const available = asRecord(metadata.endpoints)?.available;
  if (Array.isArray(available)) {
    for (const endpoint of available) {
      const ep = asRecord(endpoint);
      if (ep?.selected === true) {
        const provider = toNonEmptyString(ep.provider);
        if (provider !== undefined) {
          return provider;
        }
      }
    }
  }

  if (Array.isArray(metadata.attempts)) {
    for (let i = metadata.attempts.length - 1; i >= 0; i -= 1) {
      const provider = toNonEmptyString(
        asRecord(metadata.attempts[i])?.provider,
      );
      if (provider !== undefined) {
        return provider;
      }
    }
  }

  return undefined;
}

function extractUsageFieldsFromObject(
  usage: unknown,
): Pick<OpenRouterUsageTelemetry, NumericUsageKey> | null {
  const record = asRecord(usage);
  if (!record || record.modelCalls === 0) {
    return null;
  }
  const inputDetails =
    asRecord(record.inputTokensDetails) ??
    asRecord(record.input_tokens_details);
  const outputDetails =
    asRecord(record.outputTokensDetails) ??
    asRecord(record.output_tokens_details);

  const extracted: Pick<OpenRouterUsageTelemetry, NumericUsageKey> = {
    inputTokens:
      toFiniteNonNegativeNumber(record.inputTokens) ??
      toFiniteNonNegativeNumber(record.input_tokens),
    cachedTokens:
      toFiniteNonNegativeNumber(inputDetails?.cachedTokens) ??
      toFiniteNonNegativeNumber(inputDetails?.cached_tokens) ??
      toFiniteNonNegativeNumber(record.cachedTokens),
    reasoningTokens:
      toFiniteNonNegativeNumber(outputDetails?.reasoningTokens) ??
      toFiniteNonNegativeNumber(outputDetails?.reasoning_tokens) ??
      toFiniteNonNegativeNumber(record.reasoningTokens),
    outputTokens:
      toFiniteNonNegativeNumber(record.outputTokens) ??
      toFiniteNonNegativeNumber(record.output_tokens),
    cost: toFiniteNonNegativeNumber(record.cost),
  };

  const result: Partial<Record<NumericUsageKey, number>> = {};
  let hasAny = false;
  for (const key of NUMERIC_USAGE_KEYS) {
    const value = extracted[key];
    if (value !== undefined) {
      result[key] = value;
      hasAny = true;
    }
  }
  return hasAny ? result : null;
}

function aggregateCompletedEventUsage(
  completedEvents: readonly unknown[],
): Pick<OpenRouterUsageTelemetry, NumericUsageKey> | null {
  const totals: Partial<Record<NumericUsageKey, number>> = {};
  let hasAny = false;

  for (const event of completedEvents) {
    const parsed = extractUsageFieldsFromObject(
      asRecord(asRecord(event)?.response)?.usage,
    );
    if (!parsed) {
      continue;
    }
    hasAny = true;
    for (const key of NUMERIC_USAGE_KEYS) {
      const value = parsed[key];
      if (value !== undefined) {
        totals[key] = (totals[key] ?? 0) + value;
      }
    }
  }

  return hasAny ? totals : null;
}

function getLastCompletedResponse(
  completedEvents: readonly unknown[],
): Record<string, unknown> | undefined {
  for (let i = completedEvents.length - 1; i >= 0; i -= 1) {
    const response = asRecord(asRecord(completedEvents[i])?.response);
    if (response) {
      return response;
    }
  }
  return undefined;
}

async function safeInvoke(
  fn: (() => Promise<unknown>) | undefined,
): Promise<unknown> {
  if (typeof fn !== "function") {
    return undefined;
  }
  try {
    return await fn();
  } catch {
    return undefined;
  }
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
  const usageObj = await safeInvoke(input.getUsage);
  const responseRecord = asRecord(await safeInvoke(input.getResponse));
  const lastCompletedResponse = getLastCompletedResponse(completedEvents);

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

  const state = {
    voiceMs: 0,
    voiceCandidates: 0,
    voiceTranscribed: 0,
    voiceCacheHits: 0,
    voiceFailed: 0,
    compactionMs: 0,
    compactionRan: false,
    compactionOutcome: "skipped" as CompactionOutcome,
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
  };
  let llmTtftMs: number | undefined;
  let usage: OpenRouterUsageTelemetry = {};

  return {
    now: () => nowFn(),

    recordVoice(stats: VoiceResolutionStats): void {
      state.voiceMs += Math.max(0, stats.durationMs);
      state.voiceCandidates += Math.max(0, stats.candidateCount);
      state.voiceTranscribed += Math.max(0, stats.transcribedCount);
      state.voiceCacheHits += Math.max(0, stats.cacheHitCount);
      state.voiceFailed += Math.max(0, stats.failedCount);
    },

    recordCompaction(params: {
      durationMs: number;
      ran: boolean;
      outcome: CompactionOutcome;
    }): void {
      state.compactionMs += Math.max(0, params.durationMs);
      state.compactionRan = state.compactionRan || params.ran;
      if (
        COMPACTION_OUTCOME_PRIORITY[params.outcome] >=
        COMPACTION_OUTCOME_PRIORITY[state.compactionOutcome]
      ) {
        state.compactionOutcome = params.outcome;
      }
    },

    recordBackgroundCompactionScheduled(scheduled: boolean): void {
      state.backgroundCompactionScheduled =
        state.backgroundCompactionScheduled || scheduled;
    },

    recordMedia(
      durationMs: number,
      stats: MediaResolutionStats,
      recordOptions?: { isIncremental?: boolean | undefined },
    ): void {
      state.mediaResolveMs += Math.max(0, durationMs);
      state.mediaCacheHits += Math.max(0, stats.cacheHits);
      state.mediaCacheMisses += Math.max(0, stats.cacheMisses);
      state.mediaNegativeCacheHits += Math.max(0, stats.negativeCacheHits);
      state.mediaFailedCount += Math.max(0, stats.failedCount);
      if (recordOptions?.isIncremental) {
        state.mediaActiveImages += Math.max(0, stats.activeImageCount);
        state.mediaOmittedImages += Math.max(0, stats.omittedCount);
        state.mediaPayloadBytes += Math.max(0, stats.serializedImageBytes);
      } else {
        state.mediaActiveImages = Math.max(0, stats.activeImageCount);
        state.mediaOmittedImages = Math.max(0, stats.omittedCount);
        state.mediaPayloadBytes = Math.max(0, stats.serializedImageBytes);
      }
    },

    recordAgentTelemetry(telemetry: AgentReplyTelemetry): void {
      state.toolResolveMs = Math.max(0, telemetry.toolResolveMs);
      state.toolCount = Math.max(0, telemetry.toolCount);
      state.mcpToolCount = Math.max(0, telemetry.mcpToolCount);
      state.mcpLazyDiscoveryTriggered = telemetry.mcpLazyDiscoveryTriggered;
      state.mcpLazyDiscoveryMs = Math.max(0, telemetry.mcpLazyDiscoveryMs);
      llmTtftMs =
        telemetry.llmTtftMs !== undefined
          ? Math.max(0, telemetry.llmTtftMs)
          : undefined;
      state.llmTotalMs = Math.max(0, telemetry.llmTotalMs);
      state.toolSteps = Math.max(0, telemetry.toolSteps);
      usage = telemetry.usage;
    },

    addTelegramSendMs(durationMs: number): void {
      state.telegramSendMs += Math.max(0, durationMs);
    },

    finalize(params: {
      outcome: ReplyOutcome;
      failedStage?: ReplyFailedStage | undefined;
    }): ReplyTelemetrySnapshot {
      return {
        ...state,
        threadKey: options.threadKey,
        outcome: params.outcome,
        ...(params.failedStage !== undefined
          ? { failedStage: params.failedStage }
          : {}),
        voiceMs: roundMs(state.voiceMs),
        compactionMs: roundMs(state.compactionMs),
        mediaResolveMs: roundMs(state.mediaResolveMs),
        toolResolveMs: roundMs(state.toolResolveMs),
        mcpLazyDiscoveryMs: roundMs(state.mcpLazyDiscoveryMs),
        ...(llmTtftMs !== undefined ? { llmTtftMs: roundMs(llmTtftMs) } : {}),
        llmTotalMs: roundMs(state.llmTotalMs),
        telegramSendMs: roundMs(state.telegramSendMs),
        totalMs: roundMs(nowFn() - startedAt),
        ...pickDefinedUsage(usage),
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
  const fields: LogFields = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      fields[key] =
        key.endsWith("Ms") && typeof value === "number"
          ? roundMs(value)
          : value;
    }
  }

  if (snapshot.outcome === "failed" && options?.error !== undefined) {
    fields.error = sanitizeReplyErrorMessage(options.error, options.secrets);
    if (options.error instanceof Error) {
      fields.errorName = options.error.name;
    }
  }

  return fields;
}
