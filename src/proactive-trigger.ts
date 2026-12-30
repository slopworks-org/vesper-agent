import { parseStoredUserEventHeader } from "./stored-event-header.ts";
import type {
  ImageAttachmentKind,
  StoredProactiveWindowEvent,
} from "./thread-store.ts";

export type ProactiveAction =
  "silent" | "react" | "reply_world" | "reply_memory" | "reply_social";

export type ProactiveActiveAction = Exclude<ProactiveAction, "silent">;

export type ProactiveMode = "off" | "shadow" | "live";

export interface ProactiveProbabilities {
  react: number;
  reply_world: number;
  reply_memory: number;
  reply_social: number;
}

export type ProactiveThresholds = ProactiveProbabilities;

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
  defaultThresholds?: ProactiveThresholds | undefined;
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
export const PROACTIVE_WINDOW_MAX_MESSAGES = DEFAULT_MAX_MESSAGES_PER_THREAD;
export const PROACTIVE_WINDOW_CONTEXT_LIMIT =
  DEFAULT_MAX_MESSAGES_PER_THREAD - 1;
const DEFAULT_MAX_THREADS = 500;
export const DEFAULT_PROACTIVE_PREDICT_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const SLASH_COMMAND_PATTERN = /^\/[a-zA-Z0-9_]+/;
const LEADING_MENTION_PATTERN = /^@[a-zA-Z0-9_]{3,32}\b/;

export function mergeTextWithVoiceTranscript(
  text: string,
  transcript: string | null | undefined,
): string {
  const trimmedTranscript = transcript?.trim() ?? "";
  if (trimmedTranscript.length === 0) {
    return text;
  }
  const trimmedText = text.trim();
  if (trimmedText.length === 0) {
    return trimmedTranscript;
  }
  if (
    trimmedText === trimmedTranscript ||
    trimmedText.endsWith(`\n${trimmedTranscript}`)
  ) {
    return trimmedText;
  }
  return `${trimmedText}\n${trimmedTranscript}`;
}

const LEADING_MEDIA_CUE_SPECS: ReadonlyArray<[RegExp, string | null]> = [
  [/^\[(?:spoiler )?photo(?: \d+\/\d+)?\]\s*/i, "photo"],
  [
    /^\[(?:(?:spoiler )?image(?: \d+\/\d+)?(?:: [^\]]+| \(preview\))?|image too large(?:: [^\]]+)?|unsupported image[^\]]*|document(?:: [^\]]+)?)\]\s*/i,
    "file",
  ],
  [/^\[sticker\]\s*/i, "sticker"],
  [/^\[video\]\s*/i, "video_file"],
  [/^\[video note\]\s*/i, "video_message"],
  [/^\[GIF\]\s*/, "animation"],
  [/^\[audio\]\s*/i, "audio_file"],
  [/^\[voice message\]\s*/i, "voice_message"],
  [
    /^\[(?:external )?replied (?:photo|sticker|image(?:: [^\]]+| \(preview\))?)\]\s*/i,
    null,
  ],
];

function stripLeadingMediaCues(rawBody: string): {
  text: string;
  inferredMedia: string | null;
} {
  let remaining = rawBody;
  let inferredMedia: string | null = null;

  let matched = true;
  while (matched && remaining.startsWith("[")) {
    matched = false;
    for (const [pattern, media] of LEADING_MEDIA_CUE_SPECS) {
      const match = remaining.match(pattern);
      if (match) {
        inferredMedia ??= media;
        remaining = remaining.slice(match[0].length);
        matched = true;
        break;
      }
    }
  }

  return { text: remaining.trim(), inferredMedia };
}

function parseStoredUserEventContent(
  content: string,
  senderName: string | null,
  hasReplyToId: boolean,
): {
  text: string;
  forwarded: boolean;
  replyToText: string | null;
  inferredMedia: string | null;
} {
  const { body, forwarded, replyToText } = parseStoredUserEventHeader(
    content,
    senderName,
  );
  const { text, inferredMedia } = stripLeadingMediaCues(body);
  return {
    text,
    forwarded,
    replyToText: hasReplyToId ? replyToText : null,
    inferredMedia,
  };
}

const ATTACHMENT_KIND_TO_PROACTIVE_MEDIA: Readonly<
  Record<ImageAttachmentKind, string>
> = {
  photo: "photo",
  sticker: "sticker",
  document: "file",
  document_thumbnail: "file",
};

function upsertWindowMessage(
  messages: ProactiveWindowMessage[],
  entry: ProactiveWindowMessage,
): void {
  const dupIndex = messages.findIndex((item) => item.msgId === entry.msgId);
  if (dupIndex >= 0) {
    messages[dupIndex] = entry;
  } else {
    messages.push(entry);
  }
}

export interface HydrateProactiveWindowOptions {
  botId?: number | undefined;
  maxMessages?: number | undefined;
  resolveCachedVoiceTranscript?:
    ((fileUniqueId: string) => string | null) | undefined;
}

export function buildHydratedProactiveWindowMessages(
  events: readonly StoredProactiveWindowEvent[],
  options: HydrateProactiveWindowOptions = {},
): ProactiveWindowMessage[] {
  const maxMessages = Math.max(
    1,
    Math.trunc(options.maxMessages ?? PROACTIVE_WINDOW_CONTEXT_LIMIT),
  );
  const hydrated: ProactiveWindowMessage[] = [];
  const voiceTranscriptByMsgId = new Map<number, string>();

  const setCachedTranscript = (
    msgId: number,
    transcript: string | null,
  ): void => {
    if (transcript && transcript.trim().length > 0) {
      voiceTranscriptByMsgId.set(msgId, transcript);
    } else {
      voiceTranscriptByMsgId.delete(msgId);
    }
  };

  for (const event of events) {
    const msgId = event.telegramMessageId ?? -event.seq;
    if (event.role === "assistant") {
      voiceTranscriptByMsgId.delete(msgId);
      upsertWindowMessage(hydrated, {
        msgId,
        ts: Math.floor(event.createdAt / 1000),
        senderId: options.botId !== undefined ? String(options.botId) : "bot",
        text: event.content,
        isBot: true,
        replyToId: event.replyToMessageId,
        replyToText: null,
        media: null,
        stickerEmoji: null,
        forwarded: false,
      });
      continue;
    }

    const parsed = parseStoredUserEventContent(
      event.content,
      event.senderName,
      event.replyToMessageId !== null,
    );
    const voiceTranscript =
      event.primaryVoiceTranscript ??
      (event.primaryVoiceFileUniqueId && options.resolveCachedVoiceTranscript
        ? options.resolveCachedVoiceTranscript(event.primaryVoiceFileUniqueId)
        : null);
    const media = event.hasPrimaryVoice
      ? parsed.inferredMedia === "video_message"
        ? "video_message"
        : "voice_message"
      : ((event.primaryAttachmentKind
          ? ATTACHMENT_KIND_TO_PROACTIVE_MEDIA[event.primaryAttachmentKind]
          : null) ?? parsed.inferredMedia);

    if (event.kind === "edit") {
      const effectiveVoiceTranscript = event.hasPrimaryVoice
        ? voiceTranscript
        : (voiceTranscript ?? voiceTranscriptByMsgId.get(msgId) ?? null);
      if (event.hasPrimaryVoice) {
        setCachedTranscript(msgId, voiceTranscript);
      }
      const target = hydrated.find((item) => item.msgId === msgId);
      if (target) {
        target.text = mergeTextWithVoiceTranscript(
          parsed.text,
          effectiveVoiceTranscript,
        );
        if (media !== null) {
          target.media = media;
        }
      }
      continue;
    }

    setCachedTranscript(msgId, voiceTranscript);
    upsertWindowMessage(hydrated, {
      msgId,
      ts: Math.floor(event.createdAt / 1000),
      senderId:
        event.senderId !== null
          ? String(event.senderId)
          : event.senderName && event.senderName.length > 0
            ? event.senderName
            : "unknown",
      text: mergeTextWithVoiceTranscript(parsed.text, voiceTranscript),
      isBot: false,
      replyToId: event.replyToMessageId,
      replyToText: parsed.replyToText,
      media,
      stickerEmoji: null,
      forwarded: parsed.forwarded,
    });
  }

  return hydrated.length > maxMessages
    ? hydrated.slice(hydrated.length - maxMessages)
    : hydrated;
}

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

  private setEntry(threadKey: string, entry: ProactiveThreadWindowEntry): void {
    if (this.threads.has(threadKey)) {
      this.threads.delete(threadKey);
    } else if (this.threads.size >= this.maxThreads) {
      const oldestKey = this.threads.keys().next().value;
      if (oldestKey !== undefined) {
        this.threads.delete(oldestKey);
      }
    }
    this.threads.set(threadKey, entry);
  }

  private getActiveEntry(
    threadKey: string,
    epoch: number,
  ): ProactiveThreadWindowEntry | undefined {
    const existing = this.threads.get(threadKey);
    if (!existing) {
      return undefined;
    }
    if (existing.epoch !== epoch) {
      this.threads.delete(threadKey);
      return undefined;
    }
    return existing;
  }

  hasThread(threadKey: string, epoch = 0): boolean {
    const existing = this.threads.get(threadKey);
    return existing !== undefined && existing.epoch === epoch;
  }

  hydrate(
    threadKey: string,
    messages: readonly ProactiveWindowMessage[],
    epoch = 0,
  ): void {
    const existing = this.threads.get(threadKey);
    if (existing && existing.epoch === epoch) {
      return;
    }

    const normalized: ProactiveWindowMessage[] = [];
    for (const message of messages) {
      upsertWindowMessage(normalized, { ...message });
    }
    const bounded =
      normalized.length > this.maxMessagesPerThread
        ? normalized.slice(normalized.length - this.maxMessagesPerThread)
        : normalized;

    this.setEntry(threadKey, { epoch, messages: bounded });
  }

  push(threadKey: string, message: ProactiveWindowMessage, epoch = 0): void {
    const existing = this.threads.get(threadKey);
    const copy: ProactiveWindowMessage = { ...message };

    if (!existing) {
      this.setEntry(threadKey, { epoch, messages: [copy] });
      return;
    }

    this.setEntry(threadKey, existing);
    if (existing.epoch !== epoch) {
      existing.epoch = epoch;
      existing.messages = [copy];
      return;
    }

    upsertWindowMessage(existing.messages, copy);
    if (existing.messages.length > this.maxMessagesPerThread) {
      existing.messages.splice(
        0,
        existing.messages.length - this.maxMessagesPerThread,
      );
    }
  }

  updateMessageText(
    threadKey: string,
    msgId: number,
    text: string,
    epoch = 0,
  ): void {
    const target = this.getActiveEntry(threadKey, epoch)?.messages.find(
      (entry) => entry.msgId === msgId,
    );
    if (target) {
      target.text = text;
    }
  }

  mergeVoiceTranscript(
    threadKey: string,
    msgId: number,
    transcript: string,
    epoch = 0,
  ): void {
    const target = this.getActiveEntry(threadKey, epoch)?.messages.find(
      (entry) => entry.msgId === msgId,
    );
    if (target) {
      target.text = mergeTextWithVoiceTranscript(target.text, transcript);
    }
  }

  getWindow(threadKey: string, epoch = 0): ProactiveWindowMessage[] {
    const existing = this.getActiveEntry(threadKey, epoch);
    return existing ? existing.messages.map((entry) => ({ ...entry })) : [];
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseOptionalStringField(
  value: unknown,
  fieldName: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(
      `Invalid proactive predict response: ${fieldName} must be a string or null.`,
    );
  }
  return nonEmptyTrimmedString(value);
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
  if (!isPlainObject(raw)) {
    throw new Error(
      "Invalid proactive predict response: expected a JSON object.",
    );
  }

  if (
    typeof raw.action !== "string" ||
    !VALID_PROACTIVE_ACTIONS.has(raw.action)
  ) {
    throw new Error(
      `Invalid proactive predict response: unknown action "${String(raw.action)}".`,
    );
  }

  if (!isPlainObject(raw.probabilities)) {
    throw new Error(
      "Invalid proactive predict response: probabilities must be an object.",
    );
  }
  const probRecord = raw.probabilities;
  const probabilities: ProactiveProbabilities = {
    react: parseProbabilityField(probRecord, "react"),
    reply_world: parseProbabilityField(probRecord, "reply_world"),
    reply_memory: parseProbabilityField(probRecord, "reply_memory"),
    reply_social: parseProbabilityField(probRecord, "reply_social"),
  };

  const skippedReason = parseOptionalStringField(
    raw.skippedReason !== undefined ? raw.skippedReason : raw.skipped_reason,
    "skippedReason",
  );

  const rawLatency =
    raw.latencyMs !== undefined ? raw.latencyMs : raw.latency_ms;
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

  const variant = parseOptionalStringField(
    raw.variant !== undefined ? raw.variant : raw.model_variant,
    "variant",
  );

  return {
    action: raw.action as ProactiveAction,
    probabilities,
    skippedReason,
    latencyMs,
    variant,
  };
}

function parseOptionalThresholds(
  value: unknown,
): ProactiveThresholds | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const parsed: Partial<ProactiveThresholds> = {};
  for (const key of PROACTIVE_ACTIVE_ACTIONS) {
    const raw = value[key];
    if (
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      raw < 0 ||
      raw > 1
    ) {
      return undefined;
    }
    parsed[key] = raw;
  }
  return parsed as ProactiveThresholds;
}

function unhealthyHealthStatus(
  latencyMs: number,
  error: string,
  variant: string | null = null,
): ProactiveHealthStatus {
  return {
    configured: true,
    available: false,
    variant,
    latencyMs,
    error,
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
        headers: { Accept: "application/json" },
        signal: requestSignal,
      });
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

      if (!response.ok) {
        let errorDetail = `HTTP ${response.status}`;
        try {
          const errJson: unknown = await response.json();
          if (isPlainObject(errJson)) {
            const msg =
              nonEmptyTrimmedString(errJson.error) ??
              nonEmptyTrimmedString(errJson.status);
            if (msg) {
              errorDetail = `HTTP ${response.status}: ${msg}`;
            }
          }
        } catch {
          // Ignore non-JSON error bodies.
        }
        return unhealthyHealthStatus(latencyMs, errorDetail);
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        return unhealthyHealthStatus(latencyMs, "Invalid JSON health response");
      }

      if (!isPlainObject(rawJson)) {
        return unhealthyHealthStatus(latencyMs, "Malformed health response");
      }

      const variant = nonEmptyTrimmedString(
        rawJson.variant !== undefined ? rawJson.variant : rawJson.model_variant,
      );
      const explicitlyUnhealthy =
        rawJson.ok === false ||
        rawJson.available === false ||
        (typeof rawJson.status === "string" &&
          rawJson.status !== "ok" &&
          rawJson.status !== "healthy");

      if (explicitlyUnhealthy) {
        return unhealthyHealthStatus(
          latencyMs,
          nonEmptyTrimmedString(rawJson.error) ??
            "Sidecar reported unhealthy status",
          variant,
        );
      }

      const rawDefaultThresholds =
        rawJson.defaultThresholds !== undefined
          ? rawJson.defaultThresholds
          : rawJson.default_thresholds;
      const defaultThresholds = parseOptionalThresholds(rawDefaultThresholds);

      return {
        configured: true,
        available: true,
        variant,
        latencyMs,
        error: null,
        ...(defaultThresholds ? { defaultThresholds } : {}),
      };
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      return unhealthyHealthStatus(latencyMs, summarizeErrorMessage(error));
    }
  }
}

export function createHttpProactiveTriggerClient(
  options: HttpProactiveTriggerClientOptions,
): ProactiveTriggerClient {
  return new HttpProactiveTriggerClient(options);
}
