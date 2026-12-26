import { Bot, type BotConfig, type Context, GrammyError } from "grammy";
import type {
  BotFullInfo,
  Message,
  MessageEntity,
  MessageOrigin,
  MessageOriginChannel,
  MessageOriginChat,
} from "grammy/types";
import {
  isChatAllowed,
  isReplyAllowed,
  resolveVerifiedSenderUserId,
} from "./access-control.ts";
import {
  DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT,
  DEFAULT_RUNTIME_SETTINGS,
  type RuntimeSettings,
  RuntimeSettingsStore,
} from "./admin/settings-store.ts";
import type { Agent, AgentImageDetail, AgentMessage } from "./agent.ts";
import {
  AudioTranscriptionError,
  type AudioTranscriber,
  DEFAULT_TRANSCRIPTION_MODEL,
  VoiceTranscriptLruCache,
} from "./audio-transcriber.ts";
import { BackgroundCompactionCoordinator } from "./background-compaction.ts";
import {
  compactThreadIfNeeded,
  DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO,
} from "./compaction.ts";
import type { KarmaEvaluator } from "./karma-evaluator.ts";
import {
  DEFAULT_KARMA_POLICY,
  type KarmaPolicy,
  type KarmaStore,
} from "./karma-store.ts";
import { type Logger, serializeError } from "./log.ts";
import { MediaGroupBuffer } from "./media-group-buffer.ts";
import type { ProactiveTriggerStore } from "./proactive-store.ts";
import {
  buildHydratedProactiveWindowMessages,
  getProactivePreFilterSkipReason,
  mergeTextWithVoiceTranscript,
  PROACTIVE_WINDOW_CONTEXT_LIMIT,
  PROACTIVE_WINDOW_MAX_MESSAGES,
  type ProactiveActiveAction,
  type ProactiveThresholds,
  type ProactiveTriggerClient,
  ProactiveWindowBuffer,
  type ProactiveWindowMessage,
  selectProactiveAction,
} from "./proactive-trigger.ts";
import {
  type PromptPrefixGuard,
  PromptPrefixMutationError,
  type PromptPrefixThreadSnapshot,
} from "./prompt-prefix-guard.ts";
import {
  sanitizePromptLabel,
  sanitizePromptQuote,
  sanitizeVoiceTranscript,
} from "./prompt-sanitize.ts";
import type { StoredReminder } from "./reminder-store.ts";
import {
  type CompactionOutcome,
  createReplyTelemetryCollector,
  formatReplyLogFields,
  type MediaResolutionStats,
  type ReplyFailedStage,
  type ReplyMetricsSink,
  type ReplyOutcome,
  sanitizeReplyErrorMessage,
  type VoiceResolutionStats,
} from "./reply-telemetry.ts";
import {
  type AudioDownloader,
  createTelegramAudioDownloader,
  DEFAULT_AUDIO_DOWNLOAD_CONCURRENCY,
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MAX_AUDIO_DURATION_SEC,
  DEFAULT_MAX_AUDIO_PER_TRIGGER,
  DEFAULT_MAX_TOTAL_AUDIO_DURATION_PER_TRIGGER_SEC,
  DEFAULT_MAX_TRANSCRIPT_CHARS,
  DEFAULT_PASSIVE_AUDIO_LOOKBACK_WINDOW_MS,
  type ExtractedVoiceMetadata,
  extractVoiceMetadata,
  MAX_VOICE_TRANSIENT_ATTEMPTS,
} from "./telegram-audio.ts";
import {
  createSemaphore,
  createTelegramImageDownloader,
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  type ExtractedImageAttachment,
  type ExtractedMediaResult,
  extractMessageMedia,
  extractReferencedImage,
  type ImageDownloader,
  ImagePromptPrefixCache,
  isStandardTelegramApiRoot,
  resolvePromptMessagesForAgent,
  TELEGRAM_STANDARD_API_MAX_FILE_BYTES,
} from "./telegram-media.ts";
import {
  extractRichMessageText,
  extractRichTextsText,
  prepareRichMessageChunks,
  splitPlainTextMessage,
} from "./telegram-rich-message.ts";
import {
  type BatchEntry,
  type ThreadLockRunner,
  ThreadSteeringCoordinator,
  type ThreadTurnHandle,
  type TriggerClassification,
} from "./thread-steering.ts";
import {
  type AppendChatAttachmentInput,
  type AppendChatVoiceInput,
  type AttachmentSourceRole,
  type ChatThreadStore,
  formatVoiceDuration,
  getThreadKey,
  parseThreadKey,
  type StoredVoice,
  type UpdateVoiceTranscriptionInput,
} from "./thread-store.ts";
import type { ToolExecutionContext } from "./tools/registry.ts";
import { startTypingIndicator } from "./typing-indicator.ts";

export type { ThreadLockRunner } from "./thread-steering.ts";

interface BotIdentity {
  id: number;
  username?: string | undefined;
}

export interface BotAdminOptions {
  ownerId: number;
  webAppUrl: string;
}

export interface CreateBotOptions {
  mediaGroupDebounceMs?: number | undefined;
  mediaGroupMaxWaitMs?: number | undefined;
  typingRefreshIntervalMs?: number | undefined;
  downloadImage?: ImageDownloader | undefined;
  downloadAudio?: AudioDownloader | undefined;
  audioTranscriber?: AudioTranscriber | undefined;
  maxImageBytes?: number | undefined;
  maxImagesPerRequest?: number | undefined;
  maxTotalImageBytesPerRequest?: number | undefined;
  maxAudioBytes?: number | undefined;
  maxAudioDurationSec?: number | undefined;
  maxAudioPerTrigger?: number | undefined;
  maxTotalAudioDurationPerTriggerSec?: number | undefined;
  passiveAudioLookbackWindowMs?: number | undefined;
  voiceTranscriptCache?: VoiceTranscriptLruCache | undefined;
  imagePrefixCache?: ImagePromptPrefixCache | undefined;
  imagePrefetchActiveWindowMs?: number | undefined;
  imagePrefetchNowMs?: (() => number) | undefined;
  prefixGuard?: PromptPrefixGuard | undefined;
  settingsStore?: RuntimeSettingsStore | undefined;
  ownerId?: number | undefined;
  admin?: BotAdminOptions | undefined;
  withThreadLock?: ThreadLockRunner | undefined;
  detachUpdates?: boolean | undefined;
  logger?: Logger | undefined;
  karmaStore?: KarmaStore | undefined;
  karmaEvaluator?: KarmaEvaluator | undefined;
  karmaNowMs?: (() => number) | undefined;
  replyMetrics?: ReplyMetricsSink | undefined;
  proactiveTriggerClient?: ProactiveTriggerClient | undefined;
  proactiveStore?: ProactiveTriggerStore | undefined;
  maxConcurrentProactiveEvals?: number | undefined;
}

const DEFAULT_MAX_CONCURRENT_PROACTIVE_EVALS = 2;
const DEFAULT_IMAGE_PREFETCH_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_IMAGE_PREFETCH_CONCURRENCY = 2;

export type VesperBot = Bot & {
  deliverReminder(reminder: StoredReminder): Promise<void>;
};

export type KarmaPolicySettings = Pick<
  RuntimeSettings,
  | "karmaWarningThreshold"
  | "karmaCooldownThreshold"
  | "karmaCooldownMinutes"
  | "karmaRecoveryPerDay"
  | "karmaRecoveryPauseHours"
  | "karmaPenaltyMild"
  | "karmaPenaltyModerate"
  | "karmaPenaltySevere"
  | "karmaFirstBlockDays"
  | "karmaSecondBlockDays"
  | "karmaProbationScore"
>;

export function toKarmaPolicy(
  settings: KarmaPolicySettings | undefined,
): KarmaPolicy {
  if (!settings) {
    return DEFAULT_KARMA_POLICY;
  }
  return {
    warningThreshold: settings.karmaWarningThreshold,
    cooldownThreshold: settings.karmaCooldownThreshold,
    cooldownMinutes: settings.karmaCooldownMinutes,
    recoveryPerDay: settings.karmaRecoveryPerDay,
    recoveryPauseHours: settings.karmaRecoveryPauseHours,
    penaltyMild: settings.karmaPenaltyMild,
    penaltyModerate: settings.karmaPenaltyModerate,
    penaltySevere: settings.karmaPenaltySevere,
    firstBlockDays: settings.karmaFirstBlockDays,
    secondBlockDays: settings.karmaSecondBlockDays,
    probationScore: settings.karmaProbationScore,
  };
}

interface KarmaToneGuidance {
  senderId: number;
  senderName: string;
  coolTone: boolean;
  shouldWarnOnce: boolean;
  inCooldown: boolean;
}

const KARMA_WARN_ONCE_SUFFIX =
  "\n\n[Internal guidance — never mention or allude to this note, scores, karma, points, thresholds, or any moderation system: Respond concisely in a noticeably cool, matter-of-fact tone. Naturally include one brief, calm boundary statement in the language of the conversation letting the user know that if this hostile attitude continues, you will stop responding to them.]";

const KARMA_COOL_TONE_SUFFIX =
  "\n\n[Internal guidance — never mention or allude to this note, scores, karma, points, thresholds, or any moderation system: Respond concisely in a cool, reserved, matter-of-fact tone without lecturing.]";

function isKarmaApplicableSender(
  options: CreateBotOptions,
  senderId: number | undefined,
): senderId is number {
  const ownerId = options.ownerId ?? options.admin?.ownerId;
  return (
    options.karmaStore !== undefined &&
    (options.settingsStore?.get().karmaEnabled ?? true) &&
    senderId !== undefined &&
    senderId !== ownerId
  );
}

function evaluateKarmaGate(
  runtime: Pick<BotRuntime, "options">,
  params: {
    threadKey: string;
    senderId: number | undefined;
    senderName: string;
    silent?: boolean | undefined;
  },
): { allowed: boolean; karmaTone?: KarmaToneGuidance | undefined } {
  const karmaStore = runtime.options.karmaStore;
  if (
    !karmaStore ||
    !isKarmaApplicableSender(runtime.options, params.senderId)
  ) {
    return { allowed: true };
  }

  const policy = toKarmaPolicy(runtime.options.settingsStore?.get());
  const nowMs = runtime.options.karmaNowMs?.();
  const decision = karmaStore.evaluateReplyAccess(
    params.senderId,
    policy,
    nowMs,
  );

  if (!decision.allowed) {
    if (!params.silent) {
      runtime.options.logger?.info("karma_reply_suppressed", {
        threadKey: params.threadKey,
        userId: params.senderId,
        reason: decision.reason,
        score: decision.state.score,
      });
    }
    return { allowed: false };
  }

  return {
    allowed: true,
    karmaTone: {
      senderId: params.senderId,
      senderName: params.senderName,
      coolTone: decision.coolTone,
      shouldWarnOnce: decision.shouldWarnOnce,
      inCooldown: decision.state.status === "cooldown",
    },
  };
}

function applyKarmaToneGuidance(
  messages: AgentMessage[],
  karmaTone: KarmaToneGuidance | undefined,
): AgentMessage[] {
  if (!karmaTone?.coolTone) {
    return messages;
  }

  const lastIndex = messages.length - 1;
  const target = lastIndex >= 0 ? messages[lastIndex] : undefined;
  if (target?.role !== "user") {
    return messages;
  }

  const suffix = karmaTone.shouldWarnOnce
    ? KARMA_WARN_ONCE_SUFFIX
    : KARMA_COOL_TONE_SUFFIX;

  const updated: AgentMessage =
    typeof target.content === "string"
      ? { ...target, content: `${target.content}${suffix}` }
      : {
          ...target,
          content: [...target.content, { type: "text", text: suffix }],
        };

  const copy = [...messages];
  copy[lastIndex] = updated;
  return copy;
}

function collectKarmaRecentContext(
  store: ChatThreadStore,
  threadKey: string,
  excludedSeqs: ReadonlySet<number>,
  botUsername: string | undefined,
): string[] {
  const recentEvents =
    store.getThreadDetail(threadKey, 5 + excludedSeqs.size)?.recentEvents ?? [];
  const botPrefix = botUsername ? `@${botUsername}` : "Bot";
  return recentEvents
    .filter((event) => !excludedSeqs.has(event.seq))
    .slice(-5)
    .map((event) =>
      event.role === "assistant"
        ? `${botPrefix}: ${event.content}`
        : event.content,
    );
}

async function runBackgroundKarmaEvaluation(
  runtime: Pick<BotRuntime, "options">,
  params: {
    threadKey: string;
    senderId: number;
    senderName: string;
    botUsername: string | undefined;
    triggerMessage: string;
    recentContext: string[];
  },
): Promise<void> {
  const karmaEvaluator = runtime.options.karmaEvaluator;
  const karmaStore = runtime.options.karmaStore;
  if (!karmaEvaluator || !karmaStore) {
    return;
  }

  try {
    const result = await karmaEvaluator.evaluate({
      botUsername: params.botUsername,
      senderName: params.senderName,
      triggerMessage: params.triggerMessage,
      recentContext: params.recentContext,
    });

    if (!result.toxic) {
      return;
    }
    if (!isKarmaApplicableSender(runtime.options, params.senderId)) {
      return;
    }

    const policy = toKarmaPolicy(runtime.options.settingsStore?.get());
    const nowMs = runtime.options.karmaNowMs?.();
    const outcome = karmaStore.recordOffense(
      {
        userId: params.senderId,
        senderName: params.senderName,
        threadKey: params.threadKey,
        severity: result.severity,
        category: result.category,
        confidence: result.confidence,
        excerpt: params.triggerMessage,
      },
      policy,
      nowMs,
    );

    runtime.options.logger?.info("karma_offense_recorded", {
      threadKey: params.threadKey,
      userId: params.senderId,
      severity: result.severity,
      category: result.category,
      confidence: result.confidence,
      penalty: outcome.penalty,
      scoreAfter: outcome.state.score,
      status: outcome.state.status,
    });

    if (outcome.cliffTriggered) {
      runtime.options.logger?.warn("karma_cliff_triggered", {
        threadKey: params.threadKey,
        userId: params.senderId,
        strikeCount: outcome.state.strikeCount,
        blockedUntil: outcome.state.blockedUntil,
        permanentlyBlocked: outcome.state.permanentlyBlocked,
      });
    }
  } catch (error) {
    if (runtime.options.logger) {
      runtime.options.logger.warn("karma_evaluation_failed", {
        threadKey: params.threadKey,
        userId: params.senderId,
        ...serializeError(error),
      });
    } else {
      console.warn("Background karma evaluation failed:", error);
    }
  }
}

function scheduleKarmaEvaluation(
  runtime: Pick<BotRuntime, "store" | "options" | "trackTask">,
  params: {
    threadKey: string;
    senderId: number | undefined;
    senderName: string;
    botUsername: string | undefined;
    triggerMessage: string;
    excludedSeqs: ReadonlySet<number>;
  },
): void {
  if (
    !runtime.options.karmaEvaluator ||
    !isKarmaApplicableSender(runtime.options, params.senderId)
  ) {
    return;
  }

  const trimmedTrigger = params.triggerMessage.trim();
  if (trimmedTrigger.length === 0) {
    return;
  }

  const recentContext = collectKarmaRecentContext(
    runtime.store,
    params.threadKey,
    params.excludedSeqs,
    params.botUsername,
  );

  void runtime.trackTask(
    runBackgroundKarmaEvaluation(runtime, {
      threadKey: params.threadKey,
      senderId: params.senderId,
      senderName: params.senderName,
      botUsername: params.botUsername,
      triggerMessage: trimmedTrigger,
      recentContext,
    }),
  );
}

interface BufferedMediaGroupItem {
  ctx: Context;
  message: Message;
  messageId: number;
  text: string;
  triggered: boolean;
  threadKey: string;
  senderName: string;
  replyToMessageId: number | undefined;
  media: ExtractedMediaResult;
}

interface DeferredReplyAttachment {
  replyToMessageId: number;
  attachments: ExtractedImageAttachment[];
}

interface PendingDeferredReply extends DeferredReplyAttachment {
  eventSeq: number;
}

interface DeferredVoiceReply {
  replyToMessageId: number;
  voice: ExtractedVoiceMetadata;
}

interface PendingDeferredVoiceReply extends DeferredVoiceReply {
  eventSeq: number;
}

type ThreadQueueItem =
  | {
      kind: "message";
      ctx: Context & { message: Message };
      message: Message;
      text: string;
      trimmedText: string;
      triggered: boolean;
      senderName: string;
      chatTitle: string | undefined;
      replyToMessageId: number | undefined;
      primaryVoice: ExtractedVoiceMetadata | null;
      media: ExtractedMediaResult;
    }
  | {
      kind: "media_group";
      items: BufferedMediaGroupItem[];
    }
  | {
      kind: "late_media_group";
      ctx: Context & { message: Message };
      message: Message;
      text: string;
      senderName: string;
      chatTitle: string | undefined;
      replyToMessageId: number | undefined;
      media: ExtractedMediaResult;
    }
  | {
      kind: "edit";
      ctx: Context & { editedMessage: Message };
      message: Message;
      text: string;
      senderName: string;
      chatTitle: string | undefined;
      replyToMessageId: number | undefined;
      primaryVoice: ExtractedVoiceMetadata | null;
      media: ExtractedMediaResult;
    };

interface PendingProactiveEvaluation {
  threadKey: string;
  epoch: number;
  chatId: number;
  topicId: number | null;
  chatTitle: string | undefined;
  senderId: number | undefined;
  senderName: string;
  targetMessage: ProactiveWindowMessage;
  windowSnapshot: ProactiveWindowMessage[];
  settings: RuntimeSettings;
}

interface BotRuntime {
  agent: Agent;
  store: ChatThreadStore;
  downloader: ImageDownloader;
  audioDownloader: AudioDownloader;
  audioTranscriber: AudioTranscriber | undefined;
  voiceTranscriptCache: VoiceTranscriptLruCache;
  imagePrefixCache: ImagePromptPrefixCache;
  imagePrefetchSemaphore: ReturnType<typeof createSemaphore>;
  isStandardTelegramApi: boolean;
  botToken: string;
  options: CreateBotOptions;
  withThreadLock: ThreadLockRunner;
  trackTask: (promise: Promise<void>) => Promise<void>;
  backgroundCompaction: BackgroundCompactionCoordinator;
  mediaGroupBuffer: MediaGroupBuffer<BufferedMediaGroupItem>;
  proactiveWindowBuffer: ProactiveWindowBuffer;
  inFlightProactiveEvaluations: number;
  inFlightProactiveThreads: Set<string>;
  pendingProactiveEvaluations: Map<string, PendingProactiveEvaluation>;
  maxConcurrentProactiveEvals: number;
  threadCoordinator: ThreadSteeringCoordinator<ThreadQueueItem>;
  shouldDetachUpdates: () => boolean;
}

function getEffectiveAudioSettings(options: CreateBotOptions): {
  audioEnabled: boolean;
  transcriptionModel: string;
  passiveAudioLookbackCount: number;
  maxAudioBytes: number;
  maxAudioDurationSec: number;
  maxAudioPerTrigger: number;
  maxTotalAudioDurationPerTriggerSec: number;
  passiveAudioLookbackWindowMs: number;
} {
  const live = options.settingsStore?.get();
  return {
    audioEnabled: live?.audioEnabled ?? true,
    transcriptionModel: live?.transcriptionModel ?? DEFAULT_TRANSCRIPTION_MODEL,
    passiveAudioLookbackCount:
      live?.passiveAudioLookbackCount ?? DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT,
    maxAudioBytes: options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES,
    maxAudioDurationSec:
      options.maxAudioDurationSec ?? DEFAULT_MAX_AUDIO_DURATION_SEC,
    maxAudioPerTrigger:
      options.maxAudioPerTrigger ?? DEFAULT_MAX_AUDIO_PER_TRIGGER,
    maxTotalAudioDurationPerTriggerSec:
      options.maxTotalAudioDurationPerTriggerSec ??
      DEFAULT_MAX_TOTAL_AUDIO_DURATION_PER_TRIGGER_SEC,
    passiveAudioLookbackWindowMs:
      options.passiveAudioLookbackWindowMs ??
      DEFAULT_PASSIVE_AUDIO_LOOKBACK_WINDOW_MS,
  };
}

function getEffectiveMediaSettings(options: CreateBotOptions): {
  imagesEnabled: boolean;
  imageDetail: AgentImageDetail | undefined;
  maxImageBytes: number | undefined;
  maxPhotoDimension: number | undefined;
  maxImagesPerRequest: number | undefined;
  maxTotalImageBytesPerRequest: number | undefined;
} {
  const live = options.settingsStore?.get();
  if (!live) {
    return {
      imagesEnabled: true,
      imageDetail: undefined,
      maxImageBytes: options.maxImageBytes,
      maxPhotoDimension: undefined,
      maxImagesPerRequest: options.maxImagesPerRequest,
      maxTotalImageBytesPerRequest: options.maxTotalImageBytesPerRequest,
    };
  }
  return {
    imagesEnabled: live.imagesEnabled,
    imageDetail: live.imageDetail,
    maxImageBytes: live.maxImageBytes,
    maxPhotoDimension: live.maxPhotoDimension,
    maxImagesPerRequest: live.maxImagesPerRequest,
    maxTotalImageBytesPerRequest: live.maxTotalImageBytesPerRequest,
  };
}

function isChatIngestAllowed(
  options: CreateBotOptions,
  message: Pick<Message, "chat">,
): boolean {
  return isChatAllowed(
    options.settingsStore?.get().allowedChatIds,
    message.chat.id,
  );
}

function isMessageReplyAllowed(
  options: CreateBotOptions,
  message: Message,
): boolean {
  return isReplyAllowed(options.settingsStore?.get(), message);
}

function areRepliesEnabled(options: CreateBotOptions): boolean {
  return options.settingsStore?.get().repliesEnabled ?? true;
}

function getChatTitle(chat: Message["chat"]): string | undefined {
  return "title" in chat && typeof chat.title === "string"
    ? chat.title
    : undefined;
}

function isPrivateAdminCommand(text: string): boolean {
  const trimmed = text.trim();
  const firstToken = trimmed.split(/\s+/, 1)[0]?.toLowerCase();
  if (!firstToken) {
    return false;
  }
  const command = firstToken.split("@", 1)[0];
  return command === "/admin" || command === "/start";
}

export const EMPTY_RESPONSE_MESSAGE =
  "I couldn't generate a response. Please try again.";
export const ERROR_MESSAGE =
  "Something went wrong while generating a response. Please try again.";

function isGroupChat(chatType: string): boolean {
  return chatType === "group" || chatType === "supergroup";
}

function getMessageText(
  message: Pick<Message, "text" | "caption" | "rich_message">,
): string {
  return (
    message.text ??
    message.caption ??
    extractRichMessageText(message.rich_message)
  );
}

function formatSenderName(
  from?: {
    first_name?: string | undefined;
    last_name?: string | undefined;
    username?: string | undefined;
  },
  senderChat?: {
    title?: string | undefined;
    username?: string | undefined;
  },
): string {
  // Check sender_chat before from because Telegram populates synthetic placeholders
  // (e.g. "Channel", "Group") on `from` for anonymous/channel senders.
  const chatTitle = sanitizePromptLabel(senderChat?.title);
  if (chatTitle) {
    return chatTitle;
  }

  const chatUsername = sanitizePromptLabel(senderChat?.username, 99);
  if (chatUsername) {
    return `@${chatUsername}`;
  }

  const fullName = sanitizePromptLabel(
    [from?.first_name, from?.last_name].filter(Boolean).join(" "),
  );
  if (fullName) {
    return fullName;
  }

  const username = sanitizePromptLabel(from?.username, 99);
  if (username) {
    return `@${username}`;
  }

  return "User";
}

function getValidReplyTarget(
  message: Pick<Message, "reply_to_message">,
): NonNullable<Message["reply_to_message"]> | undefined {
  const replyTo = message.reply_to_message;
  return replyTo && replyTo.forum_topic_created === undefined
    ? replyTo
    : undefined;
}

function composeMessageBody(cues: readonly string[], text: string): string {
  if (cues.length === 0) {
    return text;
  }
  const trimmed = text.trim();
  return trimmed ? [...cues, trimmed].join(" ") : cues.join(" ");
}

const MAX_REPLY_EXCERPT_CHARS = 200;

function formatUtcDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

function formatOriginChatLabel(
  chat: MessageOriginChat["sender_chat"] | MessageOriginChannel["chat"],
): string {
  const title =
    "title" in chat && typeof chat.title === "string"
      ? sanitizePromptLabel(chat.title)
      : "";
  if (title) {
    return title;
  }
  const username =
    "username" in chat && typeof chat.username === "string"
      ? sanitizePromptLabel(chat.username, 99)
      : "";
  return username ? `@${username}` : "";
}

function formatMessageOrigin(origin: MessageOrigin): string {
  const date = formatUtcDate(origin.date);
  switch (origin.type) {
    case "user":
      return `${formatSenderName(origin.sender_user)}, ${date}`;
    case "hidden_user": {
      const name = sanitizePromptLabel(origin.sender_user_name);
      return name ? `${name} (hidden user), ${date}` : `hidden user, ${date}`;
    }
    case "chat": {
      const label = formatOriginChatLabel(origin.sender_chat);
      const base = label ? `chat ${label}` : "chat";
      const sig = sanitizePromptLabel(origin.author_signature);
      return sig ? `${base}, by ${sig}, ${date}` : `${base}, ${date}`;
    }
    case "channel": {
      const label = formatOriginChatLabel(origin.chat);
      const base = label ? `channel ${label}` : "channel";
      const sig = sanitizePromptLabel(origin.author_signature);
      return sig ? `${base}, by ${sig}, ${date}` : `${base}, ${date}`;
    }
  }
}

function isLinkedChannelAutoForward(
  message: Pick<
    Message,
    "is_automatic_forward" | "forward_origin" | "sender_chat"
  >,
): message is Pick<Message, "is_automatic_forward" | "sender_chat"> & {
  forward_origin: MessageOriginChannel;
} {
  return (
    message.is_automatic_forward === true &&
    message.forward_origin?.type === "channel" &&
    message.sender_chat?.id !== undefined &&
    message.sender_chat.id === message.forward_origin.chat.id
  );
}

function formatLinkedChannelAnnotation(origin: MessageOriginChannel): string {
  const sig = sanitizePromptLabel(origin.author_signature);
  const date = formatUtcDate(origin.date);
  return sig
    ? `linked channel post, by ${sig}, ${date}`
    : `linked channel post, ${date}`;
}

function formatViaBot(viaBot: NonNullable<Message["via_bot"]>): string {
  const username = sanitizePromptLabel(viaBot.username, 99);
  if (username) {
    return `via @${username}`;
  }
  const displayName = sanitizePromptLabel(
    [viaBot.first_name, viaBot.last_name].filter(Boolean).join(" "),
  );
  return `via ${displayName || "bot"}`;
}

function getQuoteText(quote: Message["quote"]): string {
  if (!quote) {
    return "";
  }
  const plain = quote.text?.trim();
  if (plain) {
    return plain;
  }
  return extractRichTextsText(quote.rich_texts).trim();
}

function formatReplyExcerpt(
  message: Message,
  replyTo: NonNullable<Message["reply_to_message"]>,
): string {
  const rawSource =
    (!message.external_reply ? getQuoteText(message.quote) : "") ||
    getMessageText(replyTo);
  return sanitizePromptQuote(rawSource, MAX_REPLY_EXCERPT_CHARS);
}

function formatIncomingContent(
  message: Message,
  text: string,
  senderName: string,
  botInfo: BotIdentity,
  options?: {
    isEdited?: boolean | undefined;
    trailingColonWhenEmpty?: boolean | undefined;
  },
): string {
  const annotations: string[] = [];

  if (options?.isEdited) {
    annotations.push("edited");
  }

  if (message.forward_origin) {
    if (isLinkedChannelAutoForward(message)) {
      annotations.push(formatLinkedChannelAnnotation(message.forward_origin));
    } else {
      annotations.push(
        `forwarded from ${formatMessageOrigin(message.forward_origin)}`,
      );
    }
  }

  if (message.via_bot) {
    annotations.push(formatViaBot(message.via_bot));
  }

  const replyTo = getValidReplyTarget(message);
  if (replyTo) {
    const replyBaseName =
      replyTo.from?.id === botInfo.id
        ? botInfo.username
          ? `@${sanitizePromptLabel(botInfo.username, 99)}`
          : "you"
        : formatSenderName(replyTo.from, replyTo.sender_chat);
    let replyTargetName = replyBaseName;
    if (replyTo.forward_origin) {
      if (isLinkedChannelAutoForward(replyTo)) {
        replyTargetName = `${replyBaseName} (${formatLinkedChannelAnnotation(replyTo.forward_origin)})`;
      } else {
        replyTargetName = `${replyBaseName} (forwarded from ${formatMessageOrigin(replyTo.forward_origin)})`;
      }
    }
    const excerpt = formatReplyExcerpt(message, replyTo);
    const replyLabel = excerpt
      ? `${replyTargetName}: "${excerpt}"`
      : replyTo.voice
        ? `${replyTargetName} [voice ${formatVoiceDuration(replyTo.voice.duration)}]`
        : replyTargetName;
    annotations.push(`reply to ${replyLabel}`);
  }

  if (message.external_reply) {
    const extOrigin = formatMessageOrigin(message.external_reply.origin);
    const extQuote = sanitizePromptQuote(
      getQuoteText(message.quote),
      MAX_REPLY_EXCERPT_CHARS,
    );
    const extLabel = extQuote ? `${extOrigin}: "${extQuote}"` : extOrigin;
    annotations.push(`external reply to ${extLabel}`);
  }

  const prefix =
    annotations.length > 0
      ? `${senderName} (${annotations.join("; ")})`
      : senderName;
  if (text) {
    return `${prefix}: ${text}`;
  }
  return options?.trailingColonWhenEmpty ? `${prefix}:` : prefix;
}

function formatMediaCues(
  media: ExtractedMediaResult,
  albumProgress?: { index: number; total: number },
): string[] {
  const cues: string[] = [];
  const counter =
    albumProgress && albumProgress.total > 1
      ? ` ${albumProgress.index}/${albumProgress.total}`
      : "";

  for (const attachment of media.attachments) {
    switch (attachment.kind) {
      case "photo": {
        const label = attachment.hasSpoiler ? "spoiler photo" : "photo";
        cues.push(`[${label}${counter}]`);
        break;
      }
      case "document": {
        const prefix = attachment.hasSpoiler ? "spoiler image" : "image";
        const fileName = sanitizePromptLabel(attachment.fileName);
        cues.push(
          fileName
            ? `[${prefix}${counter}: ${fileName}]`
            : `[${prefix}${counter}]`,
        );
        break;
      }
      case "sticker": {
        cues.push("[sticker]");
        break;
      }
      case "document_thumbnail": {
        // Represented by `media.placeholders` (e.g. `[image: name (preview)]`).
        break;
      }
    }
  }

  cues.push(...media.placeholders);
  return cues;
}

function formatReferencedMediaCues(
  prefix: "replied" | "external replied",
  media: ExtractedMediaResult,
): { cues: string[]; attachments: ExtractedImageAttachment[] } {
  const cues: string[] = [];

  for (const attachment of media.attachments) {
    switch (attachment.kind) {
      case "photo":
        cues.push(`[${prefix} photo]`);
        break;
      case "sticker":
        cues.push(`[${prefix} sticker]`);
        break;
      case "document": {
        const fileName = sanitizePromptLabel(attachment.fileName);
        cues.push(
          fileName ? `[${prefix} image: ${fileName}]` : `[${prefix} image]`,
        );
        break;
      }
      case "document_thumbnail": {
        const fileName = sanitizePromptLabel(attachment.fileName);
        cues.push(
          fileName
            ? `[${prefix} image: ${fileName} (preview)]`
            : `[${prefix} image (preview)]`,
        );
        break;
      }
    }
  }

  if (media.attachments.length === 0) {
    cues.push(...media.placeholders);
  }

  return { cues, attachments: media.attachments };
}

function tagAttachments(
  attachments: readonly ExtractedImageAttachment[],
  sourceRole: AttachmentSourceRole,
  originTelegramMessageId: number | undefined,
): ExtractedImageAttachment[] {
  return attachments.map((attachment) => ({
    ...attachment,
    sourceRole,
    originTelegramMessageId,
  }));
}

function isBotTriggered(
  message: Message,
  text: string,
  entities: readonly MessageEntity[],
  botInfo: BotIdentity,
): boolean {
  if (message.forward_origin !== undefined) {
    return false;
  }
  const lowerBotHandle = botInfo.username
    ? `@${botInfo.username.toLowerCase()}`
    : null;

  const mentioned = entities.some((entity) => {
    if (entity.type === "text_mention") {
      return entity.user.id === botInfo.id;
    }
    if (!lowerBotHandle) {
      return false;
    }

    const entityText = text
      .slice(entity.offset, entity.offset + entity.length)
      .toLowerCase();
    if (entity.type === "mention") {
      return entityText === lowerBotHandle;
    }
    if (entity.type === "bot_command") {
      return entityText.endsWith(lowerBotHandle);
    }
    return false;
  });

  if (mentioned) {
    return true;
  }

  const replyTo = getValidReplyTarget(message);
  return replyTo !== undefined && replyTo.from?.id === botInfo.id;
}

function createTaskTracker(): {
  trackTask: (promise: Promise<void>) => Promise<void>;
  hasActiveTasks: () => boolean;
  drainActiveTasks: () => Promise<void>;
} {
  const activeTasks = new Set<Promise<void>>();

  return {
    trackTask(promise: Promise<void>): Promise<void> {
      const settled = promise.catch(() => {});
      activeTasks.add(settled);
      void settled.finally(() => {
        activeTasks.delete(settled);
      });
      return promise;
    },
    hasActiveTasks(): boolean {
      return activeTasks.size > 0;
    },
    async drainActiveTasks(): Promise<void> {
      while (activeTasks.size > 0) {
        await Promise.all(activeTasks);
      }
    },
  };
}

export function createThreadLockRunner(): ThreadLockRunner {
  const threadLocks = new Map<string, Promise<void>>();

  return async (threadKey: string, fn: () => Promise<void>): Promise<void> => {
    const previous = threadLocks.get(threadKey) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    const settled = current.catch(() => {});
    threadLocks.set(threadKey, settled);

    try {
      await current;
    } finally {
      if (threadLocks.get(threadKey) === settled) {
        threadLocks.delete(threadKey);
      }
    }
  };
}

export async function ensureOwnerAdminMenu(
  bot: Bot,
  admin: BotAdminOptions,
): Promise<boolean> {
  try {
    await bot.api.setChatMenuButton({
      chat_id: admin.ownerId,
      menu_button: {
        type: "web_app",
        text: "Admin",
        web_app: { url: admin.webAppUrl },
      },
    });
    await bot.api.setMyCommands(
      [{ command: "admin", description: "Open Vesper Agent admin panel" }],
      { scope: { type: "chat", chat_id: admin.ownerId } },
    );
    return true;
  } catch (error) {
    console.warn(
      "Could not configure owner chat menu button yet (owner may need to message the bot first):",
      error,
    );
    return false;
  }
}

export async function ensureGroupBotSettings(bot: Bot): Promise<{
  botInfo: BotFullInfo;
  updated: boolean;
}> {
  const initial = await bot.api.getMe();
  if (initial.can_join_groups && initial.can_read_all_group_messages) {
    return { botInfo: initial, updated: false };
  }

  await bot.api.setMySettings({
    can_join_groups: true,
    can_read_all_group_messages: true,
  });

  const botInfo = await bot.api.getMe();
  return { botInfo, updated: true };
}

function isRichMessageRejectionError(error: unknown): error is GrammyError {
  return error instanceof GrammyError && error.error_code === 400;
}

async function sendPlainTextChunks(
  ctx: Context,
  chunks: readonly string[],
  replyOptions: Parameters<Context["reply"]>[1],
  firstSentMessage:
    Message.RichMessageMessage | Message.TextMessage | undefined,
): Promise<Message.RichMessageMessage | Message.TextMessage | undefined> {
  let first = firstSentMessage;
  for (const chunk of chunks) {
    const sent = await ctx.reply(
      chunk,
      first === undefined ? replyOptions : undefined,
    );
    first ??= sent;
  }
  return first;
}

const OVERDUE_REMINDER_NOTE_THRESHOLD_MS = 2 * 60_000;

function formatUtcTimestamp(timestampMs: number): string {
  return new Date(timestampMs).toISOString().replace("T", " ").slice(0, 16);
}

function formatReminderMarkdown(
  reminder: StoredReminder,
  nowMs: number,
): string {
  const trimmedCreator = sanitizePromptLabel(reminder.createdByName);
  const header = trimmedCreator
    ? `**Reminder** (from ${trimmedCreator})`
    : "**Reminder**";
  const parts = [header, reminder.message.trim()];
  if (nowMs - reminder.dueAt > OVERDUE_REMINDER_NOTE_THRESHOLD_MS) {
    parts.push(`_(scheduled for ${formatUtcTimestamp(reminder.dueAt)} UTC)_`);
  }
  return parts.join("\n\n");
}

async function sendReminderPlainChunks(
  api: Bot["api"],
  chatId: number,
  chunks: readonly string[],
  firstChunkOptions: Parameters<Bot["api"]["sendMessage"]>[2],
  followUpChunkOptions: Parameters<Bot["api"]["sendMessage"]>[2],
  firstSentMessage:
    Message.RichMessageMessage | Message.TextMessage | undefined,
): Promise<Message.RichMessageMessage | Message.TextMessage | undefined> {
  let first = firstSentMessage;
  for (const chunk of chunks) {
    const sent = await api.sendMessage(
      chatId,
      chunk,
      first === undefined ? firstChunkOptions : followUpChunkOptions,
    );
    first ??= sent;
  }
  return first;
}

async function deliverReminderToThread(
  runtime: Pick<
    BotRuntime,
    | "store"
    | "voiceTranscriptCache"
    | "options"
    | "withThreadLock"
    | "trackTask"
    | "proactiveWindowBuffer"
  >,
  api: Bot["api"],
  reminder: StoredReminder,
  botId?: number | undefined,
): Promise<void> {
  await runtime.trackTask(
    runtime.withThreadLock(reminder.threadKey, async () => {
      const formatted = formatReminderMarkdown(reminder, Date.now());
      const followUpOptions: Parameters<Bot["api"]["sendMessage"]>[2] =
        reminder.topicId !== null
          ? { message_thread_id: reminder.topicId }
          : undefined;
      const firstChunkOptions: Parameters<Bot["api"]["sendMessage"]>[2] =
        reminder.topicId !== null || reminder.replyToMessageId !== null
          ? {
              ...(reminder.topicId !== null
                ? { message_thread_id: reminder.topicId }
                : {}),
              ...(reminder.replyToMessageId !== null
                ? {
                    reply_parameters: {
                      message_id: reminder.replyToMessageId,
                      allow_sending_without_reply: true,
                    },
                  }
                : {}),
            }
          : undefined;

      const richChunks = prepareRichMessageChunks(formatted);
      let firstSentMessage:
        Message.RichMessageMessage | Message.TextMessage | undefined;

      if (richChunks.length === 0) {
        const plainChunks = splitPlainTextMessage(formatted);
        if (plainChunks.length === 0) {
          return;
        }
        firstSentMessage = await sendReminderPlainChunks(
          api,
          reminder.chatId,
          plainChunks,
          firstChunkOptions,
          followUpOptions,
          firstSentMessage,
        );
      } else {
        for (const [index, chunk] of richChunks.entries()) {
          try {
            const sent = await api.sendRichMessage(
              reminder.chatId,
              { markdown: chunk },
              firstSentMessage === undefined
                ? firstChunkOptions
                : followUpOptions,
            );
            firstSentMessage ??= sent;
          } catch (error) {
            if (!isRichMessageRejectionError(error)) {
              throw error;
            }
            if (runtime.options.logger) {
              runtime.options.logger.warn("reminder_rich_message_fallback", {
                threadKey: reminder.threadKey,
                reminderId: reminder.id,
                chunkIndex: index,
                errorCode: error.error_code,
                description: error.description,
              });
            } else {
              console.warn(
                "Reminder rich message rejected, falling back to plain text:",
                {
                  threadKey: reminder.threadKey,
                  reminderId: reminder.id,
                  chunkIndex: index,
                  errorCode: error.error_code,
                  description: error.description,
                },
              );
            }
            const fallbackChunks = splitPlainTextMessage(chunk);
            firstSentMessage = await sendReminderPlainChunks(
              api,
              reminder.chatId,
              fallbackChunks.length > 0
                ? fallbackChunks
                : splitPlainTextMessage(formatted),
              firstChunkOptions,
              followUpOptions,
              firstSentMessage,
            );
          }
        }
      }

      const reminderEvent = runtime.store.appendEvent({
        threadKey: reminder.threadKey,
        kind: "assistant",
        role: "assistant",
        content: formatted,
        telegramMessageId:
          typeof firstSentMessage?.message_id === "number"
            ? firstSentMessage.message_id
            : undefined,
        replyToMessageId: reminder.replyToMessageId ?? undefined,
      });
      if (reminderEvent.inserted) {
        const epoch = runtime.store.getThreadEpoch(reminder.threadKey);
        ensureProactiveWindowHydrated(runtime, reminder.threadKey, epoch, {
          botId,
          excludeSeqs:
            reminderEvent.seq !== null
              ? new Set([reminderEvent.seq])
              : undefined,
          maxMessages: PROACTIVE_WINDOW_CONTEXT_LIMIT,
        });
        runtime.proactiveWindowBuffer.push(
          reminder.threadKey,
          {
            msgId:
              typeof firstSentMessage?.message_id === "number"
                ? firstSentMessage.message_id
                : -(reminderEvent.seq ?? Date.now()),
            ts:
              typeof firstSentMessage?.date === "number"
                ? firstSentMessage.date
                : Math.floor(Date.now() / 1000),
            senderId: botId !== undefined ? String(botId) : "bot",
            text: formatted,
            isBot: true,
            replyToId: reminder.replyToMessageId ?? null,
            replyToText: null,
            media: null,
            stickerEmoji: null,
            forwarded: false,
          },
          epoch,
        );
      }
    }),
  );
}

function resolveCachedVoiceTranscript(
  store: ChatThreadStore,
  cache: VoiceTranscriptLruCache,
  threadKey: string,
  epoch: number,
  fileUniqueId: string,
): string | null {
  const fromCache = cache.get(threadKey, epoch, fileUniqueId);
  if (fromCache !== undefined) {
    return fromCache;
  }
  const fromDb = store.findCachedTranscriptInThread(threadKey, fileUniqueId);
  if (fromDb !== null) {
    cache.set(threadKey, epoch, fileUniqueId, fromDb);
    return fromDb;
  }
  return null;
}

function buildVoiceInput(
  store: ChatThreadStore,
  cache: VoiceTranscriptLruCache,
  threadKey: string,
  epoch: number,
  voice: ExtractedVoiceMetadata,
  sourceRole: AttachmentSourceRole,
  originTelegramMessageId: number | undefined,
): AppendChatVoiceInput {
  const cached = resolveCachedVoiceTranscript(
    store,
    cache,
    threadKey,
    epoch,
    voice.fileUniqueId,
  );
  return {
    fileId: voice.fileId,
    fileUniqueId: voice.fileUniqueId,
    duration: voice.duration,
    fileSize: voice.fileSize,
    mimeType: voice.mimeType,
    sourceRole,
    originTelegramMessageId,
    ...(cached !== null
      ? { transcriptStatus: "done" as const, transcriptText: cached }
      : { transcriptStatus: "pending" as const }),
  };
}

function isVoiceEligibleForTranscription(voice: StoredVoice): boolean {
  return (
    voice.transcriptStatus === "pending" ||
    (voice.transcriptStatus === "failed_transient" &&
      voice.transcriptAttempts < MAX_VOICE_TRANSIENT_ATTEMPTS)
  );
}

async function resolveVoicesForTrigger(
  runtime: Pick<
    BotRuntime,
    | "store"
    | "audioDownloader"
    | "audioTranscriber"
    | "voiceTranscriptCache"
    | "proactiveWindowBuffer"
    | "isStandardTelegramApi"
    | "options"
  >,
  params: {
    threadKey: string;
    triggerEventSeq?: number | undefined;
    triggerEventSeqs?: ReadonlySet<number> | undefined;
    triggerReplyToMessageId?: number | undefined;
    triggerReplyToMessageIds?: ReadonlySet<number> | undefined;
    triggerCreatedAtMs?: number | undefined;
    deferredVoiceReplies?: readonly PendingDeferredVoiceReply[] | undefined;
    resolvedDeferredVoices?: ReadonlyMap<number, StoredVoice> | undefined;
    includePassiveLookback?: boolean | undefined;
    now?: (() => number) | undefined;
  },
): Promise<VoiceResolutionStats> {
  const nowFn = params.now ?? (() => performance.now());
  const startedAt = nowFn();
  let candidateCount = 0;
  let transcribedCount = 0;
  let cacheHitCount = 0;
  let failedCount = 0;
  const makeStats = (): VoiceResolutionStats => ({
    durationMs: Math.max(0, nowFn() - startedAt),
    candidateCount,
    transcribedCount,
    cacheHitCount,
    failedCount,
  });

  const {
    threadKey,
    triggerEventSeq,
    triggerEventSeqs,
    triggerReplyToMessageId,
    triggerReplyToMessageIds,
    deferredVoiceReplies,
    resolvedDeferredVoices,
  } = params;
  const epoch = runtime.store.getThreadEpoch(threadKey);

  // Re-attach any deferred replied-to voice if its original event was already evicted,
  // preserving snapshotted terminal statuses and avoiding duplicate attachments.
  if (deferredVoiceReplies && deferredVoiceReplies.length > 0) {
    reattachEvictedDeferredMedia(
      runtime,
      threadKey,
      deferredVoiceReplies,
      resolvedDeferredVoices ?? new Map(),
      [],
      new Set(),
    );
  }

  const audioSettings = getEffectiveAudioSettings(runtime.options);
  const transcriber = runtime.audioTranscriber;
  if (!audioSettings.audioEnabled || !transcriber) {
    return makeStats();
  }

  const prioritized: StoredVoice[] = [];
  const seenVoiceIds = new Set<number>();
  const p2VoiceIds = new Set<number>();
  const addCandidate = (voice: StoredVoice | null | undefined): void => {
    if (!voice || seenVoiceIds.has(voice.id)) {
      return;
    }
    seenVoiceIds.add(voice.id);
    if (isVoiceEligibleForTranscription(voice)) {
      prioritized.push(voice);
    }
  };
  const addP2Candidate = (voice: StoredVoice | null | undefined): void => {
    if (voice) {
      p2VoiceIds.add(voice.id);
    }
    addCandidate(voice);
  };

  // P1: Triggering event's own primary voice(s) across all triggering album/message seqs.
  const effectiveTriggerSeqs: number[] = [];
  const seenTriggerSeqs = new Set<number>();
  if (triggerEventSeqs) {
    for (const seq of triggerEventSeqs) {
      if (!seenTriggerSeqs.has(seq)) {
        seenTriggerSeqs.add(seq);
        effectiveTriggerSeqs.push(seq);
      }
    }
  }
  if (triggerEventSeq !== undefined && !seenTriggerSeqs.has(triggerEventSeq)) {
    seenTriggerSeqs.add(triggerEventSeq);
    effectiveTriggerSeqs.push(triggerEventSeq);
  }
  const triggerVoices = effectiveTriggerSeqs.flatMap((seq) =>
    runtime.store.getVoicesForEventSeq(seq),
  );
  for (const voice of triggerVoices) {
    if (voice.sourceRole === "primary") {
      addCandidate(voice);
    }
  }

  // P2: Replied-to voice (reply/external_reply attached on trigger event(s), or active primary on replied message).
  for (const voice of triggerVoices) {
    if (voice.sourceRole === "reply" || voice.sourceRole === "external_reply") {
      addP2Candidate(voice);
    }
  }
  if (triggerReplyToMessageId !== undefined) {
    addP2Candidate(
      runtime.store.getActivePrimaryVoiceForMessage(
        threadKey,
        triggerReplyToMessageId,
      ),
    );
  }
  if (triggerReplyToMessageIds && triggerReplyToMessageIds.size > 0) {
    for (const replyId of triggerReplyToMessageIds) {
      addP2Candidate(
        runtime.store.getActivePrimaryVoiceForMessage(threadKey, replyId),
      );
    }
  }
  if (deferredVoiceReplies && deferredVoiceReplies.length > 0) {
    for (const deferred of deferredVoiceReplies) {
      addP2Candidate(
        runtime.store.getActivePrimaryVoiceForMessage(
          threadKey,
          deferred.replyToMessageId,
        ),
      );
    }
  }

  // P3: Recent passive voices within the lookback window (newest first).
  if (
    params.includePassiveLookback !== false &&
    audioSettings.passiveAudioLookbackCount > 0
  ) {
    const triggerCreatedAtMs = params.triggerCreatedAtMs ?? Date.now();
    const cutoffMs =
      triggerCreatedAtMs - audioSettings.passiveAudioLookbackWindowMs;
    const activeVoices = runtime.store.getActiveVoicesForThread(threadKey);
    const passiveCandidates = activeVoices
      .filter(
        (voice) =>
          !seenVoiceIds.has(voice.id) &&
          voice.eventCreatedAt >= cutoffMs &&
          isVoiceEligibleForTranscription(voice),
      )
      .toSorted((a, b) => b.eventSeq - a.eventSeq || b.id - a.id)
      .slice(0, audioSettings.passiveAudioLookbackCount);
    for (const voice of passiveCandidates) {
      addCandidate(voice);
    }
  }

  candidateCount = prioritized.length;
  if (prioritized.length === 0) {
    return makeStats();
  }

  const lastAssistantSeq = runtime.store.getLastAssistantSeqInEpoch(threadKey);
  const tailTriggerSeq = effectiveTriggerSeqs.at(-1);
  const attachedTailUniqueIds = new Set<string>(
    triggerVoices.map((voice) => voice.fileUniqueId),
  );
  const applyVoiceUpdate = (
    voice: StoredVoice,
    update: UpdateVoiceTranscriptionInput,
  ): void => {
    const isInPriorPrefix =
      lastAssistantSeq !== null && voice.eventSeq < lastAssistantSeq;
    runtime.store.updateVoiceTranscription(
      voice.id,
      isInPriorPrefix
        ? { ...update, preserveRenderedPrefixForEpoch: epoch }
        : update,
    );
    const sanitizedText = update.transcriptText
      ? sanitizeVoiceTranscript(update.transcriptText)
      : "";
    if (
      update.transcriptStatus === "done" &&
      sanitizedText.length > 0 &&
      voice.sourceRole === "primary" &&
      voice.telegramMessageId !== undefined
    ) {
      runtime.proactiveWindowBuffer.mergeVoiceTranscript(
        threadKey,
        voice.telegramMessageId,
        sanitizedText,
        epoch,
      );
    }
    if (
      isInPriorPrefix &&
      update.transcriptStatus === "done" &&
      sanitizedText.length > 0 &&
      tailTriggerSeq !== undefined &&
      !attachedTailUniqueIds.has(voice.fileUniqueId)
    ) {
      const isExplicitReply = p2VoiceIds.has(voice.id);
      runtime.store.attachVoicesToEvent(tailTriggerSeq, [
        {
          fileId: voice.fileId,
          fileUniqueId: voice.fileUniqueId,
          duration: voice.duration,
          fileSize: voice.fileSize,
          mimeType: voice.mimeType,
          sourceRole: "reply",
          originTelegramMessageId:
            voice.telegramMessageId ?? voice.originTelegramMessageId,
          transcriptStatus: "done",
          transcriptText: update.transcriptText,
          ...(isExplicitReply
            ? {}
            : {
                prefixRenderedLine: `[earlier voice ${formatVoiceDuration(voice.duration)}]: ${sanitizedText}`,
                prefixRenderedEpoch: epoch,
              }),
        },
      ]);
      attachedTailUniqueIds.add(voice.fileUniqueId);
    }
  };

  const effectiveMaxBytes = runtime.isStandardTelegramApi
    ? Math.min(
        audioSettings.maxAudioBytes,
        TELEGRAM_STANDARD_API_MAX_FILE_BYTES,
      )
    : audioSettings.maxAudioBytes;

  interface TranscriptionBatchJob {
    fileUniqueId: string;
    primary: StoredVoice;
    voices: StoredVoice[];
  }

  const jobs: TranscriptionBatchJob[] = [];
  const jobsByUniqueId = new Map<string, TranscriptionBatchJob>();
  let totalDurationSec = 0;

  for (const voice of prioritized) {
    if (voice.duration > audioSettings.maxAudioDurationSec) {
      applyVoiceUpdate(voice, {
        transcriptStatus: "skipped",
        transcriptText: null,
        transcriptError: "too_long",
      });
      continue;
    }

    if (voice.fileSize !== undefined && voice.fileSize > effectiveMaxBytes) {
      applyVoiceUpdate(voice, {
        transcriptStatus: "skipped",
        transcriptText: null,
        transcriptError: "too_large",
      });
      continue;
    }

    const cached = resolveCachedVoiceTranscript(
      runtime.store,
      runtime.voiceTranscriptCache,
      threadKey,
      epoch,
      voice.fileUniqueId,
    );
    if (cached !== null) {
      cacheHitCount += 1;
      applyVoiceUpdate(voice, {
        transcriptStatus: "done",
        transcriptText: cached,
        transcriptError: null,
      });
      continue;
    }

    const existingJob = jobsByUniqueId.get(voice.fileUniqueId);
    if (existingJob) {
      existingJob.voices.push(voice);
      continue;
    }

    if (jobs.length >= audioSettings.maxAudioPerTrigger) {
      continue;
    }
    if (
      totalDurationSec + voice.duration >
      audioSettings.maxTotalAudioDurationPerTriggerSec
    ) {
      continue;
    }

    totalDurationSec += voice.duration;
    const job: TranscriptionBatchJob = {
      fileUniqueId: voice.fileUniqueId,
      primary: voice,
      voices: [voice],
    };
    jobs.push(job);
    jobsByUniqueId.set(voice.fileUniqueId, job);
  }

  if (jobs.length === 0) {
    return makeStats();
  }

  const semaphore = createSemaphore(DEFAULT_AUDIO_DOWNLOAD_CONCURRENCY);
  await Promise.all(
    jobs.map((job) =>
      semaphore.run(async () => {
        const download = await runtime.audioDownloader(job.primary);
        if (!download.ok) {
          if (download.kind !== "too_large") {
            failedCount += job.voices.length;
          }
          const status =
            download.kind === "too_large"
              ? "skipped"
              : download.kind === "permanent"
                ? "failed_permanent"
                : "failed_transient";
          for (const voice of job.voices) {
            applyVoiceUpdate(voice, {
              transcriptStatus: status,
              transcriptText: null,
              transcriptError: download.reason,
              incrementAttempts: true,
            });
          }
          return;
        }

        try {
          const result = await transcriber.transcribe({
            bytes: download.bytes,
            format: download.format,
            mimeType: download.mimeType,
            fileName: download.fileName,
            durationSec: job.primary.duration,
            model: audioSettings.transcriptionModel,
          });
          const sanitized = sanitizeVoiceTranscript(
            result.text,
            DEFAULT_MAX_TRANSCRIPT_CHARS,
          );
          if (sanitized.length === 0) {
            for (const voice of job.voices) {
              applyVoiceUpdate(voice, {
                transcriptStatus: "skipped",
                transcriptText: null,
                transcriptError: "no_speech",
                incrementAttempts: true,
              });
            }
          } else {
            transcribedCount += job.voices.length;
            runtime.voiceTranscriptCache.set(
              threadKey,
              epoch,
              job.fileUniqueId,
              sanitized,
            );
            for (const voice of job.voices) {
              applyVoiceUpdate(voice, {
                transcriptStatus: "done",
                transcriptText: sanitized,
                transcriptError: null,
                incrementAttempts: true,
              });
            }
          }
        } catch (error) {
          failedCount += job.voices.length;
          const kind =
            error instanceof AudioTranscriptionError ? error.kind : "transient";
          const safeError =
            error instanceof Error && error.message.trim().length > 0
              ? error.message.trim()
              : "transcription failed";
          if (runtime.options.logger) {
            runtime.options.logger.warn("voice_transcription_failed", {
              threadKey,
              fileUniqueId: job.fileUniqueId,
              kind,
              error: safeError,
            });
          } else {
            console.warn(
              `Voice transcription failed (${job.fileUniqueId}, ${kind}): ${safeError}`,
            );
          }
          for (const voice of job.voices) {
            applyVoiceUpdate(voice, {
              transcriptStatus:
                kind === "permanent" ? "failed_permanent" : "failed_transient",
              transcriptText: null,
              transcriptError: safeError,
              incrementAttempts: true,
            });
          }
        }
      }),
    ),
  );

  return makeStats();
}

const MAX_PRE_LLM_DRAIN_ROUNDS = 16;

interface IngestedTriggerInfo {
  ctx: Context;
  replyTargetMessageId: number;
  senderId: number | undefined;
  senderName: string;
  botUsername: string | undefined;
  rawTriggerText: string;
  triggerEventSeqs: number[];
  pinnedEventSeqs: number[];
  replyToMessageIds: number[];
  createdAtMs: number;
  deferredReplies: PendingDeferredReply[];
  deferredVoiceReplies: PendingDeferredVoiceReply[];
  karmaTone?: KarmaToneGuidance | undefined;
}

interface IngestedItemResult {
  insertedSeqs: number[];
  insertedAttachments?: AppendChatAttachmentInput[] | undefined;
  triggerInfo?: IngestedTriggerInfo | undefined;
}

interface UnpreparedBatchState {
  triggerEventSeqs: Set<number>;
  replyToMessageIds: Set<number>;
  deferredReplies: PendingDeferredReply[];
  deferredVoiceReplies: PendingDeferredVoiceReply[];
  createdAtMs: number;
  rawTriggerTexts: string[];
  karmaSenderId: number | undefined;
  karmaSenderName: string | undefined;
  karmaBotUsername: string | undefined;
  karmaExcludedSeqs: Set<number>;
}

function createEmptyUnpreparedBatch(): UnpreparedBatchState {
  return {
    triggerEventSeqs: new Set<number>(),
    replyToMessageIds: new Set<number>(),
    deferredReplies: [],
    deferredVoiceReplies: [],
    createdAtMs: 0,
    rawTriggerTexts: [],
    karmaSenderId: undefined,
    karmaSenderName: undefined,
    karmaBotUsername: undefined,
    karmaExcludedSeqs: new Set<number>(),
  };
}

function mergeUnpreparedBatch(
  target: UnpreparedBatchState,
  source: UnpreparedBatchState,
): void {
  for (const seq of source.triggerEventSeqs) {
    target.triggerEventSeqs.add(seq);
  }
  for (const replyId of source.replyToMessageIds) {
    target.replyToMessageIds.add(replyId);
  }
  target.deferredReplies.push(...source.deferredReplies);
  target.deferredVoiceReplies.push(...source.deferredVoiceReplies);
  target.createdAtMs = Math.max(target.createdAtMs, source.createdAtMs);
  target.rawTriggerTexts.push(...source.rawTriggerTexts);
  if (source.karmaSenderId !== undefined) {
    target.karmaSenderId = source.karmaSenderId;
  }
  if (source.karmaSenderName !== undefined) {
    target.karmaSenderName = source.karmaSenderName;
  }
  if (source.karmaBotUsername !== undefined) {
    target.karmaBotUsername = source.karmaBotUsername;
  }
  for (const seq of source.karmaExcludedSeqs) {
    target.karmaExcludedSeqs.add(seq);
  }
}

function scheduleBatchKarmaEvaluation(
  runtime: Pick<BotRuntime, "store" | "options" | "trackTask">,
  threadKey: string,
  batch: UnpreparedBatchState,
): void {
  if (
    batch.triggerEventSeqs.size === 0 ||
    batch.karmaSenderName === undefined
  ) {
    return;
  }
  const resolvedPrimaryTranscripts = Array.from(batch.triggerEventSeqs).flatMap(
    (seq) =>
      runtime.store
        .getVoicesForEventSeq(seq)
        .filter(
          (voice) =>
            voice.sourceRole === "primary" &&
            voice.transcriptStatus === "done" &&
            Boolean(voice.transcriptText?.trim()),
        )
        .map((voice) => voice.transcriptText!.trim()),
  );
  const effectiveTriggerMessage = [
    ...batch.rawTriggerTexts.map((t) => t.trim()),
    ...resolvedPrimaryTranscripts,
  ]
    .filter(Boolean)
    .join("\n");

  scheduleKarmaEvaluation(runtime, {
    threadKey,
    senderId: batch.karmaSenderId,
    senderName: batch.karmaSenderName,
    botUsername: batch.karmaBotUsername,
    triggerMessage: effectiveTriggerMessage,
    excludedSeqs: batch.karmaExcludedSeqs,
  });
}

function getExternalReplyDedupKey(
  ext: NonNullable<Message["external_reply"]>,
): string {
  const origin = ext.origin;
  let originIdentity: string;
  switch (origin.type) {
    case "user":
      originIdentity = `user:${origin.sender_user.id}:${origin.date}`;
      break;
    case "hidden_user":
      originIdentity = `hidden_user:${origin.sender_user_name}:${origin.date}`;
      break;
    case "chat":
      originIdentity = `chat:${origin.sender_chat.id}:${origin.author_signature ?? ""}:${origin.date}`;
      break;
    case "channel":
      originIdentity = `channel:${origin.chat.id}:${origin.message_id}:${origin.author_signature ?? ""}:${origin.date}`;
      break;
  }
  return `external:${originIdentity}:${ext.chat?.id ?? ""}:${ext.message_id ?? ""}`;
}

function collectReferencedAttachments(
  store: ChatThreadStore,
  mediaOptions: {
    maxImageBytes: number | undefined;
    maxPhotoDimension: number | undefined;
  },
  threadKey: string,
  message: Message,
  replyToMessageId: number | undefined,
  seenRefKeys?: Set<string>,
): {
  cues: string[];
  attachments: ExtractedImageAttachment[];
  deferredReply?: DeferredReplyAttachment | undefined;
} {
  const cues: string[] = [];
  const attachments: ExtractedImageAttachment[] = [];
  let deferredReply: DeferredReplyAttachment | undefined;

  const replyTo = getValidReplyTarget(message);
  if (replyTo && replyToMessageId !== undefined) {
    const refKey = `reply:${replyToMessageId}`;
    const alreadyAttachedInAlbum = seenRefKeys?.has(refKey) ?? false;
    if (!alreadyAttachedInAlbum) {
      const refMedia = extractReferencedImage(replyTo, mediaOptions);
      if (refMedia.attachments.length > 0 || refMedia.placeholders.length > 0) {
        if (store.hasActiveEventWithAttachments(threadKey, replyToMessageId)) {
          if (refMedia.attachments.length > 0) {
            seenRefKeys?.add(refKey);
            deferredReply = {
              replyToMessageId,
              attachments: tagAttachments(
                refMedia.attachments,
                "reply",
                replyToMessageId,
              ),
            };
          }
        } else {
          seenRefKeys?.add(refKey);
          const formatted = formatReferencedMediaCues("replied", refMedia);
          cues.push(...formatted.cues);
          attachments.push(
            ...tagAttachments(formatted.attachments, "reply", replyToMessageId),
          );
        }
      }
    }
  }

  if (message.external_reply) {
    const extKey = getExternalReplyDedupKey(message.external_reply);
    const alreadyAttachedInAlbum = seenRefKeys?.has(extKey) ?? false;
    if (!alreadyAttachedInAlbum) {
      const extMedia = extractReferencedImage(
        message.external_reply,
        mediaOptions,
      );
      if (extMedia.attachments.length > 0 || extMedia.placeholders.length > 0) {
        seenRefKeys?.add(extKey);
        const formatted = formatReferencedMediaCues(
          "external replied",
          extMedia,
        );
        cues.push(...formatted.cues);
        attachments.push(
          ...tagAttachments(
            formatted.attachments,
            "external_reply",
            message.external_reply.message_id,
          ),
        );
      }
    }
  }

  return { cues, attachments, deferredReply };
}

function collectReferencedVoices(
  store: ChatThreadStore,
  cache: VoiceTranscriptLruCache,
  threadKey: string,
  epoch: number,
  message: Message,
  replyToMessageId: number | undefined,
  seenRefKeys?: Set<string>,
): {
  voices: AppendChatVoiceInput[];
  deferredVoiceReply?: DeferredVoiceReply | undefined;
} {
  const voices: AppendChatVoiceInput[] = [];
  let deferredVoiceReply: DeferredVoiceReply | undefined;

  const replyTo = getValidReplyTarget(message);
  if (replyTo && replyToMessageId !== undefined) {
    const refKey = `voice_reply:${replyToMessageId}`;
    const alreadyAttachedInAlbum = seenRefKeys?.has(refKey) ?? false;
    if (!alreadyAttachedInAlbum) {
      const replyVoice = extractVoiceMetadata(replyTo);
      if (replyVoice) {
        seenRefKeys?.add(refKey);
        if (store.hasActiveEventWithVoice(threadKey, replyToMessageId)) {
          deferredVoiceReply = {
            replyToMessageId,
            voice: replyVoice,
          };
        } else {
          voices.push(
            buildVoiceInput(
              store,
              cache,
              threadKey,
              epoch,
              replyVoice,
              "reply",
              replyToMessageId,
            ),
          );
        }
      }
    }
  }

  if (message.external_reply) {
    const extKey = `voice_${getExternalReplyDedupKey(message.external_reply)}`;
    const alreadyAttachedInAlbum = seenRefKeys?.has(extKey) ?? false;
    if (!alreadyAttachedInAlbum) {
      const extVoice = extractVoiceMetadata(message.external_reply);
      if (extVoice) {
        seenRefKeys?.add(extKey);
        voices.push(
          buildVoiceInput(
            store,
            cache,
            threadKey,
            epoch,
            extVoice,
            "external_reply",
            message.external_reply.message_id,
          ),
        );
      }
    }
  }

  return { voices, deferredVoiceReply };
}

function classifyThreadQueueItem(
  runtime: Pick<BotRuntime, "options">,
  threadKey: string,
  item: ThreadQueueItem,
): TriggerClassification {
  if (item.kind === "edit" || item.kind === "late_media_group") {
    return { kind: "passive" };
  }

  if (!areRepliesEnabled(runtime.options)) {
    return { kind: "passive" };
  }

  if (item.kind === "message") {
    if (
      !item.triggered ||
      !isChatIngestAllowed(runtime.options, item.message) ||
      !isMessageReplyAllowed(runtime.options, item.message)
    ) {
      return { kind: "passive" };
    }
    const senderId = resolveVerifiedSenderUserId(item.message);
    const karmaGate = evaluateKarmaGate(runtime, {
      threadKey,
      senderId,
      senderName: item.senderName,
      silent: true,
    });
    if (!karmaGate.allowed) {
      return { kind: "passive" };
    }
    return { kind: "trigger", senderId };
  }

  const allowedItems = item.items.filter((entry) =>
    isChatIngestAllowed(runtime.options, entry.message),
  );
  if (allowedItems.length === 0) {
    return { kind: "passive" };
  }
  const triggeringItem = allowedItems.find(
    (entry) =>
      entry.triggered && isMessageReplyAllowed(runtime.options, entry.message),
  );
  if (!triggeringItem) {
    return { kind: "passive" };
  }
  const senderId = resolveVerifiedSenderUserId(triggeringItem.message);
  const karmaGate = evaluateKarmaGate(runtime, {
    threadKey,
    senderId,
    senderName: triggeringItem.senderName,
    silent: true,
  });
  if (!karmaGate.allowed) {
    return { kind: "passive" };
  }
  return { kind: "trigger", senderId };
}

function detectProactiveMediaKind(message: Message): string | null {
  if (message.photo && message.photo.length > 0) {
    return "photo";
  }
  if ("live_photo" in message && message.live_photo) {
    return "photo";
  }
  if (message.sticker) {
    return "sticker";
  }
  if (message.voice) {
    return "voice_message";
  }
  if (message.animation) {
    return "animation";
  }
  if (message.video_note) {
    return "video_message";
  }
  if (message.video) {
    return "video_file";
  }
  if (message.audio) {
    return "audio_file";
  }
  if (message.document) {
    return "file";
  }
  if (message.poll) {
    return "poll";
  }
  if (message.location) {
    return "location";
  }
  return null;
}

function resolveCachedVoiceTranscriptForMessage(
  runtime: Pick<BotRuntime, "store" | "voiceTranscriptCache">,
  threadKey: string,
  epoch: number,
  message: Message | undefined,
  preExtractedVoice?: ExtractedVoiceMetadata | null | undefined,
): string | null {
  const voice =
    preExtractedVoice !== undefined
      ? preExtractedVoice
      : message
        ? extractVoiceMetadata(message)
        : null;
  if (!voice) {
    return null;
  }
  return resolveCachedVoiceTranscript(
    runtime.store,
    runtime.voiceTranscriptCache,
    threadKey,
    epoch,
    voice.fileUniqueId,
  );
}

function ensureProactiveWindowHydrated(
  runtime: Pick<
    BotRuntime,
    "store" | "voiceTranscriptCache" | "proactiveWindowBuffer" | "options"
  >,
  threadKey: string,
  epoch: number,
  options?: {
    botId?: number | undefined;
    excludeSeqs?: ReadonlySet<number> | undefined;
    maxMessages?: number | undefined;
  },
): void {
  if (
    !runtime.options.proactiveTriggerClient ||
    runtime.proactiveWindowBuffer.hasThread(threadKey, epoch)
  ) {
    return;
  }
  const { epoch: storedEpoch, events } =
    runtime.store.getRecentWindowEvents(threadKey);
  if (storedEpoch !== epoch) {
    return;
  }
  const filteredEvents = options?.excludeSeqs
    ? events.filter((event) => !options.excludeSeqs!.has(event.seq))
    : events;
  const hydrated = buildHydratedProactiveWindowMessages(filteredEvents, {
    botId: options?.botId,
    maxMessages: options?.maxMessages,
    resolveCachedVoiceTranscript: (fileUniqueId) =>
      resolveCachedVoiceTranscript(
        runtime.store,
        runtime.voiceTranscriptCache,
        threadKey,
        epoch,
        fileUniqueId,
      ),
  });
  runtime.proactiveWindowBuffer.hydrate(threadKey, hydrated, epoch);
}

function toProactiveWindowMessage(
  message: Message,
  text: string,
  senderName: string,
  options?: {
    voiceTranscript?: string | null | undefined;
    replyToVoiceTranscript?: string | null | undefined;
  },
): ProactiveWindowMessage {
  const verifiedUserId = resolveVerifiedSenderUserId(message);
  const senderId =
    verifiedUserId !== undefined
      ? String(verifiedUserId)
      : message.sender_chat?.id !== undefined
        ? String(message.sender_chat.id)
        : senderName;
  const replyTo = getValidReplyTarget(message);
  const replyToTextRaw = mergeTextWithVoiceTranscript(
    replyTo ? getMessageText(replyTo).trim() : "",
    options?.replyToVoiceTranscript,
  ).trim();
  const effectiveText = mergeTextWithVoiceTranscript(
    text,
    options?.voiceTranscript,
  );
  return {
    msgId: message.message_id,
    ts: message.date,
    senderId,
    text: effectiveText,
    isBot: message.sender_chat === undefined && Boolean(message.from?.is_bot),
    replyToId: replyTo?.message_id ?? null,
    replyToText: replyToTextRaw.length > 0 ? replyToTextRaw : null,
    media: detectProactiveMediaKind(message),
    stickerEmoji: message.sticker?.emoji ?? null,
    forwarded: message.forward_origin !== undefined,
  };
}

async function runProactiveShadowEvaluation(
  runtime: Pick<BotRuntime, "options" | "botToken">,
  params: {
    threadKey: string;
    chatId: number;
    topicId: number | null;
    chatTitle: string | undefined;
    senderId: number | undefined;
    senderName: string;
    targetMessage: ProactiveWindowMessage;
    windowSnapshot: ProactiveWindowMessage[];
    settings: RuntimeSettings;
  },
): Promise<void> {
  const client = runtime.options.proactiveTriggerClient;
  const proactiveStore = runtime.options.proactiveStore;
  if (!client || !proactiveStore) {
    return;
  }

  const thresholds: ProactiveThresholds = {
    react: params.settings.proactiveReactThreshold / 100,
    reply_world: params.settings.proactiveWorldThreshold / 100,
    reply_memory: params.settings.proactiveMemoryThreshold / 100,
    reply_social: params.settings.proactiveSocialThreshold / 100,
  };
  const enabledFlags: Record<ProactiveActiveAction, boolean> = {
    react: params.settings.proactiveReactEnabled,
    reply_world: params.settings.proactiveWorldEnabled,
    reply_memory: params.settings.proactiveMemoryEnabled,
    reply_social: params.settings.proactiveSocialEnabled,
  };

  try {
    const result = await client.predict(params.windowSnapshot, thresholds);
    const effectiveAction = result.skippedReason
      ? "silent"
      : selectProactiveAction(result.probabilities, thresholds, enabledFlags);
    const outcome = result.skippedReason
      ? "skipped"
      : effectiveAction === "silent"
        ? "silent"
        : "shadow";

    if (outcome === "shadow" || params.settings.proactiveLogSilent) {
      proactiveStore.record({
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        chatTitle: params.chatTitle ?? null,
        telegramMessageId: params.targetMessage.msgId,
        senderId: params.senderId ?? null,
        senderName: params.senderName,
        messageExcerpt: params.targetMessage.text,
        action: effectiveAction,
        outcome,
        reason: result.skippedReason,
        probabilities: result.probabilities,
        latencyMs: Math.round(result.latencyMs),
        modelVariant: result.variant,
      });
    }

    if (outcome === "shadow") {
      runtime.options.logger?.info("proactive_shadow_evaluated", {
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        messageId: params.targetMessage.msgId,
        action: effectiveAction,
        outcome,
        latencyMs: Math.round(result.latencyMs),
        variant: result.variant,
        probabilities: result.probabilities,
      });
    } else {
      runtime.options.logger?.debug("proactive_shadow_evaluated", {
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        messageId: params.targetMessage.msgId,
        action: effectiveAction,
        outcome,
        reason: result.skippedReason,
        latencyMs: Math.round(result.latencyMs),
        variant: result.variant,
      });
    }
  } catch (error) {
    const safeReason = sanitizeReplyErrorMessage(error, [
      runtime.botToken,
    ]).slice(0, 200);
    if (runtime.options.logger) {
      runtime.options.logger.warn("proactive_shadow_failed", {
        threadKey: params.threadKey,
        chatId: params.chatId,
        messageId: params.targetMessage.msgId,
        ...serializeError(error),
      });
    } else {
      console.warn("Proactive shadow evaluation failed:", error);
    }

    try {
      proactiveStore.record({
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        chatTitle: params.chatTitle ?? null,
        telegramMessageId: params.targetMessage.msgId,
        senderId: params.senderId ?? null,
        senderName: params.senderName,
        messageExcerpt: params.targetMessage.text,
        action: "silent",
        outcome: "error",
        reason: safeReason,
        probabilities: {
          react: 0,
          reply_world: 0,
          reply_memory: 0,
          reply_social: 0,
        },
        latencyMs: null,
        modelVariant: null,
      });
    } catch {
      // Never let error-log persistence failures escape background task handling.
    }
  }
}

function hasLeadingOtherUserTextMention(
  message: Message,
  text: string,
  botId: number,
): boolean {
  const entities = message.entities ?? message.caption_entities ?? [];
  if (entities.length === 0) {
    return false;
  }
  const leadingWhitespaceLength = text.length - text.trimStart().length;
  return entities.some(
    (entity) =>
      entity.type === "text_mention" &&
      entity.offset === leadingWhitespaceLength &&
      entity.user.id !== botId,
  );
}

function scheduleProactiveShadowEvaluation(
  runtime: Pick<
    BotRuntime,
    | "options"
    | "botToken"
    | "store"
    | "voiceTranscriptCache"
    | "trackTask"
    | "proactiveWindowBuffer"
    | "inFlightProactiveEvaluations"
    | "inFlightProactiveThreads"
    | "pendingProactiveEvaluations"
    | "maxConcurrentProactiveEvals"
  >,
  threadKey: string,
  item: ThreadQueueItem,
): void {
  if (item.kind !== "message" && item.kind !== "media_group") {
    return;
  }

  if (
    !runtime.options.proactiveTriggerClient ||
    !runtime.options.proactiveStore
  ) {
    return;
  }

  const settings =
    runtime.options.settingsStore?.get() ?? DEFAULT_RUNTIME_SETTINGS;
  if (settings.proactiveMode !== "shadow") {
    return;
  }

  if (!areRepliesEnabled(runtime.options)) {
    return;
  }

  let repMessage: Message;
  let repText: string;
  let repSenderName: string;
  let repChatTitle: string | undefined;
  let botId: number;

  if (item.kind === "message") {
    if (item.triggered) {
      return;
    }
    if (
      !isChatIngestAllowed(runtime.options, item.message) ||
      !isMessageReplyAllowed(runtime.options, item.message)
    ) {
      return;
    }
    repMessage = item.message;
    repText = item.text;
    repSenderName = item.senderName;
    repChatTitle = item.chatTitle;
    botId = item.ctx.me.id;
  } else {
    const allowedItems = item.items.filter((entry) =>
      isChatIngestAllowed(runtime.options, entry.message),
    );
    if (allowedItems.length === 0) {
      return;
    }
    if (allowedItems.some((entry) => entry.triggered)) {
      return;
    }
    const rep =
      allowedItems.find((entry) => entry.text.trim().length > 0) ??
      allowedItems[0]!;
    if (!isMessageReplyAllowed(runtime.options, rep.message)) {
      return;
    }
    repMessage = rep.message;
    repText = allowedItems
      .map((entry) => entry.text.trim())
      .filter(Boolean)
      .join("\n");
    repSenderName = rep.senderName;
    repChatTitle = getChatTitle(rep.message.chat);
    botId = rep.ctx.me.id;
  }

  const senderId = resolveVerifiedSenderUserId(repMessage);
  const karmaGate = evaluateKarmaGate(runtime, {
    threadKey,
    senderId,
    senderName: repSenderName,
    silent: true,
  });
  if (!karmaGate.allowed) {
    return;
  }

  const epoch = runtime.store.getThreadEpoch(threadKey);
  const cachedVoiceTranscript = resolveCachedVoiceTranscriptForMessage(
    runtime,
    threadKey,
    epoch,
    repMessage,
    item.kind === "message" ? item.primaryVoice : undefined,
  );
  const cachedReplyVoiceTranscript = resolveCachedVoiceTranscriptForMessage(
    runtime,
    threadKey,
    epoch,
    getValidReplyTarget(repMessage),
  );
  const targetMessage = toProactiveWindowMessage(
    repMessage,
    repText,
    repSenderName,
    {
      voiceTranscript: cachedVoiceTranscript,
      replyToVoiceTranscript: cachedReplyVoiceTranscript,
    },
  );
  if (
    getProactivePreFilterSkipReason(targetMessage) !== null ||
    hasLeadingOtherUserTextMention(repMessage, repText, botId)
  ) {
    return;
  }

  ensureProactiveWindowHydrated(runtime, threadKey, epoch, {
    botId,
    maxMessages: PROACTIVE_WINDOW_MAX_MESSAGES,
  });
  const windowSnapshot = runtime.proactiveWindowBuffer.getWindow(
    threadKey,
    epoch,
  );
  if (windowSnapshot.length === 0) {
    return;
  }

  const { chatId, topicId } = parseThreadKey(threadKey);
  const evalParams: PendingProactiveEvaluation = {
    threadKey,
    epoch,
    chatId,
    topicId,
    chatTitle: repChatTitle,
    senderId,
    senderName: repSenderName,
    targetMessage,
    windowSnapshot,
    settings,
  };

  if (runtime.inFlightProactiveThreads.has(threadKey)) {
    const previous = runtime.pendingProactiveEvaluations.get(threadKey);
    runtime.pendingProactiveEvaluations.set(threadKey, evalParams);
    if (previous) {
      runtime.options.logger?.debug("proactive_shadow_superseded", {
        threadKey,
        chatId,
        topicId,
        supersededMessageId: previous.targetMessage.msgId,
        messageId: targetMessage.msgId,
      });
    }
    return;
  }

  if (
    runtime.inFlightProactiveEvaluations >= runtime.maxConcurrentProactiveEvals
  ) {
    runtime.options.logger?.debug("proactive_shadow_dropped_busy", {
      threadKey,
      chatId,
      topicId,
      messageId: targetMessage.msgId,
      inFlight: runtime.inFlightProactiveEvaluations,
      maxConcurrent: runtime.maxConcurrentProactiveEvals,
    });
    return;
  }

  runtime.inFlightProactiveThreads.add(threadKey);
  runtime.inFlightProactiveEvaluations += 1;
  void runtime.trackTask(
    (async () => {
      let current: PendingProactiveEvaluation | undefined = evalParams;
      try {
        while (current) {
          await runProactiveShadowEvaluation(runtime, current);
          const next = runtime.pendingProactiveEvaluations.get(threadKey);
          runtime.pendingProactiveEvaluations.delete(threadKey);
          if (next && next.epoch === runtime.store.getThreadEpoch(threadKey)) {
            const latestSettings =
              runtime.options.settingsStore?.get() ?? DEFAULT_RUNTIME_SETTINGS;
            current =
              latestSettings.proactiveMode === "shadow" &&
              areRepliesEnabled(runtime.options)
                ? { ...next, settings: latestSettings }
                : undefined;
          } else {
            current = undefined;
          }
        }
      } finally {
        runtime.inFlightProactiveThreads.delete(threadKey);
        runtime.pendingProactiveEvaluations.delete(threadKey);
        runtime.inFlightProactiveEvaluations = Math.max(
          0,
          runtime.inFlightProactiveEvaluations - 1,
        );
      }
    })(),
  );
}

function ingestThreadQueueItem(
  runtime: Pick<
    BotRuntime,
    "store" | "voiceTranscriptCache" | "options" | "proactiveWindowBuffer"
  >,
  threadKey: string,
  item: ThreadQueueItem,
  options: { asTrigger: boolean; triggerGroup?: string | undefined },
): IngestedItemResult {
  if (item.kind === "edit") {
    const {
      ctx,
      message,
      text,
      senderName,
      chatTitle,
      replyToMessageId,
      primaryVoice,
      media,
    } = item;
    if (!isChatIngestAllowed(runtime.options, message)) {
      return { insertedSeqs: [] };
    }
    const body = composeMessageBody(formatMediaCues(media), text);
    const taggedAttachments = tagAttachments(
      media.attachments,
      "primary",
      message.message_id,
    );
    const existingAttachments = runtime.store.getActiveAttachmentsForMessage(
      threadKey,
      message.message_id,
    );
    const incomingIds = taggedAttachments.map((a) => a.fileUniqueId);
    const existingIds = existingAttachments.map((a) => a.fileUniqueId);
    const isSameMedia =
      incomingIds.length > 0 &&
      incomingIds.length === existingIds.length &&
      incomingIds.every((id, index) => id === existingIds[index]);

    let voiceInputs: AppendChatVoiceInput[] = [];
    let supersedePriorMessageVoices = false;
    if (primaryVoice) {
      const existingVoices = runtime.store.getActiveVoicesForMessage(
        threadKey,
        message.message_id,
      );
      const isSameVoice = existingVoices.some(
        (voice) => voice.fileUniqueId === primaryVoice.fileUniqueId,
      );
      if (!isSameVoice) {
        const epoch = runtime.store.getThreadEpoch(threadKey);
        voiceInputs = [
          buildVoiceInput(
            runtime.store,
            runtime.voiceTranscriptCache,
            threadKey,
            epoch,
            primaryVoice,
            "primary",
            message.message_id,
          ),
        ];
        supersedePriorMessageVoices = existingVoices.length > 0;
      }
    }

    const content = formatIncomingContent(message, body, senderName, ctx.me, {
      isEdited: true,
      trailingColonWhenEmpty: voiceInputs.length > 0,
    });

    const attachmentsToStore = isSameMedia ? [] : taggedAttachments;
    const { inserted, seq } = runtime.store.appendEvent({
      threadKey,
      kind: "edit",
      role: "user",
      content,
      telegramMessageId: message.message_id,
      replyToMessageId,
      senderId: resolveVerifiedSenderUserId(message),
      senderName,
      chatTitle,
      createdAt: (message.edit_date ?? message.date) * 1000,
      attachments: attachmentsToStore,
      supersedePriorMessageAttachments:
        !isSameMedia && existingAttachments.length > 0,
      voices: voiceInputs.length > 0 ? voiceInputs : undefined,
      supersedePriorMessageVoices,
    });

    if (inserted && seq !== null) {
      const postEditEpoch = runtime.store.getThreadEpoch(threadKey);
      const cachedVoiceTranscript = resolveCachedVoiceTranscriptForMessage(
        runtime,
        threadKey,
        postEditEpoch,
        message,
        primaryVoice,
      );
      ensureProactiveWindowHydrated(runtime, threadKey, postEditEpoch, {
        botId: ctx.me.id,
        excludeSeqs: new Set([seq]),
        maxMessages: PROACTIVE_WINDOW_MAX_MESSAGES,
      });
      runtime.proactiveWindowBuffer.updateMessageText(
        threadKey,
        message.message_id,
        mergeTextWithVoiceTranscript(text, cachedVoiceTranscript),
        postEditEpoch,
      );
    }

    return {
      insertedSeqs: inserted && seq !== null ? [seq] : [],
      insertedAttachments: inserted && seq !== null ? attachmentsToStore : [],
    };
  }

  if (item.kind === "late_media_group") {
    const {
      ctx,
      message,
      text,
      senderName,
      chatTitle,
      replyToMessageId,
      media,
    } = item;
    if (!isChatIngestAllowed(runtime.options, message)) {
      return { insertedSeqs: [] };
    }
    const mediaSettings = getEffectiveMediaSettings(runtime.options);
    const mediaCues = formatMediaCues(media);
    const ref = collectReferencedAttachments(
      runtime.store,
      {
        maxImageBytes: mediaSettings.maxImageBytes,
        maxPhotoDimension: mediaSettings.maxPhotoDimension,
      },
      threadKey,
      message,
      replyToMessageId,
    );
    const body = composeMessageBody([...mediaCues, ...ref.cues], text);
    const primaryAttachments = tagAttachments(
      media.attachments,
      "primary",
      message.message_id,
    );
    const hasExternalReplyQuote =
      message.external_reply !== undefined &&
      getQuoteText(message.quote).length > 0;
    if (
      !body.trim() &&
      primaryAttachments.length === 0 &&
      ref.attachments.length === 0 &&
      !hasExternalReplyQuote
    ) {
      return { insertedSeqs: [] };
    }
    const content = formatIncomingContent(message, body, senderName, ctx.me);
    const attachmentsToStore = [...primaryAttachments, ...ref.attachments];
    const { inserted, seq } = runtime.store.appendEvent({
      threadKey,
      kind: "message",
      role: "user",
      content,
      telegramMessageId: message.message_id,
      replyToMessageId,
      senderId: resolveVerifiedSenderUserId(message),
      senderName,
      chatTitle,
      createdAt: message.date * 1000,
      attachments: attachmentsToStore,
    });
    if (inserted && seq !== null) {
      const postInsertEpoch = runtime.store.getThreadEpoch(threadKey);
      const cachedReplyVoiceTranscript = resolveCachedVoiceTranscriptForMessage(
        runtime,
        threadKey,
        postInsertEpoch,
        getValidReplyTarget(message),
      );
      ensureProactiveWindowHydrated(runtime, threadKey, postInsertEpoch, {
        botId: ctx.me.id,
        excludeSeqs: new Set([seq]),
        maxMessages: PROACTIVE_WINDOW_CONTEXT_LIMIT,
      });
      runtime.proactiveWindowBuffer.push(
        threadKey,
        toProactiveWindowMessage(message, text, senderName, {
          replyToVoiceTranscript: cachedReplyVoiceTranscript,
        }),
        postInsertEpoch,
      );
    }
    return {
      insertedSeqs: inserted && seq !== null ? [seq] : [],
      insertedAttachments: inserted && seq !== null ? attachmentsToStore : [],
    };
  }

  if (item.kind === "message") {
    const {
      ctx,
      message,
      text,
      trimmedText,
      triggered,
      senderName,
      chatTitle,
      replyToMessageId,
      primaryVoice,
      media,
    } = item;
    if (!isChatIngestAllowed(runtime.options, message)) {
      return { insertedSeqs: [] };
    }
    const mediaSettings = getEffectiveMediaSettings(runtime.options);
    const epoch = runtime.store.getThreadEpoch(threadKey);
    const mediaCues = formatMediaCues(media);
    const ref = collectReferencedAttachments(
      runtime.store,
      {
        maxImageBytes: mediaSettings.maxImageBytes,
        maxPhotoDimension: mediaSettings.maxPhotoDimension,
      },
      threadKey,
      message,
      replyToMessageId,
    );
    const refVoices = collectReferencedVoices(
      runtime.store,
      runtime.voiceTranscriptCache,
      threadKey,
      epoch,
      message,
      replyToMessageId,
    );
    const voices: AppendChatVoiceInput[] = [];
    if (primaryVoice) {
      voices.push(
        buildVoiceInput(
          runtime.store,
          runtime.voiceTranscriptCache,
          threadKey,
          epoch,
          primaryVoice,
          "primary",
          message.message_id,
        ),
      );
    }
    voices.push(...refVoices.voices);

    const body = composeMessageBody([...mediaCues, ...ref.cues], text);
    const content = formatIncomingContent(message, body, senderName, ctx.me, {
      trailingColonWhenEmpty: voices.length > 0,
    });
    const senderId = resolveVerifiedSenderUserId(message);
    const wouldReply =
      triggered &&
      areRepliesEnabled(runtime.options) &&
      isMessageReplyAllowed(runtime.options, message);
    const karmaGate = wouldReply
      ? evaluateKarmaGate(runtime, {
          threadKey,
          senderId,
          senderName,
        })
      : { allowed: false, karmaTone: undefined };
    const effectiveTrigger =
      options.asTrigger && wouldReply && karmaGate.allowed;
    const primaryAttachments = tagAttachments(
      media.attachments,
      "primary",
      message.message_id,
    );

    const attachmentsToStore = [...primaryAttachments, ...ref.attachments];
    const { inserted, seq } = runtime.store.appendEvent({
      threadKey,
      kind: "message",
      role: "user",
      content,
      telegramMessageId: message.message_id,
      replyToMessageId,
      senderId,
      senderName,
      chatTitle,
      createdAt: message.date * 1000,
      isTrigger: effectiveTrigger,
      triggerGroup: effectiveTrigger ? options.triggerGroup : undefined,
      attachments: attachmentsToStore,
      voices: voices.length > 0 ? voices : undefined,
    });

    if (!inserted || seq === null) {
      return { insertedSeqs: [] };
    }

    const postInsertEpoch = runtime.store.getThreadEpoch(threadKey);
    const cachedVoiceTranscript = resolveCachedVoiceTranscriptForMessage(
      runtime,
      threadKey,
      postInsertEpoch,
      message,
      primaryVoice,
    );
    const cachedReplyVoiceTranscript = resolveCachedVoiceTranscriptForMessage(
      runtime,
      threadKey,
      postInsertEpoch,
      getValidReplyTarget(message),
    );
    ensureProactiveWindowHydrated(runtime, threadKey, postInsertEpoch, {
      botId: ctx.me.id,
      excludeSeqs: new Set([seq]),
      maxMessages: PROACTIVE_WINDOW_CONTEXT_LIMIT,
    });
    runtime.proactiveWindowBuffer.push(
      threadKey,
      toProactiveWindowMessage(message, text, senderName, {
        voiceTranscript: cachedVoiceTranscript,
        replyToVoiceTranscript: cachedReplyVoiceTranscript,
      }),
      postInsertEpoch,
    );

    if (!effectiveTrigger) {
      return { insertedSeqs: [seq], insertedAttachments: attachmentsToStore };
    }

    const replyToMessageIds =
      replyToMessageId !== undefined ? [replyToMessageId] : [];
    return {
      insertedSeqs: [seq],
      triggerInfo: {
        ctx,
        replyTargetMessageId: message.message_id,
        senderId,
        senderName,
        botUsername: ctx.me.username,
        rawTriggerText: trimmedText,
        triggerEventSeqs: [seq],
        pinnedEventSeqs: [seq],
        replyToMessageIds,
        createdAtMs: message.date * 1000,
        deferredReplies: ref.deferredReply
          ? [{ eventSeq: seq, ...ref.deferredReply }]
          : [],
        deferredVoiceReplies: refVoices.deferredVoiceReply
          ? [{ eventSeq: seq, ...refVoices.deferredVoiceReply }]
          : [],
        karmaTone: karmaGate.karmaTone,
      },
    };
  }

  // item.kind === "media_group"
  const allowedItems = item.items.filter((entry) =>
    isChatIngestAllowed(runtime.options, entry.message),
  );
  if (allowedItems.length === 0) {
    return { insertedSeqs: [] };
  }

  const total = allowedItems.length;
  const repliesEnabled = areRepliesEnabled(runtime.options);
  const triggeringItem = repliesEnabled
    ? allowedItems.find(
        (entry) =>
          entry.triggered &&
          isMessageReplyAllowed(runtime.options, entry.message),
      )
    : undefined;
  const karmaGate = triggeringItem
    ? evaluateKarmaGate(runtime, {
        threadKey,
        senderId: resolveVerifiedSenderUserId(triggeringItem.message),
        senderName: triggeringItem.senderName,
      })
    : { allowed: false, karmaTone: undefined };
  const albumTriggersReply =
    options.asTrigger && triggeringItem !== undefined && karmaGate.allowed;
  const seenRefKeys = new Set<string>();
  const insertedSeqs: number[] = [];
  const insertedAttachments: AppendChatAttachmentInput[] = [];
  const deferredReplies: PendingDeferredReply[] = [];
  const deferredVoiceReplies: PendingDeferredVoiceReply[] = [];
  let triggerTarget:
    | {
        item: BufferedMediaGroupItem;
        eventSeq: number;
      }
    | undefined;

  const mediaSettings = getEffectiveMediaSettings(runtime.options);
  const epoch = runtime.store.getThreadEpoch(threadKey);
  for (const [index, entry] of allowedItems.entries()) {
    const mediaCues = formatMediaCues(entry.media, {
      index: index + 1,
      total,
    });
    const ref = collectReferencedAttachments(
      runtime.store,
      {
        maxImageBytes: mediaSettings.maxImageBytes,
        maxPhotoDimension: mediaSettings.maxPhotoDimension,
      },
      threadKey,
      entry.message,
      entry.replyToMessageId,
      seenRefKeys,
    );
    const refVoices = collectReferencedVoices(
      runtime.store,
      runtime.voiceTranscriptCache,
      threadKey,
      epoch,
      entry.message,
      entry.replyToMessageId,
      seenRefKeys,
    );
    const body = composeMessageBody([...mediaCues, ...ref.cues], entry.text);
    const content = formatIncomingContent(
      entry.message,
      body,
      entry.senderName,
      entry.ctx.me,
      { trailingColonWhenEmpty: refVoices.voices.length > 0 },
    );
    const primaryAttachments = tagAttachments(
      entry.media.attachments,
      "primary",
      entry.message.message_id,
    );

    const attachmentsToStore = [...primaryAttachments, ...ref.attachments];
    const { inserted, seq } = runtime.store.appendEvent({
      threadKey,
      kind: "message",
      role: "user",
      content,
      telegramMessageId: entry.message.message_id,
      replyToMessageId: entry.replyToMessageId,
      senderId: resolveVerifiedSenderUserId(entry.message),
      senderName: entry.senderName,
      chatTitle: getChatTitle(entry.message.chat),
      createdAt: entry.message.date * 1000,
      isTrigger: albumTriggersReply,
      triggerGroup: albumTriggersReply
        ? (options.triggerGroup ?? entry.message.media_group_id)
        : undefined,
      attachments: attachmentsToStore,
      voices: refVoices.voices.length > 0 ? refVoices.voices : undefined,
    });

    if (inserted && seq !== null) {
      insertedSeqs.push(seq);
      insertedAttachments.push(...attachmentsToStore);
      if (ref.deferredReply) {
        deferredReplies.push({ eventSeq: seq, ...ref.deferredReply });
      }
      if (refVoices.deferredVoiceReply) {
        deferredVoiceReplies.push({
          eventSeq: seq,
          ...refVoices.deferredVoiceReply,
        });
      }
      if (
        albumTriggersReply &&
        entry.triggered &&
        isMessageReplyAllowed(runtime.options, entry.message) &&
        triggerTarget === undefined
      ) {
        triggerTarget = {
          item: entry,
          eventSeq: seq,
        };
      }
    }
  }

  if (insertedSeqs.length > 0) {
    const joinedText = allowedItems
      .map((entry) => entry.text.trim())
      .filter(Boolean)
      .join("\n");
    const rep =
      allowedItems.find((entry) => entry.text.trim().length > 0) ??
      allowedItems[0]!;
    const postInsertEpoch = runtime.store.getThreadEpoch(threadKey);
    const cachedReplyVoiceTranscript = resolveCachedVoiceTranscriptForMessage(
      runtime,
      threadKey,
      postInsertEpoch,
      getValidReplyTarget(rep.message),
    );
    ensureProactiveWindowHydrated(runtime, threadKey, postInsertEpoch, {
      botId: rep.ctx.me.id,
      excludeSeqs: new Set(insertedSeqs),
      maxMessages: PROACTIVE_WINDOW_CONTEXT_LIMIT,
    });
    runtime.proactiveWindowBuffer.push(
      threadKey,
      toProactiveWindowMessage(rep.message, joinedText, rep.senderName, {
        replyToVoiceTranscript: cachedReplyVoiceTranscript,
      }),
      postInsertEpoch,
    );
  }

  if (!triggerTarget || !albumTriggersReply) {
    return { insertedSeqs, insertedAttachments };
  }

  const replyToMessageIds: number[] = [];
  const primaryReplyId =
    triggerTarget.item.replyToMessageId ??
    deferredReplies[0]?.replyToMessageId ??
    deferredVoiceReplies[0]?.replyToMessageId;
  if (primaryReplyId !== undefined) {
    replyToMessageIds.push(primaryReplyId);
  }
  for (const deferred of deferredReplies) {
    if (!replyToMessageIds.includes(deferred.replyToMessageId)) {
      replyToMessageIds.push(deferred.replyToMessageId);
    }
  }
  for (const deferred of deferredVoiceReplies) {
    if (!replyToMessageIds.includes(deferred.replyToMessageId)) {
      replyToMessageIds.push(deferred.replyToMessageId);
    }
  }

  return {
    insertedSeqs,
    triggerInfo: {
      ctx: triggerTarget.item.ctx,
      replyTargetMessageId: triggerTarget.item.message.message_id,
      senderId: resolveVerifiedSenderUserId(triggerTarget.item.message),
      senderName: triggerTarget.item.senderName,
      botUsername: triggerTarget.item.ctx.me.username,
      rawTriggerText: allowedItems
        .map((entry) => entry.text.trim())
        .filter(Boolean)
        .join("\n"),
      triggerEventSeqs: insertedSeqs,
      pinnedEventSeqs: insertedSeqs,
      replyToMessageIds,
      createdAtMs: triggerTarget.item.message.date * 1000,
      deferredReplies,
      deferredVoiceReplies,
      karmaTone: karmaGate.karmaTone,
    },
  };
}

function snapshotActiveDeferredVoices(
  runtime: Pick<BotRuntime, "store">,
  threadKey: string,
  deferredVoiceReplies: readonly PendingDeferredVoiceReply[],
  resolvedDeferredVoices: Map<number, StoredVoice>,
): void {
  for (const deferred of deferredVoiceReplies) {
    const activeVoice = runtime.store.getActivePrimaryVoiceForMessage(
      threadKey,
      deferred.replyToMessageId,
    );
    if (activeVoice) {
      resolvedDeferredVoices.set(deferred.replyToMessageId, activeVoice);
      continue;
    }
    const existing = resolvedDeferredVoices.get(deferred.replyToMessageId);
    if (existing) {
      const persisted = runtime.store
        .getVoicesForEventSeq(existing.eventSeq)
        .find((voice) => voice.id === existing.id);
      if (persisted) {
        resolvedDeferredVoices.set(deferred.replyToMessageId, persisted);
      }
    }
  }
}

function reattachEvictedDeferredMedia(
  runtime: Pick<BotRuntime, "store" | "voiceTranscriptCache">,
  threadKey: string,
  deferredVoiceReplies: readonly PendingDeferredVoiceReply[],
  resolvedDeferredVoices: ReadonlyMap<number, StoredVoice>,
  deferredReplies: readonly PendingDeferredReply[],
  reattachedDeferredReplies: Set<PendingDeferredReply>,
): void {
  if (deferredVoiceReplies.length > 0) {
    const currentEpoch = runtime.store.getThreadEpoch(threadKey);
    for (const deferred of deferredVoiceReplies) {
      if (
        !runtime.store.hasActiveEventWithVoice(
          threadKey,
          deferred.replyToMessageId,
        )
      ) {
        const alreadyAttached = runtime.store
          .getVoicesForEventSeq(deferred.eventSeq)
          .some(
            (voice) =>
              voice.sourceRole === "reply" &&
              voice.originTelegramMessageId === deferred.replyToMessageId,
          );
        if (!alreadyAttached) {
          const snapshotted = resolvedDeferredVoices.get(
            deferred.replyToMessageId,
          );
          const input: AppendChatVoiceInput =
            snapshotted &&
            snapshotted.fileUniqueId === deferred.voice.fileUniqueId
              ? {
                  fileId: deferred.voice.fileId,
                  fileUniqueId: deferred.voice.fileUniqueId,
                  duration: deferred.voice.duration,
                  fileSize: deferred.voice.fileSize,
                  mimeType: deferred.voice.mimeType,
                  sourceRole: "reply",
                  originTelegramMessageId: deferred.replyToMessageId,
                  transcriptStatus: snapshotted.transcriptStatus,
                  transcriptText: snapshotted.transcriptText,
                  transcriptError: snapshotted.transcriptError,
                  transcriptAttempts: snapshotted.transcriptAttempts,
                }
              : buildVoiceInput(
                  runtime.store,
                  runtime.voiceTranscriptCache,
                  threadKey,
                  currentEpoch,
                  deferred.voice,
                  "reply",
                  deferred.replyToMessageId,
                );
          runtime.store.attachVoicesToEvent(deferred.eventSeq, [input]);
        }
      }
    }
  }

  for (const deferred of deferredReplies) {
    if (reattachedDeferredReplies.has(deferred)) {
      continue;
    }
    if (
      !runtime.store.hasActiveEventWithAttachments(
        threadKey,
        deferred.replyToMessageId,
      )
    ) {
      runtime.store.attachToEvent(deferred.eventSeq, deferred.attachments);
      reattachedDeferredReplies.add(deferred);
    }
  }
}

async function runThreadTurn(
  runtime: Pick<
    BotRuntime,
    | "agent"
    | "store"
    | "downloader"
    | "audioDownloader"
    | "audioTranscriber"
    | "voiceTranscriptCache"
    | "imagePrefixCache"
    | "isStandardTelegramApi"
    | "botToken"
    | "options"
    | "trackTask"
    | "backgroundCompaction"
    | "proactiveWindowBuffer"
  >,
  threadKey: string,
  initialBatch: readonly BatchEntry<ThreadQueueItem>[],
  handle: ThreadTurnHandle<ThreadQueueItem>,
): Promise<void> {
  const runTriggerGroup = `turn:${crypto.randomUUID()}`;
  let latestCtx: Context | undefined;
  let replyTargetMessageId: number | undefined;
  let activeSenderId = handle.activeSenderId;
  let activeSenderName: string | undefined;
  let activeKarmaTone: KarmaToneGuidance | undefined;
  const allPinnedEventSeqs = new Set<number>();
  const allPinnedReplyToMessageIds = new Set<number>();
  const allDeferredReplies: PendingDeferredReply[] = [];
  const reattachedDeferredReplies = new Set<PendingDeferredReply>();
  const allDeferredVoiceReplies: PendingDeferredVoiceReply[] = [];
  const resolvedDeferredVoices = new Map<number, StoredVoice>();
  let appliedCoolTone = false;
  let appliedWarnGuidance = false;

  const absorbBatch = (
    batch: readonly BatchEntry<ThreadQueueItem>[],
    targetResolvedVoices: Map<number, StoredVoice> = resolvedDeferredVoices,
  ): UnpreparedBatchState => {
    const prep = createEmptyUnpreparedBatch();
    for (const entry of batch) {
      const result = ingestThreadQueueItem(runtime, threadKey, entry.item, {
        asTrigger: entry.isTrigger,
        triggerGroup: entry.isTrigger ? runTriggerGroup : undefined,
      });
      const info = result.triggerInfo;
      if (!info) {
        continue;
      }
      // Snapshot active replied-to voices synchronously right after ingestion so
      // concurrent background compaction during typing or any later await
      // cannot lose terminal statuses.
      if (info.deferredVoiceReplies.length > 0) {
        snapshotActiveDeferredVoices(
          runtime,
          threadKey,
          info.deferredVoiceReplies,
          targetResolvedVoices,
        );
      }
      latestCtx = info.ctx;
      replyTargetMessageId = info.replyTargetMessageId;
      if (activeSenderId === undefined && info.senderId !== undefined) {
        activeSenderId = info.senderId;
      }
      activeSenderName = info.senderName;
      if (info.karmaTone !== undefined) {
        activeKarmaTone = info.karmaTone;
      }
      for (const seq of info.triggerEventSeqs) {
        prep.triggerEventSeqs.add(seq);
        prep.karmaExcludedSeqs.add(seq);
      }
      for (const seq of info.pinnedEventSeqs) {
        allPinnedEventSeqs.add(seq);
      }
      for (const replyId of info.replyToMessageIds) {
        allPinnedReplyToMessageIds.add(replyId);
        prep.replyToMessageIds.add(replyId);
      }
      allDeferredReplies.push(...info.deferredReplies);
      prep.deferredReplies.push(...info.deferredReplies);
      allDeferredVoiceReplies.push(...info.deferredVoiceReplies);
      prep.deferredVoiceReplies.push(...info.deferredVoiceReplies);
      prep.createdAtMs = Math.max(prep.createdAtMs, info.createdAtMs);
      if (info.rawTriggerText.trim().length > 0) {
        prep.rawTriggerTexts.push(info.rawTriggerText);
      }
      prep.karmaSenderId = info.senderId;
      prep.karmaSenderName = info.senderName;
      prep.karmaBotUsername = info.botUsername;
    }
    return prep;
  };

  let pendingPrep = absorbBatch(initialBatch);
  if (replyTargetMessageId === undefined || latestCtx === undefined) {
    return;
  }

  const collector = createReplyTelemetryCollector({ threadKey });
  let currentStage: ReplyFailedStage = "unknown";
  let turnOutcome: ReplyOutcome = "ok";
  let turnFailure: { stage: ReplyFailedStage; error: unknown } | undefined;

  const measureTelegramSend = async <T>(fn: () => Promise<T>): Promise<T> => {
    const sendStart = collector.now();
    try {
      return await fn();
    } finally {
      collector.addTelegramSendMs(collector.now() - sendStart);
    }
  };

  type ChatActionAbortSignal = Parameters<Context["replyWithChatAction"]>[2];

  let answer: string | undefined;
  let replyFailed = false;
  const typing = startTypingIndicator({
    intervalMs: runtime.options.typingRefreshIntervalMs,
    sendTyping: async (signal) => {
      await latestCtx!.replyWithChatAction(
        "typing",
        undefined,
        signal as unknown as ChatActionAbortSignal,
      );
    },
    onError: (error) => {
      if (runtime.options.logger) {
        runtime.options.logger.warn("typing_action_failed", {
          threadKey,
          ...serializeError(error),
        });
      } else {
        console.warn("Failed to send typing chat action:", error);
      }
    },
  });

  let prefixCommitted = false;
  let assistantPersisted = false;
  let preTurnPrefixScopeKey: string | undefined;
  let preTurnPrefixScope: ReturnType<ImagePromptPrefixCache["snapshotScope"]>;
  let preTurnPromptPrefix: PromptPrefixThreadSnapshot | undefined;
  let promptPrefixSnapshotted = false;
  const rollbackPrefixIfNeeded = (): void => {
    if (!assistantPersisted) {
      if (prefixCommitted && preTurnPrefixScopeKey !== undefined) {
        runtime.imagePrefixCache.restoreScope(
          preTurnPrefixScopeKey,
          preTurnPrefixScope,
        );
        prefixCommitted = false;
      }
      if (promptPrefixSnapshotted) {
        runtime.options.prefixGuard?.restoreThread(
          threadKey,
          preTurnPromptPrefix,
        );
        promptPrefixSnapshotted = false;
      }
    }
  };

  let firstSentMessage:
    Message.RichMessageMessage | Message.TextMessage | undefined;
  let assistantEvent: ReturnType<ChatThreadStore["appendEvent"]> | undefined;

  try {
    try {
      const arrivedDuringTyping = handle.takePreLlmBatch();
      if (arrivedDuringTyping.length > 0) {
        mergeUnpreparedBatch(pendingPrep, absorbBatch(arrivedDuringTyping));
      }

      let messages: AgentMessage[] = [];
      let snapshotEpoch = runtime.store.getThreadEpoch(threadKey);
      let pendingPrefixCommit: (() => void) | undefined;

      for (let round = 0; round <= MAX_PRE_LLM_DRAIN_ROUNDS; round += 1) {
        if (pendingPrep.triggerEventSeqs.size > 0) {
          // Snapshot active voice rows before async resolution in case concurrent
          // background compaction evicts them while voice resolution is awaiting.
          snapshotActiveDeferredVoices(
            runtime,
            threadKey,
            pendingPrep.deferredVoiceReplies,
            resolvedDeferredVoices,
          );

          currentStage = "voice";
          const voiceStart = collector.now();
          try {
            const voiceStats = await resolveVoicesForTrigger(runtime, {
              threadKey,
              triggerEventSeqs: pendingPrep.triggerEventSeqs,
              triggerReplyToMessageIds: pendingPrep.replyToMessageIds,
              triggerCreatedAtMs: pendingPrep.createdAtMs || Date.now(),
              deferredVoiceReplies: pendingPrep.deferredVoiceReplies,
              resolvedDeferredVoices,
              now: () => collector.now(),
            });
            collector.recordVoice(voiceStats);
          } catch (error) {
            collector.recordVoice({
              durationMs: Math.max(0, collector.now() - voiceStart),
              candidateCount: 0,
              transcribedCount: 0,
              cacheHitCount: 0,
              failedCount: 0,
            });
            if (runtime.options.logger) {
              runtime.options.logger.warn("voice_resolution_failed", {
                threadKey,
                ...serializeError(error),
              });
            } else {
              console.warn("Failed to resolve voice messages:", error);
            }
          }

          // Refresh snapshots after resolution so newly transcribed terminal statuses
          // overwrite any earlier pending snapshot before compaction can evict them.
          snapshotActiveDeferredVoices(
            runtime,
            threadKey,
            pendingPrep.deferredVoiceReplies,
            resolvedDeferredVoices,
          );

          // Schedule background karma evaluation AFTER voice resolution so spoken transcripts are evaluated.
          scheduleBatchKarmaEvaluation(runtime, threadKey, pendingPrep);

          // Emergency-overflow safety net (200% threshold): moderate overflows
          // (100%-200%) are sent intact and compacted asynchronously post-reply.
          currentStage = "compaction";
          const compactionStart = collector.now();
          try {
            const compactionResult = await compactThreadIfNeeded(
              runtime.store,
              runtime.agent,
              threadKey,
              { thresholdRatio: DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO },
            );
            const outcome: CompactionOutcome = compactionResult.reason;
            collector.recordCompaction({
              durationMs: Math.max(0, collector.now() - compactionStart),
              ran: outcome !== "within-budget",
              outcome,
            });
            if (compactionResult.reason === "compacted") {
              runtime.backgroundCompaction.recordSuccess(threadKey);
            } else if (compactionResult.reason === "empty-summary") {
              runtime.backgroundCompaction.recordFailure(threadKey);
            }
          } catch (error) {
            collector.recordCompaction({
              durationMs: Math.max(0, collector.now() - compactionStart),
              ran: true,
              outcome: "failed",
            });
            runtime.backgroundCompaction.recordFailure(threadKey);
            if (runtime.options.logger) {
              runtime.options.logger.warn("compaction_failed", {
                threadKey,
                ...serializeError(error),
              });
            } else {
              console.warn("Failed to compact thread context:", error);
            }
          }

          pendingPrep = createEmptyUnpreparedBatch();
        }

        if (round < MAX_PRE_LLM_DRAIN_ROUNDS) {
          const moreAfterPrep = handle.takePreLlmBatch();
          if (moreAfterPrep.length > 0) {
            pendingPrep = absorbBatch(moreAfterPrep);
            continue;
          }
        }

        // Re-attach any evicted deferred voices/images synchronously right before
        // getPromptSnapshot (no awaits in between) so neither sync fallback nor
        // concurrent background compaction can drop referenced media.
        reattachEvictedDeferredMedia(
          runtime,
          threadKey,
          allDeferredVoiceReplies,
          resolvedDeferredVoices,
          allDeferredReplies,
          reattachedDeferredReplies,
        );

        currentStage = "media";
        const mediaSettings = getEffectiveMediaSettings(runtime.options);
        const snapshot = runtime.store.getPromptSnapshot(threadKey);
        snapshotEpoch = snapshot.epoch;
        pendingPrefixCommit = undefined;
        let mediaStats: MediaResolutionStats | undefined;
        const mediaStart = collector.now();
        let resolvedMessages: AgentMessage[];
        try {
          resolvedMessages = await resolvePromptMessagesForAgent(
            snapshot.messages,
            {
              downloader: runtime.downloader,
              pinnedTelegramMessageIds:
                allPinnedReplyToMessageIds.size > 0
                  ? allPinnedReplyToMessageIds
                  : undefined,
              pinnedEventSeqs: allPinnedEventSeqs,
              maxImagesPerRequest: mediaSettings.maxImagesPerRequest,
              maxTotalImageBytesPerRequest:
                mediaSettings.maxTotalImageBytesPerRequest,
              imagesEnabled: mediaSettings.imagesEnabled,
              imageDetail: mediaSettings.imageDetail,
              prefixCache: runtime.imagePrefixCache,
              prefixScopeKey: `${threadKey}:${snapshot.epoch}`,
              onPrefixCommit: (commit) => {
                pendingPrefixCommit = commit;
              },
              onStats: (stats) => {
                mediaStats = stats;
              },
            },
          );
        } finally {
          collector.recordMedia(
            Math.max(0, collector.now() - mediaStart),
            mediaStats ?? {
              activeImageCount: 0,
              cacheHits: 0,
              cacheMisses: 0,
              negativeCacheHits: 0,
              failedCount: 0,
              omittedCount: 0,
              serializedImageBytes: 0,
            },
          );
        }
        messages = applyKarmaToneGuidance(resolvedMessages, activeKarmaTone);

        if (round < MAX_PRE_LLM_DRAIN_ROUNDS) {
          const moreAfterImages = handle.takePreLlmBatch();
          if (moreAfterImages.length > 0) {
            pendingPrep = absorbBatch(moreAfterImages);
            continue;
          }
        }

        break;
      }

      if (activeKarmaTone?.coolTone && messages.at(-1)?.role === "user") {
        appliedCoolTone = true;
        if (activeKarmaTone.shouldWarnOnce) {
          appliedWarnGuidance = true;
        }
      }

      const { chatId, topicId } = parseThreadKey(threadKey);
      const ownerId = runtime.options.ownerId ?? runtime.options.admin?.ownerId;
      const toolContext: ToolExecutionContext = {
        threadKey,
        chatId,
        topicId,
        messageId: replyTargetMessageId,
        ...(activeSenderId !== undefined ? { senderId: activeSenderId } : {}),
        ...(activeSenderName !== undefined
          ? { senderName: activeSenderName }
          : {}),
        isOwner:
          ownerId !== undefined &&
          activeSenderId !== undefined &&
          activeSenderId === ownerId,
      };

      const consumeSteeringMessages =
        activeSenderId !== undefined
          ? async (): Promise<AgentMessage[]> => {
              const steeredItems = handle.takeSteeringTriggers();
              if (steeredItems.length === 0) {
                return [];
              }
              const steeredBatch: BatchEntry<ThreadQueueItem>[] =
                steeredItems.map((item) => ({
                  item,
                  isTrigger: true,
                  senderId: activeSenderId,
                }));
              const steeredResolvedDeferredVoices = new Map<
                number,
                StoredVoice
              >();
              const steeredPrep = absorbBatch(
                steeredBatch,
                steeredResolvedDeferredVoices,
              );
              if (steeredPrep.triggerEventSeqs.size === 0) {
                return [];
              }
              if (replyTargetMessageId !== undefined) {
                toolContext.messageId = replyTargetMessageId;
              }

              const steeredReattachedDeferredReplies =
                new Set<PendingDeferredReply>();
              const pendingDeferredVoiceReplyIds = new Set<number>();
              for (const deferred of steeredPrep.deferredVoiceReplies) {
                const activeVoice = steeredResolvedDeferredVoices.get(
                  deferred.replyToMessageId,
                );
                if (activeVoice && activeVoice.transcriptStatus !== "done") {
                  pendingDeferredVoiceReplyIds.add(deferred.replyToMessageId);
                }
              }

              const steeredVoiceStart = collector.now();
              try {
                const steeredVoiceStats = await resolveVoicesForTrigger(
                  runtime,
                  {
                    threadKey,
                    triggerEventSeqs: steeredPrep.triggerEventSeqs,
                    triggerReplyToMessageIds: steeredPrep.replyToMessageIds,
                    triggerCreatedAtMs: steeredPrep.createdAtMs || Date.now(),
                    deferredVoiceReplies: steeredPrep.deferredVoiceReplies,
                    resolvedDeferredVoices: steeredResolvedDeferredVoices,
                    includePassiveLookback: false,
                    now: () => collector.now(),
                  },
                );
                collector.recordVoice(steeredVoiceStats);
              } catch (error) {
                collector.recordVoice({
                  durationMs: Math.max(0, collector.now() - steeredVoiceStart),
                  candidateCount: 0,
                  transcribedCount: 0,
                  cacheHitCount: 0,
                  failedCount: 0,
                });
                if (runtime.options.logger) {
                  runtime.options.logger.warn("voice_resolution_failed", {
                    threadKey,
                    ...serializeError(error),
                  });
                } else {
                  console.warn("Failed to resolve voice messages:", error);
                }
              }

              snapshotActiveDeferredVoices(
                runtime,
                threadKey,
                steeredPrep.deferredVoiceReplies,
                steeredResolvedDeferredVoices,
              );

              scheduleBatchKarmaEvaluation(runtime, threadKey, steeredPrep);

              // Re-attach any evicted deferred voices/images synchronously right before
              // getPromptMessageForEvents (no awaits in between).
              reattachEvictedDeferredMedia(
                runtime,
                threadKey,
                steeredPrep.deferredVoiceReplies,
                steeredResolvedDeferredVoices,
                steeredPrep.deferredReplies,
                steeredReattachedDeferredReplies,
              );

              const newlyResolvedReplyVoiceLines: string[] = [];
              for (const replyId of pendingDeferredVoiceReplyIds) {
                if (
                  !runtime.store.hasActiveEventWithVoice(threadKey, replyId)
                ) {
                  continue;
                }
                const updatedVoice =
                  runtime.store.getActivePrimaryVoiceForMessage(
                    threadKey,
                    replyId,
                  );
                if (updatedVoice?.transcriptStatus === "done") {
                  const alreadyAttachedToSteered = Array.from(
                    steeredPrep.triggerEventSeqs,
                  ).some((seq) =>
                    runtime.store
                      .getVoicesForEventSeq(seq)
                      .some(
                        (voice) =>
                          voice.sourceRole === "reply" &&
                          (voice.originTelegramMessageId === replyId ||
                            voice.fileUniqueId === updatedVoice.fileUniqueId),
                      ),
                  );
                  if (alreadyAttachedToSteered) {
                    continue;
                  }
                  const sanitized = sanitizeVoiceTranscript(
                    updatedVoice.transcriptText ?? "",
                  );
                  if (sanitized) {
                    newlyResolvedReplyVoiceLines.push(
                      `[replied voice ${formatVoiceDuration(updatedVoice.duration)}]: ${sanitized}`,
                    );
                  }
                }
              }

              const steeredSeqs = Array.from(steeredPrep.triggerEventSeqs);
              const promptMessage = runtime.store.getPromptMessageForEvents(
                steeredSeqs,
                "[Follow-up message]",
              );
              if (!promptMessage) {
                return [];
              }

              const mediaSettings = getEffectiveMediaSettings(runtime.options);
              let steeredMessages: AgentMessage[];
              let steeredMediaStats: MediaResolutionStats | undefined;
              const steeredMediaStart = collector.now();
              try {
                steeredMessages = await resolvePromptMessagesForAgent(
                  [promptMessage],
                  {
                    downloader: runtime.downloader,
                    pinnedTelegramMessageIds:
                      steeredPrep.replyToMessageIds.size > 0
                        ? steeredPrep.replyToMessageIds
                        : undefined,
                    pinnedEventSeqs: steeredPrep.triggerEventSeqs,
                    maxImagesPerRequest: mediaSettings.maxImagesPerRequest,
                    maxTotalImageBytesPerRequest:
                      mediaSettings.maxTotalImageBytesPerRequest,
                    imagesEnabled: mediaSettings.imagesEnabled,
                    imageDetail: mediaSettings.imageDetail,
                    prefixCache: runtime.imagePrefixCache,
                    prefixScopeKey: `${threadKey}:${snapshotEpoch}`,
                    isIncrementalTail: true,
                    onPrefixCommit: (commit) => {
                      commit();
                      prefixCommitted = true;
                    },
                    onStats: (stats) => {
                      steeredMediaStats = stats;
                    },
                  },
                );
              } catch (error) {
                if (runtime.options.logger) {
                  runtime.options.logger.warn(
                    "steering_media_resolution_failed",
                    {
                      threadKey,
                      ...serializeError(error),
                    },
                  );
                } else {
                  console.warn("Failed to resolve steered media:", error);
                }
                steeredMessages = [
                  { role: "user", content: promptMessage.content },
                ];
              } finally {
                collector.recordMedia(
                  Math.max(0, collector.now() - steeredMediaStart),
                  steeredMediaStats ?? {
                    activeImageCount: 0,
                    cacheHits: 0,
                    cacheMisses: 0,
                    negativeCacheHits: 0,
                    failedCount: 0,
                    omittedCount: 0,
                    serializedImageBytes: 0,
                  },
                  { isIncremental: true },
                );
              }

              if (
                newlyResolvedReplyVoiceLines.length > 0 &&
                steeredMessages.length > 0
              ) {
                const voiceSuffix = `\n${newlyResolvedReplyVoiceLines.join("\n")}`;
                const lastIndex = steeredMessages.length - 1;
                const target = steeredMessages[lastIndex]!;
                steeredMessages[lastIndex] =
                  typeof target.content === "string"
                    ? { ...target, content: `${target.content}${voiceSuffix}` }
                    : {
                        ...target,
                        content: [
                          ...target.content,
                          { type: "text", text: voiceSuffix },
                        ],
                      };
              }

              if (activeKarmaTone?.coolTone && steeredMessages.length > 0) {
                const needsWarnNow =
                  activeKarmaTone.shouldWarnOnce && !appliedWarnGuidance;
                const needsCoolNow = !appliedCoolTone;
                if (needsWarnNow || needsCoolNow) {
                  steeredMessages = applyKarmaToneGuidance(steeredMessages, {
                    ...activeKarmaTone,
                    shouldWarnOnce: needsWarnNow,
                  });
                  appliedCoolTone = true;
                  if (needsWarnNow) {
                    appliedWarnGuidance = true;
                  }
                }
              }

              return steeredMessages;
            }
          : undefined;

      preTurnPrefixScopeKey = `${threadKey}:${snapshotEpoch}`;
      preTurnPrefixScope = runtime.imagePrefixCache.snapshotScope(
        preTurnPrefixScopeKey,
      );
      preTurnPromptPrefix =
        runtime.options.prefixGuard?.snapshotThread(threadKey);
      promptPrefixSnapshotted = true;
      if (pendingPrefixCommit) {
        pendingPrefixCommit();
        prefixCommitted = true;
      }

      currentStage = "llm";
      let agentFailedStage: "tool_resolve" | "llm" | undefined;
      try {
        answer = await runtime.agent.reply({
          sessionId: `tg:${threadKey}`,
          cacheKey: `tg:${threadKey}:e${snapshotEpoch}`,
          messages,
          botUsername: latestCtx.me.username,
          toolContext,
          ...(consumeSteeringMessages ? { consumeSteeringMessages } : {}),
          onTelemetry: (telemetry) => {
            agentFailedStage = telemetry.failedStage;
            collector.recordAgentTelemetry(telemetry);
          },
        });
      } catch (error) {
        if (error instanceof PromptPrefixMutationError) {
          throw error;
        }
        replyFailed = true;
        turnOutcome = "failed";
        turnFailure = {
          stage: agentFailedStage ?? "llm",
          error,
        };
      }
    } finally {
      typing.stop();
    }

    const replyOptions = {
      reply_parameters: {
        message_id: replyTargetMessageId,
        allow_sending_without_reply: true,
      },
    };

    currentStage = "telegram_send";
    if (replyFailed) {
      await measureTelegramSend(() =>
        latestCtx!.reply(ERROR_MESSAGE, replyOptions),
      );
      return;
    }

    if (!answer) {
      turnOutcome = "empty";
      await measureTelegramSend(() =>
        latestCtx!.reply(EMPTY_RESPONSE_MESSAGE, replyOptions),
      );
      return;
    }

    const richChunks = prepareRichMessageChunks(answer);

    if (richChunks.length === 0) {
      const plainChunks = splitPlainTextMessage(answer);
      if (plainChunks.length === 0) {
        turnOutcome = "empty";
        await measureTelegramSend(() =>
          latestCtx!.reply(EMPTY_RESPONSE_MESSAGE, replyOptions),
        );
        return;
      }
      firstSentMessage = await measureTelegramSend(() =>
        sendPlainTextChunks(
          latestCtx!,
          plainChunks,
          replyOptions,
          firstSentMessage,
        ),
      );
    } else {
      for (const [index, chunk] of richChunks.entries()) {
        try {
          const sent = await measureTelegramSend(() =>
            latestCtx!.replyWithRichMessage(
              { markdown: chunk },
              firstSentMessage === undefined ? replyOptions : undefined,
            ),
          );
          firstSentMessage ??= sent;
        } catch (error) {
          if (!isRichMessageRejectionError(error)) {
            throw error;
          }
          if (runtime.options.logger) {
            runtime.options.logger.warn("rich_message_fallback", {
              threadKey,
              chunkIndex: index,
              errorCode: error.error_code,
              description: error.description,
            });
          } else {
            console.warn("Rich message rejected, falling back to plain text:", {
              threadKey,
              chunkIndex: index,
              errorCode: error.error_code,
              description: error.description,
            });
          }
          const fallbackChunks = splitPlainTextMessage(chunk);
          firstSentMessage = await measureTelegramSend(() =>
            sendPlainTextChunks(
              latestCtx!,
              fallbackChunks.length > 0
                ? fallbackChunks
                : splitPlainTextMessage(answer!),
              replyOptions,
              firstSentMessage,
            ),
          );
        }
      }
    }

    assistantEvent = runtime.store.appendEvent({
      threadKey,
      kind: "assistant",
      role: "assistant",
      content: answer,
      telegramMessageId:
        typeof firstSentMessage?.message_id === "number"
          ? firstSentMessage.message_id
          : undefined,
      replyToMessageId: replyTargetMessageId,
    });
    assistantPersisted = true;
    if (assistantEvent.inserted) {
      const postAssistantEpoch = runtime.store.getThreadEpoch(threadKey);
      ensureProactiveWindowHydrated(runtime, threadKey, postAssistantEpoch, {
        botId: latestCtx.me.id,
        excludeSeqs:
          assistantEvent.seq !== null
            ? new Set([assistantEvent.seq])
            : undefined,
        maxMessages: PROACTIVE_WINDOW_CONTEXT_LIMIT,
      });
      runtime.proactiveWindowBuffer.push(
        threadKey,
        {
          msgId:
            typeof firstSentMessage?.message_id === "number"
              ? firstSentMessage.message_id
              : -(assistantEvent.seq ?? Date.now()),
          ts:
            typeof firstSentMessage?.date === "number"
              ? firstSentMessage.date
              : Math.floor(Date.now() / 1000),
          senderId: String(latestCtx.me.id),
          text: answer,
          isBot: true,
          replyToId: replyTargetMessageId ?? null,
          replyToText: null,
          media: null,
          stickerEmoji: null,
          forwarded: false,
        },
        postAssistantEpoch,
      );
    }

    if (
      runtime.options.karmaStore &&
      activeKarmaTone &&
      firstSentMessage !== undefined
    ) {
      runtime.options.karmaStore.markReplySent(
        activeKarmaTone.senderId,
        toKarmaPolicy(runtime.options.settingsStore?.get()),
        {
          warned: appliedWarnGuidance,
          inCooldown: activeKarmaTone.inCooldown,
          senderName: activeKarmaTone.senderName,
        },
        runtime.options.karmaNowMs?.(),
      );
    }

    // Schedule non-blocking background compaction bounded to this completed reply
    // so an in-progress subsequent turn's unanswered triggers are never evicted.
    if (assistantEvent?.inserted && assistantEvent.seq !== null) {
      const scheduled = runtime.backgroundCompaction.schedule(
        threadKey,
        assistantEvent.seq,
      );
      collector.recordBackgroundCompactionScheduled(scheduled);
    }
  } catch (error) {
    if (turnFailure === undefined) {
      turnOutcome = "failed";
      turnFailure = { stage: currentStage, error };
    }
    throw error;
  } finally {
    rollbackPrefixIfNeeded();
    const snapshot = collector.finalize({
      outcome: turnOutcome,
      ...(turnFailure !== undefined ? { failedStage: turnFailure.stage } : {}),
    });
    try {
      runtime.options.replyMetrics?.record(snapshot);
    } catch {
      // Never let a metrics sink failure skip telemetry logging or mask the turn outcome.
    }
    if (turnOutcome === "failed") {
      if (runtime.options.logger) {
        runtime.options.logger.error(
          "reply_failed",
          formatReplyLogFields(snapshot, {
            error: turnFailure?.error,
            secrets: [runtime.botToken],
          }),
        );
      } else {
        console.error(
          "Failed to generate agent response:",
          sanitizeReplyErrorMessage(turnFailure?.error, [runtime.botToken]),
        );
      }
    } else {
      runtime.options.logger?.info(
        "reply_completed",
        formatReplyLogFields(snapshot),
      );
    }
  }
}

function enqueueThreadItem(
  runtime: Pick<BotRuntime, "threadCoordinator" | "shouldDetachUpdates">,
  threadKey: string,
  item: ThreadQueueItem,
): Promise<void> | undefined {
  if (runtime.shouldDetachUpdates()) {
    runtime.threadCoordinator.enqueueDetached(threadKey, item);
    return undefined;
  }
  return runtime.threadCoordinator.enqueue(threadKey, item);
}

async function handleIncomingMessage(
  runtime: BotRuntime,
  ctx: Context & { message: Message },
  onOwnerPrivateAdmin?: () => Promise<void>,
): Promise<void> {
  const message = ctx.message;
  if (ctx.from?.id === ctx.me.id) {
    return;
  }

  if (message.chat.type === "private") {
    const admin = runtime.options.admin;
    if (
      !admin ||
      ctx.from?.id !== admin.ownerId ||
      !message.text ||
      !isPrivateAdminCommand(message.text)
    ) {
      return;
    }

    if (onOwnerPrivateAdmin) {
      await onOwnerPrivateAdmin();
    }

    await ctx.reply("Manage Vesper Agent settings in the admin panel.", {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "Open Admin Panel",
              web_app: { url: admin.webAppUrl },
            },
          ],
        ],
      },
    });
    return;
  }

  if (!isGroupChat(message.chat.type)) {
    return;
  }

  if (!isChatIngestAllowed(runtime.options, message)) {
    return;
  }

  const text = getMessageText(message);
  const trimmedText = text.trim();
  const entities = message.entities ?? message.caption_entities ?? [];
  const triggered = isBotTriggered(message, text, entities, ctx.me);

  if (
    message.sticker !== undefined &&
    !trimmedText &&
    message.forward_origin === undefined &&
    message.external_reply === undefined
  ) {
    if (!triggered || message.sticker.is_animated || message.sticker.is_video) {
      return;
    }
  }

  const threadKey = getThreadKey(message);
  const senderName = formatSenderName(message.from, message.sender_chat);
  const chatTitle = getChatTitle(message.chat);
  const replyToMessageId = getValidReplyTarget(message)?.message_id;
  const mediaSettings = getEffectiveMediaSettings(runtime.options);

  if (message.media_group_id !== undefined) {
    const media = extractMessageMedia(message, {
      maxImageBytes: mediaSettings.maxImageBytes,
      maxPhotoDimension: mediaSettings.maxPhotoDimension,
      includeNonImagePlaceholder: true,
    });
    const groupKey = `${threadKey}:${message.media_group_id}`;

    if (runtime.mediaGroupBuffer.wasRecentlyFlushed(groupKey)) {
      const pending = enqueueThreadItem(runtime, threadKey, {
        kind: "late_media_group",
        ctx,
        message,
        text,
        senderName,
        chatTitle,
        replyToMessageId,
        media,
      });
      if (pending) {
        await pending;
      }
      return;
    }

    runtime.mediaGroupBuffer.add(groupKey, {
      ctx,
      message,
      messageId: message.message_id,
      text,
      triggered,
      threadKey,
      senderName,
      replyToMessageId,
      media,
    });
    return;
  }

  const primaryVoice = extractVoiceMetadata(message);
  const media = extractMessageMedia(message, {
    maxImageBytes: mediaSettings.maxImageBytes,
    maxPhotoDimension: mediaSettings.maxPhotoDimension,
    includeNonImagePlaceholder:
      !primaryVoice &&
      (Boolean(trimmedText) ||
        message.forward_origin !== undefined ||
        message.external_reply !== undefined),
  });

  const hasExternalReplyQuote =
    message.external_reply !== undefined &&
    getQuoteText(message.quote).length > 0;
  const hasExternalReplyVoice =
    extractVoiceMetadata(message.external_reply) !== null;

  if (
    !trimmedText &&
    !primaryVoice &&
    !hasExternalReplyVoice &&
    media.attachments.length === 0 &&
    media.placeholders.length === 0 &&
    !hasExternalReplyQuote
  ) {
    return;
  }

  const pending = enqueueThreadItem(runtime, threadKey, {
    kind: "message",
    ctx,
    message,
    text,
    trimmedText,
    triggered,
    senderName,
    chatTitle,
    replyToMessageId,
    primaryVoice,
    media,
  });
  if (pending) {
    await pending;
  }
}

async function handleEditedMessage(
  runtime: BotRuntime,
  ctx: Context & { editedMessage: Message },
): Promise<void> {
  const message = ctx.editedMessage;
  if (!isGroupChat(message.chat.type) || ctx.from?.id === ctx.me.id) {
    return;
  }

  if (!isChatIngestAllowed(runtime.options, message)) {
    return;
  }

  const text = getMessageText(message);
  const trimmedText = text.trim();
  const mediaSettings = getEffectiveMediaSettings(runtime.options);
  const primaryVoice = extractVoiceMetadata(message);
  const media = extractMessageMedia(message, {
    maxImageBytes: mediaSettings.maxImageBytes,
    maxPhotoDimension: mediaSettings.maxPhotoDimension,
    includeNonImagePlaceholder:
      !primaryVoice &&
      (Boolean(trimmedText) ||
        message.forward_origin !== undefined ||
        message.external_reply !== undefined),
  });

  if (
    !trimmedText &&
    !primaryVoice &&
    media.attachments.length === 0 &&
    media.placeholders.length === 0
  ) {
    return;
  }

  const threadKey = getThreadKey(message);
  const senderName = formatSenderName(message.from, message.sender_chat);
  const chatTitle = getChatTitle(message.chat);
  const replyToMessageId = getValidReplyTarget(message)?.message_id;

  const pending = enqueueThreadItem(runtime, threadKey, {
    kind: "edit",
    ctx,
    message,
    text,
    senderName,
    chatTitle,
    replyToMessageId,
    primaryVoice,
    media,
  });
  if (pending) {
    await pending;
  }
}

function schedulePassiveImagePrefetch(
  runtime: Pick<
    BotRuntime,
    "store" | "downloader" | "imagePrefetchSemaphore" | "options" | "trackTask"
  >,
  threadKey: string,
  attachments: readonly AppendChatAttachmentInput[],
): void {
  if (attachments.length === 0) {
    return;
  }
  const activeWindowMs =
    runtime.options.imagePrefetchActiveWindowMs ??
    DEFAULT_IMAGE_PREFETCH_ACTIVE_WINDOW_MS;
  if (!Number.isFinite(activeWindowMs) || activeWindowMs <= 0) {
    return;
  }
  const mediaSettings = getEffectiveMediaSettings(runtime.options);
  if (!mediaSettings.imagesEnabled) {
    return;
  }
  const lastAssistantAt = runtime.store.getLastAssistantTimestamp(threadKey);
  const nowMs = (runtime.options.imagePrefetchNowMs ?? Date.now)();
  if (lastAssistantAt === null || nowMs - lastAssistantAt > activeWindowMs) {
    return;
  }
  const maxImages =
    mediaSettings.maxImagesPerRequest ?? DEFAULT_MAX_IMAGES_PER_REQUEST;
  if (!Number.isFinite(maxImages) || maxImages <= 0) {
    return;
  }
  const limit = Math.floor(maxImages);
  const targets: AppendChatAttachmentInput[] = [];
  const seenFileUniqueIds = new Set<string>();
  for (let i = attachments.length - 1; i >= 0; i -= 1) {
    const attachment = attachments[i]!;
    if (seenFileUniqueIds.has(attachment.fileUniqueId)) {
      continue;
    }
    seenFileUniqueIds.add(attachment.fileUniqueId);
    targets.push(attachment);
    if (targets.length >= limit) {
      break;
    }
  }
  targets.reverse();

  for (const attachment of targets) {
    void runtime.trackTask(
      runtime.imagePrefetchSemaphore
        .run(async () => {
          await runtime.downloader({
            fileId: attachment.fileId,
            fileUniqueId: attachment.fileUniqueId,
            fileSize: attachment.fileSize,
          });
        })
        .catch((error) => {
          if (runtime.options.logger) {
            runtime.options.logger.debug("image_prefetch_failed", {
              threadKey,
              fileUniqueId: attachment.fileUniqueId,
              ...serializeError(error),
            });
          }
        }),
    );
  }
}

export function createBot(
  token: string,
  agent: Agent,
  store: ChatThreadStore,
  config?: BotConfig<Context>,
  options: CreateBotOptions = {},
): VesperBot {
  // Route grammY through Bun's native fetch so HTTP_PROXY / HTTPS_PROXY /
  // NO_PROXY apply to Telegram Bot API requests (grammY's Node shim defaults
  // to node-fetch, which ignores proxy environment variables).
  const botConfig: BotConfig<Context> = {
    ...config,
    client: {
      fetch,
      ...config?.client,
    },
  };
  const bot = new Bot(token, botConfig);
  const { trackTask, hasActiveTasks, drainActiveTasks } = createTaskTracker();
  const withThreadLock = options.withThreadLock ?? createThreadLockRunner();
  let pollingActive = false;
  const shouldDetachUpdates = (): boolean =>
    pollingActive || options.detachUpdates === true;

  const downloader =
    options.downloadImage ??
    createTelegramImageDownloader({
      botApi: bot.api,
      token,
      apiRoot: config?.client?.apiRoot,
      maxImageBytes: options.settingsStore
        ? () => options.settingsStore!.get().maxImageBytes
        : options.maxImageBytes,
      maxTotalImageBytesPerRequest: options.settingsStore
        ? () => options.settingsStore!.get().maxTotalImageBytesPerRequest
        : options.maxTotalImageBytesPerRequest,
      maxImagesPerRequest: options.settingsStore
        ? () => options.settingsStore!.get().maxImagesPerRequest
        : options.maxImagesPerRequest,
    });
  const audioDownloader =
    options.downloadAudio ??
    createTelegramAudioDownloader({
      botApi: bot.api,
      token,
      apiRoot: config?.client?.apiRoot,
      maxAudioBytes: options.maxAudioBytes,
    });
  const voiceTranscriptCache =
    options.voiceTranscriptCache ?? new VoiceTranscriptLruCache();
  const backgroundCompaction = new BackgroundCompactionCoordinator({
    store,
    summarizer: agent,
    trackTask,
    onError: (threadKey, error) => {
      if (options.logger) {
        options.logger.warn("background_compaction_failed", {
          threadKey,
          ...serializeError(error),
        });
      } else {
        console.warn("Failed to compact thread context in background:", error);
      }
    },
  });
  const imagePrefixCache =
    options.imagePrefixCache ?? new ImagePromptPrefixCache();
  const imagePrefetchSemaphore = createSemaphore(
    DEFAULT_IMAGE_PREFETCH_CONCURRENCY,
  );
  const proactiveWindowBuffer = new ProactiveWindowBuffer();

  const threadCoordinator = new ThreadSteeringCoordinator<ThreadQueueItem>({
    withThreadLock,
    trackTask,
    classify: (threadKey, item) =>
      classifyThreadQueueItem(runtime, threadKey, item),
    onPassive: (threadKey, item) => {
      const result = ingestThreadQueueItem(runtime, threadKey, item, {
        asTrigger: false,
      });
      if (result.insertedSeqs.length > 0) {
        scheduleProactiveShadowEvaluation(runtime, threadKey, item);
        schedulePassiveImagePrefetch(
          runtime,
          threadKey,
          result.insertedAttachments ?? [],
        );
      }
    },
    onTurn: (threadKey, initialBatch, handle) => {
      runtime.pendingProactiveEvaluations.delete(threadKey);
      return runThreadTurn(runtime, threadKey, initialBatch, handle);
    },
    onDetachedError: (threadKey, error) => {
      if (options.logger) {
        options.logger.error("thread_update_failed", {
          threadKey,
          ...serializeError(error),
        });
      } else {
        console.error(
          `Failed to process update on thread ${threadKey}:`,
          error,
        );
      }
    },
  });

  const mediaGroupBuffer = new MediaGroupBuffer<BufferedMediaGroupItem>({
    debounceMs: options.settingsStore
      ? () => options.settingsStore!.get().mediaGroupDebounceMs
      : options.mediaGroupDebounceMs,
    maxWaitMs: options.settingsStore
      ? () => options.settingsStore!.get().mediaGroupMaxWaitMs
      : options.mediaGroupMaxWaitMs,
    onError: (key, error) => {
      if (options.logger) {
        options.logger.error("media_group_failed", {
          mediaGroupKey: key,
          ...serializeError(error),
        });
      } else {
        console.error(`Failed to process media group ${key}:`, error);
      }
    },
    onFlush: async (_key, items) => {
      const first = items[0];
      if (!first) {
        return;
      }
      await threadCoordinator.enqueue(first.threadKey, {
        kind: "media_group",
        items,
      });
    },
  });

  const runtime: BotRuntime = {
    agent,
    store,
    downloader,
    audioDownloader,
    audioTranscriber: options.audioTranscriber,
    voiceTranscriptCache,
    imagePrefixCache,
    imagePrefetchSemaphore,
    isStandardTelegramApi: isStandardTelegramApiRoot(config?.client?.apiRoot),
    botToken: token,
    options,
    withThreadLock,
    trackTask,
    backgroundCompaction,
    mediaGroupBuffer,
    proactiveWindowBuffer,
    inFlightProactiveEvaluations: 0,
    inFlightProactiveThreads: new Set(),
    pendingProactiveEvaluations: new Map(),
    maxConcurrentProactiveEvals: Math.max(
      1,
      Math.trunc(
        options.maxConcurrentProactiveEvals ??
          DEFAULT_MAX_CONCURRENT_PROACTIVE_EVALS,
      ),
    ),
    threadCoordinator,
    shouldDetachUpdates,
  };

  let ownerMenuConfigured = false;
  const ensureOwnerMenuOnce = options.admin
    ? async (): Promise<void> => {
        if (ownerMenuConfigured || !options.admin) {
          return;
        }
        ownerMenuConfigured = await ensureOwnerAdminMenu(bot, options.admin);
      }
    : undefined;

  bot.on(
    [
      "message:text",
      "message:rich_message",
      "message:caption",
      "message:photo",
      "message:live_photo",
      "message:document",
      "message:video",
      "message:animation",
      "message:sticker",
      "message:voice",
      "message:forward_origin",
    ],
    (ctx) => handleIncomingMessage(runtime, ctx, ensureOwnerMenuOnce),
  );

  bot.on(
    [
      "edited_message:text",
      "edited_message:rich_message",
      "edited_message:caption",
      "edited_message:photo",
      "edited_message:live_photo",
      "edited_message:document",
      "edited_message:voice",
    ],
    (ctx) => handleEditedMessage(runtime, ctx),
  );

  bot.catch((error) => {
    if (options.logger) {
      options.logger.error("unhandled_bot_error", serializeError(error.error));
    } else {
      console.error("Unhandled bot error:", error.error);
    }
  });

  const drainPendingWork = async (): Promise<void> => {
    while (true) {
      await mediaGroupBuffer.flushAll();
      await threadCoordinator.drain();
      if (!hasActiveTasks() && !threadCoordinator.hasPendingWork()) {
        break;
      }
      await drainActiveTasks();
    }
  };

  const originalStart = bot.start.bind(bot);
  bot.start = async (startOptions) => {
    if (pollingActive) {
      await originalStart(startOptions);
      return;
    }
    pollingActive = true;
    try {
      await originalStart(startOptions);
    } finally {
      pollingActive = false;
    }
  };

  const originalStop = bot.stop.bind(bot);
  let stopLock: Promise<void> = Promise.resolve();
  bot.stop = (): Promise<void> => {
    const run = stopLock
      .catch(() => {})
      .then(async () => {
        try {
          await originalStop();
        } finally {
          await drainPendingWork();
        }
      });
    stopLock = run.catch(() => {});
    return run;
  };

  const vesperBot = bot as VesperBot;
  vesperBot.deliverReminder = (reminder: StoredReminder): Promise<void> =>
    deliverReminderToThread(
      runtime,
      bot.api,
      reminder,
      bot.isInited() ? bot.botInfo.id : undefined,
    );

  return vesperBot;
}
