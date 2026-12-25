export type ProactiveAction =
  "silent" | "react" | "reply_world" | "reply_memory" | "reply_social";

export type ProactiveActiveAction = Exclude<ProactiveAction, "silent">;

export type ProactiveMode = "off" | "shadow";

export interface ProactiveProbabilities {
  react: number;
  reply_world: number;
  reply_memory: number;
  reply_social: number;
}

export interface ProactiveThresholds {
  react: number;
  reply_world: number;
  reply_memory: number;
  reply_social: number;
}

export interface ProactiveWindowMessage {
  msgId: number;
  ts: number; // Unix seconds
  senderId: string;
  text: string;
  isBot: boolean;
  replyToId?: number | null | undefined;
  replyToText?: string | null | undefined;
  media?: string | null | undefined;
  stickerEmoji?: string | null | undefined;
  forwarded?: boolean | undefined;
}

export interface ProactivePredictResult {
  action: ProactiveAction;
  probabilities: ProactiveProbabilities;
  skippedReason: string | null;
  latencyMs: number;
  variant: string | null;
}

export interface ProactiveHealthStatus {
  configured: boolean;
  available: boolean;
  variant: string | null;
  latencyMs: number | null;
  error: string | null;
}

export interface ProactiveTriggerClient {
  predict(
    messages: readonly ProactiveWindowMessage[],
    thresholds: ProactiveThresholds,
    signal?: AbortSignal,
  ): Promise<ProactivePredictResult>;
  checkHealth(signal?: AbortSignal): Promise<ProactiveHealthStatus>;
}

const PROACTIVE_ACTIVE_ACTIONS: readonly ProactiveActiveAction[] = [
  "react",
  "reply_world",
  "reply_memory",
  "reply_social",
];

const VALID_PROACTIVE_ACTIONS = new Set<string>([
  "silent",
  ...PROACTIVE_ACTIVE_ACTIONS,
]);

const DEFAULT_MAX_MESSAGES_PER_THREAD = 9;
const DEFAULT_MAX_THREADS = 500;
export const DEFAULT_PROACTIVE_PREDICT_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const SLASH_COMMAND_PATTERN = /^\/[a-zA-Z0-9_]+/;
const LEADING_MENTION_PATTERN = /^@[a-zA-Z0-9_]{3,32}\b/;

export function selectProactiveAction(
  probabilities: ProactiveProbabilities,
  thresholds: ProactiveThresholds,
  enabled: Record<ProactiveActiveAction, boolean>,
): ProactiveAction {
  let bestAction: ProactiveAction = "silent";
  let bestMargin = -Infinity;

  for (const action of PROACTIVE_ACTIVE_ACTIONS) {
    if (!enabled[action]) {
      continue;
    }
    const prob = probabilities[action];
    const threshold = thresholds[action];
    if (!Number.isFinite(prob) || !Number.isFinite(threshold)) {
      continue;
    }
    const margin = prob - threshold;
    if (margin >= 0 && margin > bestMargin) {
      bestMargin = margin;
      bestAction = action;
    }
  }

  return bestAction;
}

export function getProactivePreFilterSkipReason(
  target: ProactiveWindowMessage,
): string | null {
  if (target.isBot) {
    return "bot_sender";
  }
  const trimmed = target.text.trim();
  if (SLASH_COMMAND_PATTERN.test(trimmed)) {
    return "slash_command";
  }
  if (trimmed.length === 0) {
    return "no_text";
  }
  if (LEADING_MENTION_PATTERN.test(trimmed)) {
    return "other_user_mention";
  }
  return null;
}

export interface ProactiveWindowBufferOptions {
  maxMessagesPerThread?: number | undefined;
  maxThreads?: number | undefined;
}

interface ProactiveThreadWindowEntry {
  epoch: number;
  messages: ProactiveWindowMessage[];
}

export class ProactiveWindowBuffer {
  private readonly maxMessagesPerThread: number;
  private readonly maxThreads: number;
  private readonly threads = new Map<string, ProactiveThreadWindowEntry>();

  constructor(options: ProactiveWindowBufferOptions = {}) {
    this.maxMessagesPerThread = Math.max(
      1,
      Math.trunc(
        options.maxMessagesPerThread ?? DEFAULT_MAX_MESSAGES_PER_THREAD,
      ),
    );
    this.maxThreads = Math.max(
      1,
      Math.trunc(options.maxThreads ?? DEFAULT_MAX_THREADS),
    );
  }

  push(threadKey: string, message: ProactiveWindowMessage, epoch = 0): void {
    const existing = this.threads.get(threadKey);
    const copy: ProactiveWindowMessage = { ...message };

    if (existing) {
      // Refresh LRU position.
      this.threads.delete(threadKey);
      this.threads.set(threadKey, existing);

      if (existing.epoch !== epoch) {
        existing.epoch = epoch;
        existing.messages = [copy];
        return;
      }

      const dupIndex = existing.messages.findIndex(
        (entry) => entry.msgId === copy.msgId,
      );
      if (dupIndex >= 0) {
        existing.messages[dupIndex] = copy;
        return;
      }

      existing.messages.push(copy);
      if (existing.messages.length > this.maxMessagesPerThread) {
        existing.messages.splice(
          0,
          existing.messages.length - this.maxMessagesPerThread,
        );
      }
      return;
    }

    if (this.threads.size >= this.maxThreads) {
      const oldestKey = this.threads.keys().next().value;
      if (oldestKey !== undefined) {
        this.threads.delete(oldestKey);
      }
    }

    this.threads.set(threadKey, { epoch, messages: [copy] });
  }

  updateMessageText(
    threadKey: string,
    msgId: number,
    text: string,
    epoch = 0,
  ): void {
    const existing = this.threads.get(threadKey);
    if (!existing) {
      return;
    }
    if (existing.epoch !== epoch) {
      existing.epoch = epoch;
      existing.messages = [];
      return;
    }
    const target = existing.messages.find((entry) => entry.msgId === msgId);
    if (target) {
      target.text = text;
    }
  }

  getWindow(threadKey: string, epoch = 0): ProactiveWindowMessage[] {
    const existing = this.threads.get(threadKey);
    if (!existing) {
      return [];
    }
    if (existing.epoch !== epoch) {
      existing.epoch = epoch;
      existing.messages = [];
      return [];
    }
    return existing.messages.map((entry) => ({ ...entry }));
  }

  clearThread(threadKey: string): void {
    this.threads.delete(threadKey);
  }
}

export type ProactiveFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface HttpProactiveTriggerClientOptions {
  baseUrl: string;
  predictTimeoutMs?: number | undefined;
  healthTimeoutMs?: number | undefined;
  fetchFn?: ProactiveFetchFn | undefined;
}

function buildTimeoutSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return timeoutSignal;
  }
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

function parseProbabilityField(
  record: Record<string, unknown>,
  key: ProactiveActiveAction,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `Invalid proactive predict response: probabilities.${key} must be a finite number.`,
    );
  }
  return value;
}

function parsePredictResponse(
  raw: unknown,
  fallbackLatencyMs: number,
): ProactivePredictResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      "Invalid proactive predict response: expected a JSON object.",
    );
  }
  const record = raw as Record<string, unknown>;

  if (
    typeof record.action !== "string" ||
    !VALID_PROACTIVE_ACTIONS.has(record.action)
  ) {
    throw new Error(
      `Invalid proactive predict response: unknown action "${String(record.action)}".`,
    );
  }

  const rawProbs = record.probabilities;
  if (
    typeof rawProbs !== "object" ||
    rawProbs === null ||
    Array.isArray(rawProbs)
  ) {
    throw new Error(
      "Invalid proactive predict response: probabilities must be an object.",
    );
  }
  const probRecord = rawProbs as Record<string, unknown>;
  const probabilities: ProactiveProbabilities = {
    react: parseProbabilityField(probRecord, "react"),
    reply_world: parseProbabilityField(probRecord, "reply_world"),
    reply_memory: parseProbabilityField(probRecord, "reply_memory"),
    reply_social: parseProbabilityField(probRecord, "reply_social"),
  };

  const rawSkipped =
    record.skippedReason !== undefined
      ? record.skippedReason
      : record.skipped_reason;
  let skippedReason: string | null = null;
  if (rawSkipped !== undefined && rawSkipped !== null) {
    if (typeof rawSkipped !== "string") {
      throw new Error(
        "Invalid proactive predict response: skippedReason must be a string or null.",
      );
    }
    const trimmed = rawSkipped.trim();
    skippedReason = trimmed.length > 0 ? trimmed : null;
  }

  const rawLatency =
    record.latencyMs !== undefined ? record.latencyMs : record.latency_ms;
  let latencyMs = fallbackLatencyMs;
  if (rawLatency !== undefined && rawLatency !== null) {
    if (
      typeof rawLatency !== "number" ||
      !Number.isFinite(rawLatency) ||
      rawLatency < 0
    ) {
      throw new Error(
        "Invalid proactive predict response: latencyMs must be a non-negative finite number.",
      );
    }
    latencyMs = rawLatency;
  }

  const rawVariant =
    record.variant !== undefined ? record.variant : record.model_variant;
  let variant: string | null = null;
  if (rawVariant !== undefined && rawVariant !== null) {
    if (typeof rawVariant !== "string") {
      throw new Error(
        "Invalid proactive predict response: variant must be a string or null.",
      );
    }
    const trimmed = rawVariant.trim();
    variant = trimmed.length > 0 ? trimmed : null;
  }

  return {
    action: record.action as ProactiveAction,
    probabilities,
    skippedReason,
    latencyMs,
    variant,
  };
}

function summarizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : String(error);
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return "Request failed";
  }
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

export class HttpProactiveTriggerClient implements ProactiveTriggerClient {
  private readonly baseUrl: string;
  private readonly predictTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly fetchFn: ProactiveFetchFn;

  constructor(options: HttpProactiveTriggerClientOptions) {
    const trimmed = options.baseUrl.trim().replace(/\/+$/, "");
    if (!trimmed) {
      throw new Error("Proactive trigger baseUrl must not be empty.");
    }
    this.baseUrl = trimmed;
    this.predictTimeoutMs = Math.max(
      1,
      Math.trunc(
        options.predictTimeoutMs ?? DEFAULT_PROACTIVE_PREDICT_TIMEOUT_MS,
      ),
    );
    this.healthTimeoutMs = Math.max(
      1,
      Math.trunc(options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS),
    );
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async predict(
    messages: readonly ProactiveWindowMessage[],
    thresholds: ProactiveThresholds,
    signal?: AbortSignal,
  ): Promise<ProactivePredictResult> {
    const startedAt = performance.now();
    const requestSignal = buildTimeoutSignal(this.predictTimeoutMs, signal);

    const response = await this.fetchFn(`${this.baseUrl}/predict`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ messages, thresholds }),
      signal: requestSignal,
    });

    if (!response.ok) {
      let detail = "";
      try {
        const text = (await response.text()).replace(/\s+/g, " ").trim();
        if (text.length > 0) {
          detail = `: ${text.slice(0, 160)}`;
        }
      } catch {
        // Ignore body read failures on error responses.
      }
      throw new Error(
        `Proactive trigger service returned HTTP ${response.status}${detail}`,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new Error("Proactive trigger service returned invalid JSON.");
    }

    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    return parsePredictResponse(rawJson, elapsedMs);
  }

  async checkHealth(signal?: AbortSignal): Promise<ProactiveHealthStatus> {
    const startedAt = performance.now();
    const requestSignal = buildTimeoutSignal(this.healthTimeoutMs, signal);

    try {
      const response = await this.fetchFn(`${this.baseUrl}/health`, {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
        signal: requestSignal,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

      if (!response.ok) {
        let errorDetail = `HTTP ${response.status}`;
        try {
          const errJson: unknown = await response.json();
          if (
            typeof errJson === "object" &&
            errJson !== null &&
            !Array.isArray(errJson)
          ) {
            const errRec = errJson as Record<string, unknown>;
            const msg =
              typeof errRec.error === "string" && errRec.error.trim().length > 0
                ? errRec.error.trim()
                : typeof errRec.status === "string" &&
                    errRec.status.trim().length > 0
                  ? errRec.status.trim()
                  : null;
            if (msg) {
              errorDetail = `HTTP ${response.status}: ${msg}`;
            }
          }
        } catch {
          // Ignore non-JSON error bodies.
        }
        return {
          configured: true,
          available: false,
          variant: null,
          latencyMs,
          error: errorDetail,
        };
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        return {
          configured: true,
          available: false,
          variant: null,
          latencyMs,
          error: "Invalid JSON health response",
        };
      }

      if (
        typeof rawJson !== "object" ||
        rawJson === null ||
        Array.isArray(rawJson)
      ) {
        return {
          configured: true,
          available: false,
          variant: null,
          latencyMs,
          error: "Malformed health response",
        };
      }

      const record = rawJson as Record<string, unknown>;
      const rawVariant =
        record.variant !== undefined ? record.variant : record.model_variant;
      const variant =
        typeof rawVariant === "string" && rawVariant.trim().length > 0
          ? rawVariant.trim()
          : null;

      const explicitlyUnhealthy =
        record.ok === false ||
        record.available === false ||
        (typeof record.status === "string" &&
          record.status !== "ok" &&
          record.status !== "healthy");

      if (explicitlyUnhealthy) {
        const rawError =
          typeof record.error === "string" && record.error.trim().length > 0
            ? record.error.trim()
            : "Sidecar reported unhealthy status";
        return {
          configured: true,
          available: false,
          variant,
          latencyMs,
          error: rawError,
        };
      }

      return {
        configured: true,
        available: true,
        variant,
        latencyMs,
        error: null,
      };
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      return {
        configured: true,
        available: false,
        variant: null,
        latencyMs,
        error: summarizeErrorMessage(error),
      };
    }
  }
}

export function createHttpProactiveTriggerClient(
  options: HttpProactiveTriggerClientOptions,
): ProactiveTriggerClient {
  return new HttpProactiveTriggerClient(options);
}
