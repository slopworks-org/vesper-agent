import { sanitizePromptLabel } from "./prompt-sanitize.ts";
import type {
  ImageAttachmentKind,
  StoredProactiveWindowEvent,
} from "./thread-store.ts";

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

const FORWARD_CLAUSE_END_RE =
  /, \d{4}-\d{2}-\d{2}(?=$|; (?:via |reply to |external reply to ))/;
const DATE_SUFFIX_RE = /, \d{4}-\d{2}-\d{2}$/;
const VIA_USERNAME_RE = /^@[a-zA-Z0-9_]+$/;
const VOICE_SUFFIX_RE = / \[voice \d+:\d{2}\]$/;
const FORWARDED_REPLY_TARGET_SUFFIX_RE =
  / \((?:forwarded from .+|linked channel post(?:, by .+)?), \d{4}-\d{2}-\d{2}\)$/;

function unescapePromptQuote(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

function countPrecedingBackslashes(value: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && value[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count;
}

function isValidEscapedPromptQuote(raw: string): boolean {
  if (raw.length === 0) {
    return false;
  }
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"') {
      return false;
    }
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next !== "\\" && next !== '"') {
        return false;
      }
      i += 1;
    }
  }
  return true;
}

function splitTrailingQuotedExcerpt(
  clause: string,
): { prefix: string; quote: string } | null {
  if (!clause.endsWith('"')) {
    return null;
  }
  const closeQuoteIndex = clause.length - 1;
  if (countPrecedingBackslashes(clause, closeQuoteIndex) % 2 !== 0) {
    return null;
  }
  for (let i = closeQuoteIndex - 1; i >= 2; i -= 1) {
    if (clause[i] === '"' && countPrecedingBackslashes(clause, i) % 2 === 0) {
      if (clause[i - 2] === ":" && clause[i - 1] === " ") {
        const rawQuote = clause.slice(i + 1, closeQuoteIndex);
        if (isValidEscapedPromptQuote(rawQuote)) {
          const prefix = clause.slice(0, i - 2);
          if (prefix.length > 0) {
            return { prefix, quote: unescapePromptQuote(rawQuote) };
          }
        }
      }
      return null;
    }
  }
  return null;
}

function isValidExternalReplyClause(extBody: string): boolean {
  if (extBody.length === 0) {
    return false;
  }
  return (
    splitTrailingQuotedExcerpt(extBody) !== null || DATE_SUFFIX_RE.test(extBody)
  );
}

function splitReplyAndExternalReply(replyAndMaybeExternal: string): {
  replyBody: string;
  hasExternalReply: boolean;
} {
  const marker = "; external reply to ";
  let searchFrom = replyAndMaybeExternal.length;
  while (searchFrom >= 0) {
    const idx = replyAndMaybeExternal.lastIndexOf(marker, searchFrom);
    if (idx < 0) {
      break;
    }
    const candidateReply = replyAndMaybeExternal.slice(0, idx);
    const candidateExt = replyAndMaybeExternal.slice(idx + marker.length);
    if (candidateReply.length > 0 && isValidExternalReplyClause(candidateExt)) {
      return { replyBody: candidateReply, hasExternalReply: true };
    }
    searchFrom = idx - 1;
  }
  return { replyBody: replyAndMaybeExternal, hasExternalReply: false };
}

interface ParsedAnnotations {
  forwarded: boolean;
  replyToText: string | null;
  anchored: boolean;
}

function parseAnnotations(annotations: string): ParsedAnnotations | null {
  if (annotations.length === 0) {
    return null;
  }

  let rest = annotations;
  let forwarded = false;

  // 1. Optional "edited"
  if (rest === "edited") {
    return { forwarded: false, replyToText: null, anchored: true };
  }
  if (rest.startsWith("edited; ")) {
    rest = rest.slice("edited; ".length);
  }

  // 2. Optional "forwarded from ..." or "linked channel post..."
  if (
    rest.startsWith("forwarded from ") ||
    rest.startsWith("linked channel post")
  ) {
    forwarded = true;
    const match = rest.match(FORWARD_CLAUSE_END_RE);
    if (!match || match.index === undefined) {
      return null;
    }
    const clauseEnd = match.index + match[0].length;
    if (clauseEnd === rest.length) {
      return { forwarded: true, replyToText: null, anchored: true };
    }
    rest = rest.slice(clauseEnd + 2);
  }

  // 3. Optional "via <bot>"
  if (rest.startsWith("via ")) {
    const afterVia = rest.slice("via ".length);
    if (afterVia.length === 0) {
      return null;
    }
    const nextClauseMatch = afterVia.match(
      /; (?:reply to |external reply to )/,
    );
    if (!nextClauseMatch || nextClauseMatch.index === undefined) {
      return {
        forwarded,
        replyToText: null,
        anchored: VIA_USERNAME_RE.test(afterVia),
      };
    }
    if (nextClauseMatch.index === 0) {
      return null;
    }
    rest = afterVia.slice(nextClauseMatch.index + 2);
  }

  // 4. Optional "reply to ..." (optionally followed by "; external reply to ...")
  if (rest.startsWith("reply to ")) {
    const afterReply = rest.slice("reply to ".length);
    if (afterReply.length === 0) {
      return null;
    }
    const { replyBody, hasExternalReply } =
      splitReplyAndExternalReply(afterReply);
    const quoted = splitTrailingQuotedExcerpt(replyBody);
    const replyToText = quoted ? quoted.quote.trim() || null : null;
    const anchored =
      hasExternalReply ||
      quoted !== null ||
      VOICE_SUFFIX_RE.test(replyBody) ||
      FORWARDED_REPLY_TARGET_SUFFIX_RE.test(replyBody);
    return { forwarded, replyToText, anchored };
  }

  // 5. Optional "external reply to ..."
  if (rest.startsWith("external reply to ")) {
    const extBody = rest.slice("external reply to ".length);
    if (!isValidExternalReplyClause(extBody)) {
      return null;
    }
    return { forwarded, replyToText: null, anchored: true };
  }

  return null;
}

const LEADING_MEDIA_CUE_SPECS: ReadonlyArray<{
  pattern: RegExp;
  media: string | null;
}> = [
  {
    pattern: /^\[(?:spoiler )?photo(?: \d+\/\d+)?\]\s*/i,
    media: "photo",
  },
  {
    pattern:
      /^\[(?:(?:spoiler )?image(?: \d+\/\d+)?(?:: [^\]]+| \(preview\))?|image too large(?:: [^\]]+)?|unsupported image[^\]]*|document(?:: [^\]]+)?)\]\s*/i,
    media: "file",
  },
  {
    pattern: /^\[sticker\]\s*/i,
    media: "sticker",
  },
  {
    pattern: /^\[video\]\s*/i,
    media: "video_file",
  },
  {
    pattern: /^\[video note\]\s*/i,
    media: "video_message",
  },
  {
    pattern: /^\[GIF\]\s*/,
    media: "animation",
  },
  {
    pattern: /^\[audio\]\s*/i,
    media: "audio_file",
  },
  {
    pattern: /^\[voice message\]\s*/i,
    media: "voice_message",
  },
  {
    pattern:
      /^\[(?:external )?replied (?:photo|sticker|image(?:: [^\]]+| \(preview\))?)\]\s*/i,
    media: null,
  },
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
    for (const spec of LEADING_MEDIA_CUE_SPECS) {
      const match = remaining.match(spec.pattern);
      if (match) {
        if (inferredMedia === null && spec.media !== null) {
          inferredMedia = spec.media;
        }
        remaining = remaining.slice(match[0].length);
        matched = true;
        break;
      }
    }
  }

  return { text: remaining.trim(), inferredMedia };
}

function matchSenderPrefix(
  content: string,
  senderName: string | null,
): string | null {
  if (!senderName) {
    return null;
  }
  const candidates: string[] = [];
  const sanitized = sanitizePromptLabel(senderName);
  if (sanitized.length > 0) {
    candidates.push(sanitized);
  }
  if (senderName.length > 0 && senderName !== sanitized) {
    candidates.push(senderName);
  }
  for (const candidate of candidates) {
    if (!content.startsWith(candidate)) {
      continue;
    }
    const rest = content.slice(candidate.length);
    if (
      rest === "" ||
      rest === ":" ||
      rest.startsWith(": ") ||
      rest.startsWith(" (")
    ) {
      return rest;
    }
  }
  return null;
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
  let parsedAnnotations: ParsedAnnotations | null = null;
  let body = content;

  const afterName = matchSenderPrefix(content, senderName);
  if (afterName !== null) {
    if (afterName.startsWith(": ")) {
      body = afterName.slice(2);
    } else if (afterName === ":" || afterName === "") {
      body = "";
    } else if (afterName.startsWith(" (")) {
      const newlineIndex = afterName.indexOf("\n");
      const firstLineEnd =
        newlineIndex === -1 ? afterName.length : newlineIndex;

      let firstValid: { parsed: ParsedAnnotations; body: string } | null = null;
      let firstAnchored: { parsed: ParsedAnnotations; body: string } | null =
        null;

      for (let closeIndex = 2; closeIndex < firstLineEnd; closeIndex += 1) {
        if (afterName[closeIndex] !== ")") {
          continue;
        }
        let candidateBody: string | null = null;
        if (closeIndex === afterName.length - 1) {
          candidateBody = "";
        } else if (
          closeIndex === afterName.length - 2 &&
          afterName[closeIndex + 1] === ":"
        ) {
          candidateBody = "";
        } else if (afterName.startsWith(": ", closeIndex + 1)) {
          candidateBody = afterName.slice(closeIndex + 3);
        }
        if (candidateBody === null) {
          continue;
        }

        const candidateAnnotations = afterName.slice(2, closeIndex);
        const parsed = parseAnnotations(candidateAnnotations);
        if (!parsed) {
          continue;
        }

        if (firstValid === null) {
          firstValid = { parsed, body: candidateBody };
        }
        if (parsed.anchored) {
          firstAnchored = { parsed, body: candidateBody };
          break;
        }
      }

      const chosen = firstAnchored ?? firstValid;
      if (chosen) {
        parsedAnnotations = chosen.parsed;
        body = chosen.body;
      }
    }
  }

  const forwarded = parsedAnnotations?.forwarded ?? false;
  const replyToText = hasReplyToId
    ? (parsedAnnotations?.replyToText ?? null)
    : null;
  const { text, inferredMedia } = stripLeadingMediaCues(body);

  return {
    text,
    forwarded,
    replyToText,
    inferredMedia,
  };
}

function mapAttachmentKindToProactiveMedia(
  kind: ImageAttachmentKind | null,
): string | null {
  switch (kind) {
    case "photo":
      return "photo";
    case "sticker":
      return "sticker";
    case "document":
    case "document_thumbnail":
      return "file";
    default:
      return null;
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

  for (const event of events) {
    if (event.role === "assistant") {
      const msgId = event.telegramMessageId ?? -event.seq;
      voiceTranscriptByMsgId.delete(msgId);
      const entry: ProactiveWindowMessage = {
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
      };
      const dupIndex = hydrated.findIndex((item) => item.msgId === msgId);
      if (dupIndex >= 0) {
        hydrated[dupIndex] = entry;
      } else {
        hydrated.push(entry);
      }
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
      ? "voice_message"
      : (mapAttachmentKindToProactiveMedia(event.primaryAttachmentKind) ??
        parsed.inferredMedia);
    const msgId = event.telegramMessageId ?? -event.seq;

    if (event.kind === "edit") {
      const effectiveVoiceTranscript = event.hasPrimaryVoice
        ? voiceTranscript
        : (voiceTranscript ?? voiceTranscriptByMsgId.get(msgId) ?? null);
      if (event.hasPrimaryVoice) {
        if (voiceTranscript && voiceTranscript.trim().length > 0) {
          voiceTranscriptByMsgId.set(msgId, voiceTranscript);
        } else {
          voiceTranscriptByMsgId.delete(msgId);
        }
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

    if (voiceTranscript && voiceTranscript.trim().length > 0) {
      voiceTranscriptByMsgId.set(msgId, voiceTranscript);
    } else {
      voiceTranscriptByMsgId.delete(msgId);
    }
    const mergedText = mergeTextWithVoiceTranscript(
      parsed.text,
      voiceTranscript,
    );

    const senderId =
      event.senderId !== null
        ? String(event.senderId)
        : event.senderName && event.senderName.length > 0
          ? event.senderName
          : "unknown";
    const entry: ProactiveWindowMessage = {
      msgId,
      ts: Math.floor(event.createdAt / 1000),
      senderId,
      text: mergedText,
      isBot: false,
      replyToId: event.replyToMessageId,
      replyToText: parsed.replyToText,
      media,
      stickerEmoji: null,
      forwarded: parsed.forwarded,
    };

    const dupIndex = hydrated.findIndex((item) => item.msgId === msgId);
    if (dupIndex >= 0) {
      hydrated[dupIndex] = entry;
    } else {
      hydrated.push(entry);
    }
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
      const copy: ProactiveWindowMessage = { ...message };
      const dupIndex = normalized.findIndex(
        (entry) => entry.msgId === copy.msgId,
      );
      if (dupIndex >= 0) {
        normalized[dupIndex] = copy;
      } else {
        normalized.push(copy);
      }
    }

    const bounded =
      normalized.length > this.maxMessagesPerThread
        ? normalized.slice(normalized.length - this.maxMessagesPerThread)
        : normalized;

    if (existing) {
      this.threads.delete(threadKey);
      this.threads.set(threadKey, { epoch, messages: bounded });
      return;
    }

    if (this.threads.size >= this.maxThreads) {
      const oldestKey = this.threads.keys().next().value;
      if (oldestKey !== undefined) {
        this.threads.delete(oldestKey);
      }
    }

    this.threads.set(threadKey, { epoch, messages: bounded });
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
      this.threads.delete(threadKey);
      return;
    }
    const target = existing.messages.find((entry) => entry.msgId === msgId);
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
    const existing = this.threads.get(threadKey);
    if (!existing) {
      return;
    }
    if (existing.epoch !== epoch) {
      this.threads.delete(threadKey);
      return;
    }
    const target = existing.messages.find((entry) => entry.msgId === msgId);
    if (target) {
      target.text = mergeTextWithVoiceTranscript(target.text, transcript);
    }
  }

  getWindow(threadKey: string, epoch = 0): ProactiveWindowMessage[] {
    const existing = this.threads.get(threadKey);
    if (!existing) {
      return [];
    }
    if (existing.epoch !== epoch) {
      this.threads.delete(threadKey);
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
