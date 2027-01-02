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
  isGuestReplyAllowed,
  isReplyAllowed,
  resolveVerifiedSenderUserId,
} from "./access-control.ts";
import {
  DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT,
  DEFAULT_RUNTIME_SETTINGS,
  normalizeTriggerAlias,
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
import type { KarmaContextItem, KarmaEvaluator } from "./karma-evaluator.ts";
import {
  DEFAULT_KARMA_POLICY,
  type KarmaPolicy,
  type KarmaStore,
} from "./karma-store.ts";
import { type LogFields, type Logger, serializeError } from "./log.ts";
import { MediaGroupBuffer } from "./media-group-buffer.ts";
import {
  buildProactiveReactionPrompt,
  buildProactiveReplyGuidance,
  formatProactiveCooldownReason,
  isProactiveSkipResponse,
  parseReactionChoice,
  type ProactiveCooldownCategory,
  type ProactiveReplyAction,
} from "./proactive-live.ts";
import type {
  ProactiveTriggerOutcome,
  ProactiveTriggerStore,
} from "./proactive-store.ts";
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
import { stripStoredUserEventHeader } from "./stored-event-header.ts";
import {
  type CompactionOutcome,
  createReplyTelemetryCollector,
  formatReplyLogFields,
  type MediaResolutionStats,
  type ReplyFailedStage,
  type ReplyOutcome,
  type ReplyTelemetryCollector,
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
  extractVoiceCaptionTranscript,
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
  MAX_PLAIN_MESSAGE_CHARS,
  prepareRichMessageChunks,
  prepareSingleRichMessage,
  splitPlainTextMessage,
  truncatePlainTextMessage,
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
  getGuestThreadKey,
  getThreadKey,
  isGuestThreadKey,
  parseThreadKey,
  type StoredVoice,
  type UpdateVoiceTranscriptionInput,
  VOICE_CAPTION_SKIP_REASON,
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
  eagerAudioTranscription?: boolean | undefined;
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
  proactiveTriggerClient?: ProactiveTriggerClient | undefined;
  proactiveStore?: ProactiveTriggerStore | undefined;
  maxConcurrentProactiveEvals?: number | undefined;
  proactiveReplyDebounceMs?: number | undefined;
  nowMs?: (() => number) | undefined;
}

const DEFAULT_MAX_CONCURRENT_PROACTIVE_EVALS = 2;
const DEFAULT_PROACTIVE_REPLY_DEBOUNCE_MS = 20_000;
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
  if (!settings) return DEFAULT_KARMA_POLICY;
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
  runtime: BotRuntime,
  params: {
    threadKey: string;
    senderId: number | undefined;
    senderName: string;
    silent?: boolean | undefined;
  },
): { allowed: boolean; karmaTone?: KarmaToneGuidance | undefined } {
  const karmaStore = runtime.options.karmaStore;
  if (!karmaStore || !isKarmaApplicableSender(runtime.options, params.senderId))
    return { allowed: true };

  const decision = karmaStore.evaluateReplyAccess(
    params.senderId,
    toKarmaPolicy(runtime.options.settingsStore?.get()),
    runtime.options.karmaNowMs?.(),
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

const EMPTY_MEDIA_STATS: MediaResolutionStats = {
  activeImageCount: 0,
  cacheHits: 0,
  cacheMisses: 0,
  negativeCacheHits: 0,
  failedCount: 0,
  omittedCount: 0,
  serializedImageBytes: 0,
};

function logWithFallback(
  logger: Logger | undefined,
  level: "warn" | "error",
  event: string,
  fields: LogFields,
  consoleMessage: string,
  consoleDetail?: unknown,
): void {
  if (logger) {
    logger[level](event, fields);
  } else if (consoleDetail !== undefined) {
    console[level](consoleMessage, consoleDetail);
  } else {
    console[level](consoleMessage);
  }
}

function logErr(
  logger: Logger | undefined,
  level: "warn" | "error",
  event: string,
  msg: string,
  error: unknown,
  fields?: LogFields,
): void {
  logWithFallback(
    logger,
    level,
    event,
    { ...fields, ...serializeError(error) },
    msg,
    error,
  );
}

function appendTextSuffixToLastMessage(
  messages: AgentMessage[],
  suffix: string,
  requireUserRole = false,
): AgentMessage[] {
  const lastIndex = messages.length - 1;
  const target = lastIndex >= 0 ? messages[lastIndex] : undefined;
  if (!target || (requireUserRole && target.role !== "user")) return messages;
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

function applyKarmaToneGuidance(
  messages: AgentMessage[],
  karmaTone: KarmaToneGuidance | undefined,
): AgentMessage[] {
  if (!karmaTone?.coolTone) return messages;
  return appendTextSuffixToLastMessage(
    messages,
    karmaTone.shouldWarnOnce ? KARMA_WARN_ONCE_SUFFIX : KARMA_COOL_TONE_SUFFIX,
    true,
  );
}

function collectKarmaRecentContext(
  store: ChatThreadStore,
  threadKey: string,
  excludedSeqs: ReadonlySet<number>,
  botUsername: string | undefined,
): KarmaContextItem[] {
  const recentEvents =
    store.getThreadDetail(threadKey, 5 + excludedSeqs.size)?.recentEvents ?? [];
  const botHandle = botUsername ? `@${botUsername}` : null;
  return recentEvents
    .filter((event) => !excludedSeqs.has(event.seq))
    .slice(-5)
    .map((event): KarmaContextItem =>
      event.role === "assistant"
        ? {
            role: "assistant",
            senderName: botHandle,
            text: event.content,
          }
        : {
            role: "user",
            senderName: event.senderName,
            text: stripStoredUserEventHeader(event.content, event.senderName),
          },
    )
    .filter((item) => item.text.trim().length > 0);
}

function scheduleKarmaEvaluation(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    telegramMessageId?: number | undefined;
    senderId: number | undefined;
    senderName: string;
    botUsername: string | undefined;
    triggerMessage: string;
    excludedSeqs: ReadonlySet<number>;
  },
): void {
  const { karmaEvaluator, karmaStore, logger } = runtime.options;
  const trimmedTrigger = params.triggerMessage.trim();
  if (
    !karmaEvaluator ||
    !karmaStore ||
    !isKarmaApplicableSender(runtime.options, params.senderId) ||
    !trimmedTrigger
  ) {
    return;
  }
  const senderId = params.senderId;
  const recentContext = collectKarmaRecentContext(
    runtime.store,
    params.threadKey,
    params.excludedSeqs,
    params.botUsername,
  );
  const botAliases =
    runtime.options.settingsStore?.get().triggerAliases ??
    DEFAULT_RUNTIME_SETTINGS.triggerAliases;
  void runtime.trackTask(
    (async () => {
      try {
        const evalReq = {
          botUsername: params.botUsername,
          botAliases,
          senderName: params.senderName,
          triggerMessage: trimmedTrigger,
          recentContext,
        };
        const { result, telemetry } = karmaEvaluator.evaluateWithDetails
          ? await karmaEvaluator.evaluateWithDetails(evalReq)
          : { result: await karmaEvaluator.evaluate(evalReq), telemetry: null };
        if (telemetry !== null) {
          try {
            karmaStore.recordEvaluationLog(
              {
                threadKey: params.threadKey,
                telegramMessageId: params.telegramMessageId,
                userId: senderId,
                senderName: params.senderName,
                messageExcerpt: trimmedTrigger,
                ...telemetry,
              },
              runtime.options.karmaNowMs?.(),
            );
          } catch (error) {
            logger?.warn("karma_evaluation_log_failed", serializeError(error));
          }
        }
        if (
          !result.toxic ||
          !isKarmaApplicableSender(runtime.options, senderId)
        )
          return;
        const outcome = karmaStore.recordOffense(
          {
            userId: senderId,
            senderName: params.senderName,
            threadKey: params.threadKey,
            severity: result.severity,
            category: result.category,
            confidence: result.confidence,
            excerpt: trimmedTrigger,
          },
          toKarmaPolicy(runtime.options.settingsStore?.get()),
          runtime.options.karmaNowMs?.(),
        );
        logger?.info("karma_offense_recorded", {
          threadKey: params.threadKey,
          userId: senderId,
          severity: result.severity,
          category: result.category,
          confidence: result.confidence,
          penalty: outcome.penalty,
          scoreAfter: outcome.state.score,
          status: outcome.state.status,
        });
        if (outcome.cliffTriggered) {
          logger?.warn("karma_cliff_triggered", {
            threadKey: params.threadKey,
            userId: senderId,
            strikeCount: outcome.state.strikeCount,
            blockedUntil: outcome.state.blockedUntil,
            permanentlyBlocked: outcome.state.permanentlyBlocked,
          });
        }
      } catch (error) {
        logErr(
          logger,
          "warn",
          "karma_evaluation_failed",
          "Background karma evaluation failed:",
          error,
          { threadKey: params.threadKey, userId: senderId },
        );
      }
    })(),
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
  captionTranscript?: string | undefined;
}

interface PendingDeferredVoiceReply extends DeferredVoiceReply {
  eventSeq: number;
}

interface BaseMessageQueueItem {
  message: Message;
  text: string;
  senderName: string;
  chatTitle: string | undefined;
  replyToMessageId: number | undefined;
  media: ExtractedMediaResult;
}

type ThreadQueueItem =
  | (BaseMessageQueueItem & {
      kind: "message";
      ctx: Context & { message: Message };
      trimmedText: string;
      triggered: boolean;
      primaryVoice: ExtractedVoiceMetadata | null;
    })
  | { kind: "media_group"; items: BufferedMediaGroupItem[] }
  | (BaseMessageQueueItem & {
      kind: "late_media_group";
      ctx: Context & { message: Message };
    })
  | (BaseMessageQueueItem & {
      kind: "edit";
      ctx: Context & { editedMessage: Message };
      primaryVoice: ExtractedVoiceMetadata | null;
    });

interface PendingProactiveEvaluation {
  threadKey: string;
  epoch: number;
  chatId: number;
  topicId: number | null;
  chatTitle: string | undefined;
  senderId: number | undefined;
  senderName: string;
  botId: number;
  botUsername: string | undefined;
  targetEventSeq: number | null;
  targetEventSeqs: readonly number[];
  targetMessage: ProactiveWindowMessage;
  windowSnapshot: ProactiveWindowMessage[];
  settings: RuntimeSettings;
}

interface BotRuntime {
  bot: Bot;
  agent: Agent;
  store: ChatThreadStore;
  downloader: ImageDownloader;
  audioDownloader: AudioDownloader;
  audioTranscriber: AudioTranscriber | undefined;
  audioSemaphore: ReturnType<typeof createSemaphore>;
  inFlightVoiceTranscriptions: Map<string, Promise<void>>;
  activePromptSnapshotMaxSeq: Map<string, number>;
  backgroundVoiceAbort: AbortController;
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
  activeProactiveAborts: Map<string, AbortController>;
  lastProactiveReactAt: Map<string, number>;
  lastProactiveReplyAt: Map<string, number>;
  proactiveReplyDebounceMs: number;
  maxConcurrentProactiveEvals: number;
  stopping: boolean;
  threadCoordinator: ThreadSteeringCoordinator<ThreadQueueItem>;
  shouldDetachUpdates: () => boolean;
}

function getEffectiveAudioSettings(options: CreateBotOptions) {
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

function getEffectiveMediaSettings(options: CreateBotOptions) {
  const live = options.settingsStore?.get();
  return {
    imagesEnabled: live?.imagesEnabled ?? true,
    imageDetail: live?.imageDetail as AgentImageDetail | undefined,
    maxImageBytes: live ? live.maxImageBytes : options.maxImageBytes,
    maxPhotoDimension: live?.maxPhotoDimension,
    maxImagesPerRequest: live
      ? live.maxImagesPerRequest
      : options.maxImagesPerRequest,
    maxTotalImageBytesPerRequest: live
      ? live.maxTotalImageBytesPerRequest
      : options.maxTotalImageBytesPerRequest,
  };
}

function isMessageChatIngestAllowed(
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

function isGuestModeEnabled(options: CreateBotOptions): boolean {
  return (
    options.settingsStore?.get().guestModeEnabled ??
    DEFAULT_RUNTIME_SETTINGS.guestModeEnabled
  );
}

function getChatTitle(chat: Message["chat"]): string | undefined {
  return "title" in chat && typeof chat.title === "string"
    ? chat.title
    : undefined;
}

function formatGuestParticipantName(participant: {
  id?: number | undefined;
  first_name?: string | undefined;
  last_name?: string | undefined;
  username?: string | undefined;
}): string {
  const fullName = sanitizePromptLabel(
    [participant.first_name, participant.last_name].filter(Boolean).join(" "),
  );
  if (fullName) return fullName;
  const username = sanitizePromptLabel(participant.username, 99);
  if (username) return `@${username}`;
  return participant.id !== undefined ? `User ${participant.id}` : "User";
}

function formatGuestChatTitle(message: Message): string | undefined {
  if (message.chat.type === "private") {
    const fromId = message.from?.id;
    const chatId = message.chat.id;
    const fromName = formatGuestParticipantName(message.from ?? { id: fromId });
    const chatName = formatGuestParticipantName(message.chat);
    if (fromId === undefined || fromId === chatId) {
      return fromName;
    }
    return fromId < chatId
      ? `${fromName} & ${chatName}`
      : `${chatName} & ${fromName}`;
  }
  return getChatTitle(message.chat);
}

function getExtractMediaOptions(options: CreateBotOptions) {
  const { maxImageBytes, maxPhotoDimension } =
    getEffectiveMediaSettings(options);
  return { maxImageBytes, maxPhotoDimension };
}

function isPrivateAdminCommand(text: string): boolean {
  const cmd = text.trim().split(/\s+/, 1)[0]?.toLowerCase().split("@", 1)[0];
  return cmd === "/admin" || cmd === "/start";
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
  if (chatTitle) return chatTitle;
  const chatUsername = sanitizePromptLabel(senderChat?.username, 99);
  if (chatUsername) return `@${chatUsername}`;
  const fullName = sanitizePromptLabel(
    [from?.first_name, from?.last_name].filter(Boolean).join(" "),
  );
  if (fullName) return fullName;
  const username = sanitizePromptLabel(from?.username, 99);
  return username ? `@${username}` : "User";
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
  if (cues.length === 0) return text;
  const trimmed = text.trim();
  return trimmed ? [...cues, trimmed].join(" ") : cues.join(" ");
}

function formatKarmaTriggerText(
  media: ExtractedMediaResult,
  trimmedText: string,
  albumProgress?: { index: number; total: number },
): string {
  if (!trimmedText) return "";
  return composeMessageBody(formatMediaCues(media, albumProgress), trimmedText);
}

const MAX_REPLY_EXCERPT_CHARS = 200;
const MAX_GUEST_REPLY_EXCERPT_CHARS = 2_000;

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
  if (title) return title;
  const username =
    "username" in chat && typeof chat.username === "string"
      ? sanitizePromptLabel(chat.username, 99)
      : "";
  return username ? `@${username}` : "";
}

function formatMessageOrigin(origin: MessageOrigin): string {
  const date = formatUtcDate(origin.date);
  if (origin.type === "user") {
    return `${formatSenderName(origin.sender_user)}, ${date}`;
  }
  if (origin.type === "hidden_user") {
    const name = sanitizePromptLabel(origin.sender_user_name);
    return name ? `${name} (hidden user), ${date}` : `hidden user, ${date}`;
  }
  const label = formatOriginChatLabel(
    origin.type === "chat" ? origin.sender_chat : origin.chat,
  );
  const base = label ? `${origin.type} ${label}` : origin.type;
  const sig = sanitizePromptLabel(origin.author_signature);
  return sig ? `${base}, by ${sig}, ${date}` : `${base}, ${date}`;
}

function formatForwardAnnotation(
  message: Pick<
    Message,
    "is_automatic_forward" | "forward_origin" | "sender_chat"
  >,
): string | null {
  const origin = message.forward_origin;
  if (!origin) return null;
  if (
    message.is_automatic_forward === true &&
    origin.type === "channel" &&
    message.sender_chat?.id !== undefined &&
    message.sender_chat.id === origin.chat.id
  ) {
    const sig = sanitizePromptLabel(origin.author_signature);
    const date = formatUtcDate(origin.date);
    return sig
      ? `linked channel post, by ${sig}, ${date}`
      : `linked channel post, ${date}`;
  }
  return `forwarded from ${formatMessageOrigin(origin)}`;
}

function formatViaBot(viaBot: NonNullable<Message["via_bot"]>): string {
  const username = sanitizePromptLabel(viaBot.username, 99);
  if (username) return `via @${username}`;
  const displayName = sanitizePromptLabel(
    [viaBot.first_name, viaBot.last_name].filter(Boolean).join(" "),
  );
  return `via ${displayName || "bot"}`;
}

function getQuoteText(quote: Message["quote"]): string {
  if (!quote) return "";
  return quote.text?.trim() || extractRichTextsText(quote.rich_texts).trim();
}

function formatIncomingContent(
  message: Message,
  text: string,
  senderName: string,
  botInfo: BotIdentity,
  options?: {
    isEdited?: boolean | undefined;
    trailingColonWhenEmpty?: boolean | undefined;
    maxReplyExcerptChars?: number | undefined;
  },
): string {
  const maxReplyExcerptChars =
    options?.maxReplyExcerptChars ?? MAX_REPLY_EXCERPT_CHARS;
  const annotations: string[] = [];
  if (options?.isEdited) annotations.push("edited");
  const forwardAnn = formatForwardAnnotation(message);
  if (forwardAnn) annotations.push(forwardAnn);
  if (message.via_bot) annotations.push(formatViaBot(message.via_bot));

  const replyTo = getValidReplyTarget(message);
  if (replyTo) {
    const replyBaseName =
      replyTo.from?.id === botInfo.id
        ? botInfo.username
          ? `@${sanitizePromptLabel(botInfo.username, 99)}`
          : "you"
        : formatSenderName(replyTo.from, replyTo.sender_chat);
    const replyMeta: string[] = [];
    const replyForward = formatForwardAnnotation(replyTo);
    if (replyForward) replyMeta.push(replyForward);
    if (replyTo.guest_bot_caller_user) {
      replyMeta.push(
        `triggered by ${formatSenderName(replyTo.guest_bot_caller_user)}`,
      );
    }
    const replyTargetName =
      replyMeta.length > 0
        ? `${replyBaseName} (${replyMeta.join("; ")})`
        : replyBaseName;
    const excerpt = sanitizePromptQuote(
      (!message.external_reply ? getQuoteText(message.quote) : "") ||
        getMessageText(replyTo),
      maxReplyExcerptChars,
    );
    const replyLabel = excerpt
      ? `${replyTargetName}: "${excerpt}"`
      : replyTo.voice
        ? `${replyTargetName} [voice ${formatVoiceDuration(replyTo.voice.duration)}]`
        : replyTo.video_note
          ? `${replyTargetName} [video note ${formatVoiceDuration(replyTo.video_note.duration)}]`
          : replyTargetName;
    annotations.push(`reply to ${replyLabel}`);
  }

  if (message.external_reply) {
    const extOrigin = formatMessageOrigin(message.external_reply.origin);
    const extQuote = sanitizePromptQuote(
      getQuoteText(message.quote),
      maxReplyExcerptChars,
    );
    annotations.push(
      `external reply to ${extQuote ? `${extOrigin}: "${extQuote}"` : extOrigin}`,
    );
  }

  const prefix =
    annotations.length > 0
      ? `${senderName} (${annotations.join("; ")})`
      : senderName;
  if (text) return `${prefix}: ${text}`;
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
  for (const a of media.attachments) {
    if (a.kind === "photo") {
      cues.push(`[${a.hasSpoiler ? "spoiler photo" : "photo"}${counter}]`);
    } else if (a.kind === "document") {
      const p = `${a.hasSpoiler ? "spoiler image" : "image"}${counter}`;
      const name = sanitizePromptLabel(a.fileName);
      cues.push(name ? `[${p}: ${name}]` : `[${p}]`);
    } else if (a.kind === "sticker") {
      cues.push("[sticker]");
    }
  }
  cues.push(...media.placeholders);
  return cues;
}

function formatReferencedMediaCues(
  prefix: "replied" | "external replied",
  media: ExtractedMediaResult,
): { cues: string[]; attachments: ExtractedImageAttachment[] } {
  const cues = media.attachments.map((a) => {
    if (a.kind === "photo" || a.kind === "sticker")
      return `[${prefix} ${a.kind}]`;
    const name = sanitizePromptLabel(a.fileName);
    const suffix = a.kind === "document_thumbnail" ? " (preview)" : "";
    return name
      ? `[${prefix} image: ${name}${suffix}]`
      : `[${prefix} image${suffix}]`;
  });
  if (media.attachments.length === 0) cues.push(...media.placeholders);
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

const LEADING_ALIAS_TOKEN_PATTERN =
  /^([\p{L}\p{N}][\p{L}\p{N}\p{M}_-]*)(?=$|[\s,;:!?—–…)]|\.(?!\p{L}|\p{N}))/u;

const NON_ALIAS_ENTITY_TYPES = new Set<MessageEntity["type"]>([
  "mention",
  "text_mention",
  "bot_command",
  "url",
  "text_link",
  "email",
  "hashtag",
  "cashtag",
  "code",
  "pre",
]);

function matchesLeadingTriggerAlias(
  text: string,
  entities: readonly MessageEntity[],
  triggerAliases: readonly string[],
): boolean {
  if (triggerAliases.length === 0 || text.length === 0) return false;
  const leadingWhitespaceLen = text.length - text.trimStart().length;
  const trimmed = text.slice(leadingWhitespaceLen);
  if (trimmed.length === 0) return false;

  const match = LEADING_ALIAS_TOKEN_PATTERN.exec(trimmed);
  if (!match) return false;

  const rawToken = match[1]!;
  const tokenStart = leadingWhitespaceLen;
  const tokenEnd = tokenStart + rawToken.length;

  const blockedByEntity = entities.some(
    (entity) =>
      NON_ALIAS_ENTITY_TYPES.has(entity.type) &&
      entity.offset < tokenEnd &&
      entity.offset + entity.length > tokenStart,
  );
  if (blockedByEntity) return false;

  const normalizedToken = normalizeTriggerAlias(rawToken);
  return triggerAliases.some(
    (alias) => normalizeTriggerAlias(alias) === normalizedToken,
  );
}

function isBotTriggered(
  message: Message,
  text: string,
  entities: readonly MessageEntity[],
  botInfo: BotIdentity,
  triggerAliases: readonly string[] = DEFAULT_RUNTIME_SETTINGS.triggerAliases,
): boolean {
  if (message.forward_origin !== undefined) return false;
  const lowerBotHandle = botInfo.username
    ? `@${botInfo.username.toLowerCase()}`
    : null;
  const mentioned = entities.some((entity) => {
    if (entity.type === "text_mention") return entity.user.id === botInfo.id;
    if (!lowerBotHandle) return false;
    const entityText = text
      .slice(entity.offset, entity.offset + entity.length)
      .toLowerCase();
    return (
      (entity.type === "mention" && entityText === lowerBotHandle) ||
      (entity.type === "bot_command" && entityText.endsWith(lowerBotHandle))
    );
  });
  return (
    mentioned ||
    getValidReplyTarget(message)?.from?.id === botInfo.id ||
    matchesLeadingTriggerAlias(text, entities, triggerAliases)
  );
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

export interface EnsureBotSettingsOptions {
  desiredGuestQueries?: boolean | undefined;
  allowDisableGuestQueries?: boolean | undefined;
  logger?: Logger | undefined;
}

export interface EnsureBotSettingsResult {
  botInfo: BotFullInfo;
  updated: boolean;
  groupUpdated: boolean;
  guestUpdated: boolean;
  guestSettingsWarning: string | null;
}

const FRAGMENT_USERNAME_ERROR_TOKEN =
  "BOT_GUESTCHAT_FRAGMENT_USERNAME_REQUIRED";
const GUEST_TELEGRAM_ENABLED_LOCAL_DISABLED_NOTICE =
  "Guest Mode is enabled in Telegram for this bot, but turned off in Vesper settings. Enable Guest Mode below to start handling guest chats, or tap Re-apply Telegram Settings above to disable it in Telegram.";

function formatGuestSettingsError(error: unknown, desired: boolean): string {
  const detail =
    error instanceof GrammyError
      ? error.description
      : error instanceof Error
        ? error.message
        : String(error);
  if (detail.includes(FRAGMENT_USERNAME_ERROR_TOKEN)) {
    return "Telegram requires a collectible Fragment username assigned to this bot to enable Guest Mode via the Bot API (BOT_GUESTCHAT_FRAGMENT_USERNAME_REQUIRED).";
  }
  return `Failed to ${desired ? "enable" : "disable"} Guest Mode in Telegram: ${detail}`;
}

export async function syncGuestModeBotSetting(
  bot: Bot,
  desired: boolean,
  options?: {
    logger?: Logger | undefined;
    fallbackBotInfo?: BotFullInfo | undefined;
  },
): Promise<{
  botInfo: BotFullInfo | undefined;
  updated: boolean;
  guestSettingsWarning: string | null;
}> {
  let initial: BotFullInfo;
  try {
    initial = await bot.api.getMe();
  } catch (error) {
    const warning = formatGuestSettingsError(error, desired);
    logErr(
      options?.logger,
      "warn",
      "guest_settings_sync_failed",
      "Failed to read Telegram bot settings before Guest Mode sync:",
      error,
      { desiredGuestQueries: desired },
    );
    return {
      botInfo: options?.fallbackBotInfo,
      updated: false,
      guestSettingsWarning: warning,
    };
  }

  const liveGuest = Boolean(initial.supports_guest_queries);
  if (liveGuest === desired) {
    return { botInfo: initial, updated: false, guestSettingsWarning: null };
  }

  try {
    await bot.api.setMySettings({ supports_guest_queries: desired });
  } catch (error) {
    const warning = formatGuestSettingsError(error, desired);
    logErr(
      options?.logger,
      "warn",
      "guest_settings_sync_failed",
      "Failed to sync Telegram Guest Mode setting:",
      error,
      { desiredGuestQueries: desired, liveGuestQueries: liveGuest },
    );
    return {
      botInfo: initial,
      updated: false,
      guestSettingsWarning: warning,
    };
  }

  try {
    const botInfo = await bot.api.getMe();
    return { botInfo, updated: true, guestSettingsWarning: null };
  } catch (error) {
    logErr(
      options?.logger,
      "warn",
      "guest_settings_refresh_failed",
      "Guest Mode updated in Telegram, but refreshing getMe failed:",
      error,
      { desiredGuestQueries: desired },
    );
    return {
      botInfo: { ...initial, supports_guest_queries: desired },
      updated: true,
      guestSettingsWarning: null,
    };
  }
}

export async function ensureGroupBotSettings(
  bot: Bot,
  options?: EnsureBotSettingsOptions,
): Promise<EnsureBotSettingsResult> {
  const initial = await bot.api.getMe();
  let groupUpdated = false;
  let guestUpdated = false;
  let guestSettingsWarning: string | null = null;

  if (!initial.can_join_groups || !initial.can_read_all_group_messages) {
    await bot.api.setMySettings({
      can_join_groups: true,
      can_read_all_group_messages: true,
    });
    groupUpdated = true;
  }

  const desiredGuest = options?.desiredGuestQueries;
  if (desiredGuest !== undefined) {
    const liveGuest = Boolean(initial.supports_guest_queries);
    if (desiredGuest !== liveGuest) {
      if (!desiredGuest && !options?.allowDisableGuestQueries) {
        guestSettingsWarning = GUEST_TELEGRAM_ENABLED_LOCAL_DISABLED_NOTICE;
      } else {
        try {
          await bot.api.setMySettings({ supports_guest_queries: desiredGuest });
          guestUpdated = true;
        } catch (error) {
          guestSettingsWarning = formatGuestSettingsError(error, desiredGuest);
          logErr(
            options?.logger,
            "warn",
            "guest_settings_sync_failed",
            "Failed to sync Telegram Guest Mode setting:",
            error,
            { desiredGuestQueries: desiredGuest, liveGuestQueries: liveGuest },
          );
        }
      }
    }
  }

  const botInfo =
    groupUpdated || guestUpdated ? await bot.api.getMe() : initial;
  return {
    botInfo,
    updated: groupUpdated || guestUpdated,
    groupUpdated,
    guestUpdated,
    guestSettingsWarning,
  };
}

type SentTelegramMessage = Message.RichMessageMessage | Message.TextMessage;

function makeReplyParams(messageId: number) {
  return {
    reply_parameters: {
      message_id: messageId,
      allow_sending_without_reply: true,
    },
  };
}

async function sendRichOrPlainChunks(params: {
  text: string;
  logger: Logger | undefined;
  fallbackEvent: string;
  fallbackConsoleMessage: string;
  fallbackFields: LogFields;
  sendRich: (
    markdown: string,
    isFirst: boolean,
  ) => Promise<Message.RichMessageMessage>;
  sendPlain: (chunk: string, isFirst: boolean) => Promise<Message.TextMessage>;
}): Promise<{
  empty: boolean;
  firstSentMessage: SentTelegramMessage | undefined;
}> {
  let firstSentMessage: SentTelegramMessage | undefined;
  const sendPlainList = async (chunks: readonly string[]): Promise<void> => {
    for (const chunk of chunks) {
      const sent = await params.sendPlain(
        chunk,
        firstSentMessage === undefined,
      );
      firstSentMessage ??= sent;
    }
  };

  const richChunks = prepareRichMessageChunks(params.text);
  if (richChunks.length === 0) {
    const plainChunks = splitPlainTextMessage(params.text);
    if (plainChunks.length === 0) {
      return { empty: true, firstSentMessage: undefined };
    }
    await sendPlainList(plainChunks);
    return { empty: false, firstSentMessage };
  }

  for (const [index, chunk] of richChunks.entries()) {
    try {
      const sent = await params.sendRich(chunk, firstSentMessage === undefined);
      firstSentMessage ??= sent;
    } catch (error) {
      if (!(error instanceof GrammyError && error.error_code === 400)) {
        throw error;
      }
      const details: LogFields = {
        ...params.fallbackFields,
        chunkIndex: index,
        errorCode: error.error_code,
        description: error.description,
      };
      logWithFallback(
        params.logger,
        "warn",
        params.fallbackEvent,
        details,
        params.fallbackConsoleMessage,
        details,
      );
      const fallbackChunks = splitPlainTextMessage(chunk);
      await sendPlainList(
        fallbackChunks.length > 0
          ? fallbackChunks
          : splitPlainTextMessage(params.text),
      );
    }
  }

  return { empty: false, firstSentMessage };
}

const OVERDUE_REMINDER_NOTE_THRESHOLD_MS = 2 * 60_000;

function formatReminderMarkdown(
  reminder: StoredReminder,
  nowMs: number,
): string {
  const trimmedCreator = sanitizePromptLabel(reminder.createdByName);
  const parts = [
    trimmedCreator ? `**Reminder** (from ${trimmedCreator})` : "**Reminder**",
    reminder.message.trim(),
  ];
  if (nowMs - reminder.dueAt > OVERDUE_REMINDER_NOTE_THRESHOLD_MS) {
    const utcTimestamp = new Date(reminder.dueAt)
      .toISOString()
      .replace("T", " ")
      .slice(0, 16);
    parts.push(`_(scheduled for ${utcTimestamp} UTC)_`);
  }
  return parts.join("\n\n");
}

async function deliverReminderToThread(
  runtime: BotRuntime,
  api: Bot["api"],
  reminder: StoredReminder,
  botId?: number | undefined,
): Promise<void> {
  await runtime.trackTask(
    runtime.withThreadLock(reminder.threadKey, async () => {
      const formatted = formatReminderMarkdown(reminder, Date.now());
      const topicOpts =
        reminder.topicId !== null
          ? { message_thread_id: reminder.topicId }
          : undefined;
      const replyOpts =
        reminder.replyToMessageId !== null
          ? makeReplyParams(reminder.replyToMessageId)
          : undefined;
      const firstChunkOptions: Parameters<Bot["api"]["sendMessage"]>[2] =
        topicOpts || replyOpts ? { ...topicOpts, ...replyOpts } : undefined;

      const { empty, firstSentMessage } = await sendRichOrPlainChunks({
        text: formatted,
        logger: runtime.options.logger,
        fallbackEvent: "reminder_rich_message_fallback",
        fallbackConsoleMessage:
          "Reminder rich message rejected, falling back to plain text:",
        fallbackFields: {
          threadKey: reminder.threadKey,
          reminderId: reminder.id,
        },
        sendRich: (markdown, isFirst) =>
          api.sendRichMessage(
            reminder.chatId,
            { markdown },
            isFirst ? firstChunkOptions : topicOpts,
          ),
        sendPlain: (chunk, isFirst) =>
          api.sendMessage(
            reminder.chatId,
            chunk,
            isFirst ? firstChunkOptions : topicOpts,
          ),
      });
      if (empty) return;

      persistAssistantEvent(runtime, {
        threadKey: reminder.threadKey,
        content: formatted,
        sentMessage: firstSentMessage,
        botId,
        replyToMessageId: reminder.replyToMessageId,
      });
    }),
  );
}

function resolveCachedVoiceTranscript(
  runtime: BotRuntime,
  threadKey: string,
  epoch: number,
  fileUniqueId: string,
): string | null {
  const fromCache = runtime.voiceTranscriptCache.get(
    threadKey,
    epoch,
    fileUniqueId,
  );
  if (fromCache !== undefined) return fromCache;
  const fromDb = runtime.store.findCachedTranscriptInThread(
    threadKey,
    fileUniqueId,
  );
  if (fromDb !== null) {
    runtime.voiceTranscriptCache.set(threadKey, epoch, fileUniqueId, fromDb);
  }
  return fromDb;
}

function toVoiceInput(
  voice: Pick<
    ExtractedVoiceMetadata,
    "fileId" | "fileUniqueId" | "duration" | "fileSize" | "mimeType"
  >,
  sourceRole: AttachmentSourceRole,
  originTelegramMessageId: number | undefined,
  extra: Omit<
    AppendChatVoiceInput,
    | "fileId"
    | "fileUniqueId"
    | "duration"
    | "fileSize"
    | "mimeType"
    | "sourceRole"
    | "originTelegramMessageId"
  >,
): AppendChatVoiceInput {
  return {
    fileId: voice.fileId,
    fileUniqueId: voice.fileUniqueId,
    duration: voice.duration,
    fileSize: voice.fileSize,
    mimeType: voice.mimeType,
    sourceRole,
    originTelegramMessageId,
    ...extra,
  };
}

function buildVoiceInput(
  runtime: BotRuntime,
  threadKey: string,
  epoch: number,
  voice: ExtractedVoiceMetadata,
  sourceRole: AttachmentSourceRole,
  originTelegramMessageId: number | undefined,
  captionTranscript?: string | null,
): AppendChatVoiceInput {
  if (captionTranscript) {
    return toVoiceInput(voice, sourceRole, originTelegramMessageId, {
      transcriptStatus: "skipped",
      transcriptText: sourceRole === "reply" ? captionTranscript : null,
      transcriptError: VOICE_CAPTION_SKIP_REASON,
    });
  }
  const cached = resolveCachedVoiceTranscript(
    runtime,
    threadKey,
    epoch,
    voice.fileUniqueId,
  );
  return toVoiceInput(
    voice,
    sourceRole,
    originTelegramMessageId,
    cached !== null
      ? { transcriptStatus: "done", transcriptText: cached }
      : { transcriptStatus: "pending" },
  );
}

function isVoiceEligibleForTranscription(voice: StoredVoice): boolean {
  return (
    voice.transcriptStatus === "pending" ||
    (voice.transcriptStatus === "failed_transient" &&
      voice.transcriptAttempts < MAX_VOICE_TRANSIENT_ATTEMPTS)
  );
}

function getEffectiveMaxAudioBytes(
  runtime: BotRuntime,
  audioSettings: ReturnType<typeof getEffectiveAudioSettings>,
): number {
  return runtime.isStandardTelegramApi
    ? Math.min(
        audioSettings.maxAudioBytes,
        TELEGRAM_STANDARD_API_MAX_FILE_BYTES,
      )
    : audioSettings.maxAudioBytes;
}

function getVoiceSkipReason(
  voice: StoredVoice,
  maxAudioDurationSec: number,
  effectiveMaxBytes: number,
): "too_long" | "too_large" | null {
  if (voice.duration > maxAudioDurationSec) return "too_long";
  if (voice.fileSize !== undefined && voice.fileSize > effectiveMaxBytes) {
    return "too_large";
  }
  return null;
}

function getInFlightVoiceKey(
  threadKey: string,
  epoch: number,
  fileUniqueId: string,
): string {
  return `${threadKey}:${epoch}:${fileUniqueId}`;
}

function hasFrozenPrefixWithoutTranscript(
  voice: StoredVoice,
  epoch: number,
  sanitizedText: string,
): boolean {
  if (voice.prefixRenderedLine == null || voice.prefixRenderedEpoch !== epoch) {
    return false;
  }
  if (voice.sourceRole !== "primary") {
    return true;
  }
  return (
    voice.prefixRenderedLine !==
    `[voice ${formatVoiceDuration(voice.duration)}]: ${sanitizedText}`
  );
}

function applyVoiceTranscriptionUpdate(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    epoch: number;
    voice: StoredVoice;
    update: UpdateVoiceTranscriptionInput;
    tailTriggerSeq?: number | undefined;
    attachedTailUniqueIds?: Set<string> | undefined;
    isP2Voice?: boolean | undefined;
  },
): boolean {
  const currentEpoch = runtime.store.getThreadEpoch(params.threadKey);
  const lastAssistantSeq = runtime.store.getLastAssistantSeqInEpoch(
    params.threadKey,
  );
  const activeMaxSeq = runtime.activePromptSnapshotMaxSeq.get(params.threadKey);
  const isInCommittedAssistantPrefix =
    lastAssistantSeq !== null && params.voice.eventSeq < lastAssistantSeq;
  const shouldPreservePrefix =
    isInCommittedAssistantPrefix ||
    (activeMaxSeq !== undefined && params.voice.eventSeq <= activeMaxSeq);
  const updated = runtime.store.updateVoiceTranscription(
    params.voice.id,
    shouldPreservePrefix
      ? { ...params.update, preserveRenderedPrefixForEpoch: currentEpoch }
      : params.update,
  );
  if (!updated) {
    return false;
  }
  const sanitizedText = params.update.transcriptText
    ? sanitizeVoiceTranscript(params.update.transcriptText)
    : "";
  if (params.update.transcriptStatus !== "done" || sanitizedText.length === 0) {
    return true;
  }
  if (
    params.voice.sourceRole === "primary" &&
    params.voice.telegramMessageId !== undefined
  ) {
    runtime.proactiveWindowBuffer.mergeVoiceTranscript(
      params.threadKey,
      params.voice.telegramMessageId,
      sanitizedText,
      currentEpoch,
    );
  }
  if (
    isInCommittedAssistantPrefix &&
    params.tailTriggerSeq !== undefined &&
    params.attachedTailUniqueIds !== undefined &&
    !params.attachedTailUniqueIds.has(params.voice.fileUniqueId)
  ) {
    runtime.store.attachVoicesToEvent(params.tailTriggerSeq, [
      toVoiceInput(
        params.voice,
        "reply",
        params.voice.telegramMessageId ?? params.voice.originTelegramMessageId,
        {
          transcriptStatus: "done",
          transcriptText: params.update.transcriptText,
          ...(params.isP2Voice
            ? {}
            : {
                prefixRenderedLine: `[earlier voice ${formatVoiceDuration(params.voice.duration)}]: ${sanitizedText}`,
                prefixRenderedEpoch: currentEpoch,
              }),
        },
      ),
    ]);
    params.attachedTailUniqueIds.add(params.voice.fileUniqueId);
  }
  return true;
}

function attachFrozenDoneVoiceIfNeeded(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    epoch: number;
    voice: StoredVoice;
    tailTriggerSeq: number | undefined;
    attachedTailUniqueIds: Set<string>;
    isP2Voice: boolean;
  },
): void {
  if (
    params.tailTriggerSeq === undefined ||
    params.voice.transcriptStatus !== "done" ||
    params.attachedTailUniqueIds.has(params.voice.fileUniqueId)
  ) {
    return;
  }
  const lastAssistantSeq = runtime.store.getLastAssistantSeqInEpoch(
    params.threadKey,
  );
  if (lastAssistantSeq === null || params.voice.eventSeq >= lastAssistantSeq) {
    return;
  }
  const sanitizedText = sanitizeVoiceTranscript(
    params.voice.transcriptText ?? "",
  );
  if (
    sanitizedText.length === 0 ||
    !hasFrozenPrefixWithoutTranscript(params.voice, params.epoch, sanitizedText)
  ) {
    return;
  }
  runtime.store.attachVoicesToEvent(params.tailTriggerSeq, [
    toVoiceInput(
      params.voice,
      "reply",
      params.voice.telegramMessageId ?? params.voice.originTelegramMessageId,
      {
        transcriptStatus: "done",
        transcriptText: params.voice.transcriptText,
        ...(params.isP2Voice
          ? {}
          : {
              prefixRenderedLine: `[earlier voice ${formatVoiceDuration(params.voice.duration)}]: ${sanitizedText}`,
              prefixRenderedEpoch: params.epoch,
            }),
      },
    ),
  ]);
  params.attachedTailUniqueIds.add(params.voice.fileUniqueId);
}

function startVoiceTranscriptionJob(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    epoch: number;
    fileUniqueId: string;
    primary: StoredVoice;
    voices: readonly StoredVoice[];
    model: string;
    transcriber: AudioTranscriber;
    signal?: AbortSignal | undefined;
    tailTriggerSeq?: number | undefined;
    attachedTailUniqueIds?: Set<string> | undefined;
    p2VoiceIds?: ReadonlySet<number> | undefined;
    onResult?: (outcome: {
      transcribedCount: number;
      failedCount: number;
    }) => void;
  },
): Promise<void> {
  const dedupKey = getInFlightVoiceKey(
    params.threadKey,
    params.epoch,
    params.fileUniqueId,
  );
  const isAborted = (): boolean =>
    params.signal !== undefined && (params.signal.aborted || runtime.stopping);

  const updateJobVoices = (
    transcriptStatus: UpdateVoiceTranscriptionInput["transcriptStatus"],
    transcriptText: string | null,
    transcriptError: string | null,
  ): { updatedCount: number; anyVoiceExists: boolean } => {
    let updatedCount = 0;
    let anyVoiceExists = false;
    for (const voice of params.voices) {
      const latest = runtime.store
        .getVoicesForEventSeq(voice.eventSeq)
        .find((v) => v.id === voice.id);
      if (!latest) {
        continue;
      }
      anyVoiceExists = true;
      if (!isVoiceEligibleForTranscription(latest)) {
        continue;
      }
      if (
        applyVoiceTranscriptionUpdate(runtime, {
          threadKey: params.threadKey,
          epoch: params.epoch,
          voice: latest,
          update: {
            transcriptStatus,
            transcriptText,
            transcriptError,
            incrementAttempts: true,
          },
          tailTriggerSeq: params.tailTriggerSeq,
          attachedTailUniqueIds: params.attachedTailUniqueIds,
          isP2Voice: params.p2VoiceIds?.has(latest.id),
        })
      ) {
        updatedCount += 1;
      }
    }
    return { updatedCount, anyVoiceExists };
  };

  let jobPromise!: Promise<void>;
  jobPromise = runtime.audioSemaphore
    .run(async () => {
      if (isAborted()) return;
      const download = await runtime.audioDownloader(
        params.primary,
        params.signal,
      );
      if (isAborted()) return;
      if (!download.ok) {
        const { updatedCount } = updateJobVoices(
          download.kind === "too_large"
            ? "skipped"
            : download.kind === "permanent"
              ? "failed_permanent"
              : "failed_transient",
          null,
          download.reason,
        );
        params.onResult?.({
          transcribedCount: 0,
          failedCount: download.kind === "too_large" ? 0 : updatedCount,
        });
        return;
      }
      try {
        const result = await params.transcriber.transcribe({
          bytes: download.bytes,
          format: download.format,
          mimeType: download.mimeType,
          fileName: download.fileName,
          durationSec: params.primary.duration,
          model: params.model,
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        if (isAborted()) return;
        const sanitized = sanitizeVoiceTranscript(
          result.text,
          DEFAULT_MAX_TRANSCRIPT_CHARS,
        );
        if (sanitized.length === 0) {
          updateJobVoices("skipped", null, "no_speech");
        } else {
          const currentEpoch = runtime.store.getThreadEpoch(params.threadKey);
          const { updatedCount, anyVoiceExists } = updateJobVoices(
            "done",
            sanitized,
            null,
          );
          if (anyVoiceExists) {
            runtime.voiceTranscriptCache.set(
              params.threadKey,
              currentEpoch,
              params.fileUniqueId,
              sanitized,
            );
          }
          if (updatedCount > 0) {
            params.onResult?.({
              transcribedCount: updatedCount,
              failedCount: 0,
            });
          }
        }
      } catch (error) {
        if (isAborted()) return;
        const kind =
          error instanceof AudioTranscriptionError ? error.kind : "transient";
        const safeError =
          error instanceof Error && error.message.trim().length > 0
            ? error.message.trim()
            : "transcription failed";
        logWithFallback(
          runtime.options.logger,
          "warn",
          "voice_transcription_failed",
          {
            threadKey: params.threadKey,
            fileUniqueId: params.fileUniqueId,
            kind,
            error: safeError,
          },
          `Voice transcription failed (${params.fileUniqueId}, ${kind}): ${safeError}`,
        );
        const { updatedCount } = updateJobVoices(
          kind === "permanent" ? "failed_permanent" : "failed_transient",
          null,
          safeError,
        );
        params.onResult?.({
          transcribedCount: 0,
          failedCount: updatedCount,
        });
      }
    })
    .finally(() => {
      if (runtime.inFlightVoiceTranscriptions.get(dedupKey) === jobPromise) {
        runtime.inFlightVoiceTranscriptions.delete(dedupKey);
      }
    });

  runtime.inFlightVoiceTranscriptions.set(dedupKey, jobPromise);
  return jobPromise;
}

function schedulePassiveEagerVoiceTranscription(
  runtime: BotRuntime,
  threadKey: string,
  item: ThreadQueueItem,
  insertedSeqs: readonly number[],
): boolean {
  if (
    !runtime.options.eagerAudioTranscription ||
    runtime.stopping ||
    runtime.backgroundVoiceAbort.signal.aborted
  ) {
    return false;
  }
  const audioSettings = getEffectiveAudioSettings(runtime.options);
  const transcriber = runtime.audioTranscriber;
  if (!audioSettings.audioEnabled || !transcriber) {
    return false;
  }

  const eligibleVoices = insertedSeqs.flatMap((seq) =>
    runtime.store
      .getVoicesForEventSeq(seq)
      .filter(isVoiceEligibleForTranscription),
  );
  if (eligibleVoices.length === 0) {
    return false;
  }

  const epoch = runtime.store.getThreadEpoch(threadKey);
  const effectiveMaxBytes = getEffectiveMaxAudioBytes(runtime, audioSettings);
  const groupsByUniqueId = new Map<
    string,
    { fileUniqueId: string; primary: StoredVoice; voices: StoredVoice[] }
  >();

  for (const voice of eligibleVoices) {
    const skipReason = getVoiceSkipReason(
      voice,
      audioSettings.maxAudioDurationSec,
      effectiveMaxBytes,
    );
    if (skipReason) {
      applyVoiceTranscriptionUpdate(runtime, {
        threadKey,
        epoch,
        voice,
        update: {
          transcriptStatus: "skipped",
          transcriptText: null,
          transcriptError: skipReason,
        },
      });
      continue;
    }

    const cached = resolveCachedVoiceTranscript(
      runtime,
      threadKey,
      epoch,
      voice.fileUniqueId,
    );
    if (cached !== null) {
      applyVoiceTranscriptionUpdate(runtime, {
        threadKey,
        epoch,
        voice,
        update: {
          transcriptStatus: "done",
          transcriptText: cached,
          transcriptError: null,
        },
      });
      continue;
    }

    const existingGroup = groupsByUniqueId.get(voice.fileUniqueId);
    if (existingGroup) {
      existingGroup.voices.push(voice);
    } else {
      groupsByUniqueId.set(voice.fileUniqueId, {
        fileUniqueId: voice.fileUniqueId,
        primary: voice,
        voices: [voice],
      });
    }
  }

  if (groupsByUniqueId.size === 0) {
    return false;
  }

  const primaryPromises: Promise<void>[] = [];
  const signal = runtime.backgroundVoiceAbort.signal;

  for (const group of groupsByUniqueId.values()) {
    const dedupKey = getInFlightVoiceKey(threadKey, epoch, group.fileUniqueId);
    const existingPromise = runtime.inFlightVoiceTranscriptions.get(dedupKey);
    const jobPromise = existingPromise
      ? runtime.trackTask(
          existingPromise
            .catch(() => {})
            .then(() => {
              if (signal.aborted || runtime.stopping) return;
              const currentEpoch = runtime.store.getThreadEpoch(threadKey);
              if (currentEpoch !== epoch) return;
              const cached = resolveCachedVoiceTranscript(
                runtime,
                threadKey,
                currentEpoch,
                group.fileUniqueId,
              );
              if (cached === null) return;
              for (const voice of group.voices) {
                const latest = runtime.store
                  .getVoicesForEventSeq(voice.eventSeq)
                  .find((v) => v.id === voice.id);
                if (!latest || !isVoiceEligibleForTranscription(latest)) {
                  continue;
                }
                applyVoiceTranscriptionUpdate(runtime, {
                  threadKey,
                  epoch: currentEpoch,
                  voice: latest,
                  update: {
                    transcriptStatus: "done",
                    transcriptText: cached,
                    transcriptError: null,
                  },
                });
              }
            }),
        )
      : runtime.trackTask(
          startVoiceTranscriptionJob(runtime, {
            threadKey,
            epoch,
            fileUniqueId: group.fileUniqueId,
            primary: group.primary,
            voices: group.voices,
            model: audioSettings.transcriptionModel,
            transcriber,
            signal,
          }).catch((error) => {
            logErr(
              runtime.options.logger,
              "warn",
              "eager_voice_transcription_failed",
              "Background eager voice transcription failed:",
              error,
              { threadKey, fileUniqueId: group.fileUniqueId },
            );
          }),
        );

    if (group.voices.some((v) => v.sourceRole === "primary")) {
      primaryPromises.push(jobPromise);
    }
  }

  if (primaryPromises.length === 0) {
    return false;
  }

  const maxInsertedSeq = Math.max(...insertedSeqs);
  void runtime.trackTask(
    Promise.allSettled(primaryPromises).then(() => {
      if (runtime.stopping || signal.aborted) return;
      if (runtime.store.getThreadEpoch(threadKey) !== epoch) return;
      const lastAssistantSeq =
        runtime.store.getLastAssistantSeqInEpoch(threadKey);
      if (lastAssistantSeq !== null && lastAssistantSeq > maxInsertedSeq) {
        return;
      }
      scheduleProactiveEvaluation(runtime, threadKey, item, insertedSeqs);
    }),
  );
  return true;
}

async function resolveVoicesForTrigger(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    prep: UnpreparedBatchState;
    resolvedDeferredVoices: ReadonlyMap<number, StoredVoice>;
    includePassiveLookback?: boolean | undefined;
    now: () => number;
  },
): Promise<VoiceResolutionStats> {
  const startedAt = params.now();
  const stats: VoiceResolutionStats = {
    durationMs: 0,
    candidateCount: 0,
    transcribedCount: 0,
    cacheHitCount: 0,
    failedCount: 0,
  };
  const makeStats = (): VoiceResolutionStats => ({
    ...stats,
    durationMs: Math.max(0, params.now() - startedAt),
  });

  const { threadKey, prep, resolvedDeferredVoices } = params;
  const epoch = runtime.store.getThreadEpoch(threadKey);
  const eager = runtime.options.eagerAudioTranscription === true;

  // Re-attach any deferred replied-to voice if its original event was already evicted,
  // preserving snapshotted terminal statuses and avoiding duplicate attachments.
  if (prep.deferredVoiceReplies.length > 0) {
    reattachEvictedDeferredMedia(
      runtime,
      threadKey,
      prep.deferredVoiceReplies,
      resolvedDeferredVoices,
      [],
      new Set(),
    );
  }

  const audioSettings = getEffectiveAudioSettings(runtime.options);
  const transcriber = runtime.audioTranscriber;
  if (!audioSettings.audioEnabled || !transcriber) return makeStats();

  const prioritized: StoredVoice[] = [];
  const p2DoneVoices: StoredVoice[] = [];
  const seenVoiceIds = new Set<number>();
  const p2VoiceIds = new Set<number>();
  const addCandidate = (
    voice: StoredVoice | null | undefined,
    isP2 = false,
  ): void => {
    if (!voice) return;
    if (isP2) p2VoiceIds.add(voice.id);
    if (seenVoiceIds.has(voice.id)) return;
    seenVoiceIds.add(voice.id);
    if (isVoiceEligibleForTranscription(voice)) {
      prioritized.push(voice);
    } else if (isP2 && voice.transcriptStatus === "done") {
      p2DoneVoices.push(voice);
    }
  };

  // P1: Triggering event's own primary voice(s); P2: replied/external_reply voices.
  const effectiveTriggerSeqs = Array.from(prep.triggerEventSeqs);
  const triggerVoices = effectiveTriggerSeqs.flatMap((seq) =>
    runtime.store.getVoicesForEventSeq(seq),
  );
  for (const v of triggerVoices) {
    if (v.sourceRole === "primary") addCandidate(v);
  }
  for (const v of triggerVoices) {
    if (v.sourceRole === "reply" || v.sourceRole === "external_reply") {
      addCandidate(v, true);
    }
  }
  for (const replyId of [
    ...prep.replyToMessageIds,
    ...prep.deferredVoiceReplies.map((d) => d.replyToMessageId),
  ]) {
    addCandidate(
      runtime.store.getActivePrimaryVoiceForMessage(threadKey, replyId),
      true,
    );
  }

  // P3: Recent passive voices within the lookback window (newest first).
  // In eager local mode, bypass lookback count and window limits so all pending
  // or in-flight passive voices are resolved before replying.
  if (
    params.includePassiveLookback !== false &&
    (eager || audioSettings.passiveAudioLookbackCount > 0)
  ) {
    let passiveCandidates = runtime.store
      .getActiveVoicesForThread(threadKey)
      .filter(
        (v) => !seenVoiceIds.has(v.id) && isVoiceEligibleForTranscription(v),
      );
    if (!eager) {
      const cutoffMs =
        (prep.createdAtMs || Date.now()) -
        audioSettings.passiveAudioLookbackWindowMs;
      passiveCandidates = passiveCandidates
        .filter((v) => v.eventCreatedAt >= cutoffMs)
        .toSorted((a, b) => b.eventSeq - a.eventSeq || b.id - a.id)
        .slice(0, audioSettings.passiveAudioLookbackCount);
    } else {
      passiveCandidates = passiveCandidates.toSorted(
        (a, b) => b.eventSeq - a.eventSeq || b.id - a.id,
      );
    }
    for (const v of passiveCandidates) addCandidate(v);
  }

  const tailTriggerSeq = effectiveTriggerSeqs.at(-1);
  const attachedTailUniqueIds = new Set(
    triggerVoices.map((v) => v.fileUniqueId),
  );

  // If a P2 voice finished earlier while behind lastAssistantSeq (so its prior
  // row was frozen without the transcript), attach it to the tail trigger.
  for (const voice of p2DoneVoices) {
    attachFrozenDoneVoiceIfNeeded(runtime, {
      threadKey,
      epoch,
      voice,
      tailTriggerSeq,
      attachedTailUniqueIds,
      isP2Voice: true,
    });
  }

  stats.candidateCount = prioritized.length;
  if (prioritized.length === 0) return makeStats();

  // Deduplicate against any in-flight eager background transcriptions before
  // starting new downloads/transcriptions.
  const awaitedUniqueIds = new Set<string>();
  const inFlightPromises: Promise<void>[] = [];
  const seenInFlightKeys = new Set<string>();
  for (const voice of prioritized) {
    const dedupKey = getInFlightVoiceKey(threadKey, epoch, voice.fileUniqueId);
    if (seenInFlightKeys.has(dedupKey)) continue;
    const inFlight = runtime.inFlightVoiceTranscriptions.get(dedupKey);
    if (inFlight) {
      seenInFlightKeys.add(dedupKey);
      awaitedUniqueIds.add(voice.fileUniqueId);
      inFlightPromises.push(inFlight);
    }
  }

  let effectivePrioritized = prioritized;
  if (inFlightPromises.length > 0) {
    await Promise.allSettled(inFlightPromises);
    const refreshedBySeq = new Map<number, StoredVoice[]>();
    const getLatestVoice = (voice: StoredVoice): StoredVoice => {
      let rows = refreshedBySeq.get(voice.eventSeq);
      if (!rows) {
        rows = runtime.store.getVoicesForEventSeq(voice.eventSeq);
        refreshedBySeq.set(voice.eventSeq, rows);
      }
      return rows.find((row) => row.id === voice.id) ?? voice;
    };

    const stillEligible: StoredVoice[] = [];
    for (const voice of prioritized) {
      const latest = getLatestVoice(voice);
      if (isVoiceEligibleForTranscription(latest)) {
        stillEligible.push(latest);
      } else if (
        latest.transcriptStatus === "done" &&
        (p2VoiceIds.has(latest.id) || awaitedUniqueIds.has(latest.fileUniqueId))
      ) {
        attachFrozenDoneVoiceIfNeeded(runtime, {
          threadKey,
          epoch,
          voice: latest,
          tailTriggerSeq,
          attachedTailUniqueIds,
          isP2Voice: p2VoiceIds.has(latest.id),
        });
      }
    }
    effectivePrioritized = stillEligible;
  }

  if (effectivePrioritized.length === 0) return makeStats();

  const effectiveMaxBytes = getEffectiveMaxAudioBytes(runtime, audioSettings);

  const jobs: Array<{
    fileUniqueId: string;
    primary: StoredVoice;
    voices: StoredVoice[];
  }> = [];
  const jobsByUniqueId = new Map<string, (typeof jobs)[number]>();
  let totalDurationSec = 0;

  for (const voice of effectivePrioritized) {
    const skipReason = getVoiceSkipReason(
      voice,
      audioSettings.maxAudioDurationSec,
      effectiveMaxBytes,
    );
    if (skipReason) {
      applyVoiceTranscriptionUpdate(runtime, {
        threadKey,
        epoch,
        voice,
        update: {
          transcriptStatus: "skipped",
          transcriptText: null,
          transcriptError: skipReason,
        },
        tailTriggerSeq,
        attachedTailUniqueIds,
        isP2Voice: p2VoiceIds.has(voice.id),
      });
      continue;
    }

    const cached = resolveCachedVoiceTranscript(
      runtime,
      threadKey,
      epoch,
      voice.fileUniqueId,
    );
    if (cached !== null) {
      stats.cacheHitCount += 1;
      applyVoiceTranscriptionUpdate(runtime, {
        threadKey,
        epoch,
        voice,
        update: {
          transcriptStatus: "done",
          transcriptText: cached,
          transcriptError: null,
        },
        tailTriggerSeq,
        attachedTailUniqueIds,
        isP2Voice: p2VoiceIds.has(voice.id),
      });
      continue;
    }

    const existingJob = jobsByUniqueId.get(voice.fileUniqueId);
    if (existingJob) {
      existingJob.voices.push(voice);
      continue;
    }
    if (
      !eager &&
      (jobs.length >= audioSettings.maxAudioPerTrigger ||
        totalDurationSec + voice.duration >
          audioSettings.maxTotalAudioDurationPerTriggerSec)
    ) {
      continue;
    }

    totalDurationSec += voice.duration;
    const job = {
      fileUniqueId: voice.fileUniqueId,
      primary: voice,
      voices: [voice],
    };
    jobs.push(job);
    jobsByUniqueId.set(voice.fileUniqueId, job);
  }

  if (jobs.length === 0) return makeStats();

  await Promise.all(
    jobs.map((job) =>
      startVoiceTranscriptionJob(runtime, {
        threadKey,
        epoch,
        fileUniqueId: job.fileUniqueId,
        primary: job.primary,
        voices: job.voices,
        model: audioSettings.transcriptionModel,
        transcriber,
        tailTriggerSeq,
        attachedTailUniqueIds,
        p2VoiceIds,
        onResult: (outcome) => {
          stats.transcribedCount += outcome.transcribedCount;
          stats.failedCount += outcome.failedCount;
        },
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
  karmaTelegramMessageId: number | undefined;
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
    karmaTelegramMessageId: undefined,
    karmaSenderId: undefined,
    karmaSenderName: undefined,
    karmaBotUsername: undefined,
    karmaExcludedSeqs: new Set<number>(),
  };
}

function scheduleBatchKarmaEvaluation(
  runtime: BotRuntime,
  threadKey: string,
  batch: UnpreparedBatchState,
): void {
  if (batch.triggerEventSeqs.size === 0 || batch.karmaSenderName === undefined)
    return;
  const resolvedPrimaryTranscripts = Array.from(batch.triggerEventSeqs).flatMap(
    (seq) =>
      runtime.store
        .getVoicesForEventSeq(seq)
        .filter(
          (v) =>
            v.sourceRole === "primary" &&
            v.transcriptStatus === "done" &&
            Boolean(v.transcriptText?.trim()),
        )
        .map((v) => v.transcriptText!.trim()),
  );
  scheduleKarmaEvaluation(runtime, {
    threadKey,
    telegramMessageId: batch.karmaTelegramMessageId,
    senderId: batch.karmaSenderId,
    senderName: batch.karmaSenderName,
    botUsername: batch.karmaBotUsername,
    triggerMessage: [
      ...batch.rawTriggerTexts.map((t) => t.trim()),
      ...resolvedPrimaryTranscripts,
    ]
      .filter(Boolean)
      .join("\n"),
    excludedSeqs: batch.karmaExcludedSeqs,
  });
}

function getExternalReplyDedupKey(
  ext: NonNullable<Message["external_reply"]>,
): string {
  const o = ext.origin;
  const originIdentity =
    o.type === "user"
      ? `user:${o.sender_user.id}:${o.date}`
      : o.type === "hidden_user"
        ? `hidden_user:${o.sender_user_name}:${o.date}`
        : o.type === "chat"
          ? `chat:${o.sender_chat.id}:${o.author_signature ?? ""}:${o.date}`
          : `channel:${o.chat.id}:${o.message_id}:${o.author_signature ?? ""}:${o.date}`;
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
  skipMessageIdDedup = false,
): {
  cues: string[];
  attachments: ExtractedImageAttachment[];
  deferredReply?: DeferredReplyAttachment | undefined;
} {
  const cues: string[] = [];
  const attachments: ExtractedImageAttachment[] = [];
  let deferredReply: DeferredReplyAttachment | undefined;

  const replyTo = getValidReplyTarget(message);
  const replyKey = skipMessageIdDedup
    ? "reply:inline"
    : replyToMessageId !== undefined
      ? `reply:${replyToMessageId}`
      : "";
  if (
    replyTo &&
    (skipMessageIdDedup || replyToMessageId !== undefined) &&
    !seenRefKeys?.has(replyKey)
  ) {
    const refMedia = extractReferencedImage(replyTo, mediaOptions);
    if (refMedia.attachments.length > 0 || refMedia.placeholders.length > 0) {
      if (
        !skipMessageIdDedup &&
        replyToMessageId !== undefined &&
        store.hasActiveEventWithAttachments(threadKey, replyToMessageId)
      ) {
        if (refMedia.attachments.length > 0) {
          seenRefKeys?.add(replyKey);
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
        seenRefKeys?.add(replyKey);
        const formatted = formatReferencedMediaCues("replied", refMedia);
        cues.push(...formatted.cues);
        attachments.push(
          ...tagAttachments(
            formatted.attachments,
            "reply",
            skipMessageIdDedup ? undefined : replyToMessageId,
          ),
        );
      }
    }
  }

  if (message.external_reply) {
    const extKey = getExternalReplyDedupKey(message.external_reply);
    if (!seenRefKeys?.has(extKey)) {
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
  runtime: BotRuntime,
  threadKey: string,
  epoch: number,
  message: Message,
  replyToMessageId: number | undefined,
  botInfo: BotIdentity,
  seenRefKeys?: Set<string>,
  skipMessageIdDedup = false,
): {
  voices: AppendChatVoiceInput[];
  deferredVoiceReply?: DeferredVoiceReply | undefined;
} {
  const voices: AppendChatVoiceInput[] = [];
  let deferredVoiceReply: DeferredVoiceReply | undefined;

  const replyTo = getValidReplyTarget(message);
  const replyKey = skipMessageIdDedup
    ? "voice_reply:inline"
    : replyToMessageId !== undefined
      ? `voice_reply:${replyToMessageId}`
      : "";
  if (
    replyTo &&
    (skipMessageIdDedup || replyToMessageId !== undefined) &&
    !seenRefKeys?.has(replyKey)
  ) {
    const replyVoice = extractVoiceMetadata(replyTo);
    if (replyVoice) {
      seenRefKeys?.add(replyKey);
      const replyCaptionTranscript = extractVoiceCaptionTranscript(
        replyTo,
        botInfo,
      );
      if (
        !skipMessageIdDedup &&
        replyToMessageId !== undefined &&
        runtime.store.hasActiveEventWithVoice(threadKey, replyToMessageId)
      ) {
        deferredVoiceReply = {
          replyToMessageId,
          voice: replyVoice,
          ...(replyCaptionTranscript !== null
            ? { captionTranscript: replyCaptionTranscript }
            : {}),
        };
      } else {
        voices.push(
          buildVoiceInput(
            runtime,
            threadKey,
            epoch,
            replyVoice,
            "reply",
            skipMessageIdDedup ? undefined : replyToMessageId,
            replyCaptionTranscript,
          ),
        );
      }
    }
  }

  if (message.external_reply) {
    const extKey = `voice_${getExternalReplyDedupKey(message.external_reply)}`;
    const extVoice = !seenRefKeys?.has(extKey)
      ? extractVoiceMetadata(message.external_reply)
      : null;
    if (extVoice) {
      seenRefKeys?.add(extKey);
      voices.push(
        buildVoiceInput(
          runtime,
          threadKey,
          epoch,
          extVoice,
          "external_reply",
          message.external_reply.message_id,
        ),
      );
    }
  }

  return { voices, deferredVoiceReply };
}

function resolveReplyCandidate(
  runtime: BotRuntime,
  threadKey: string,
  item: ThreadQueueItem,
  mode: "trigger" | "proactive",
) {
  if (
    (item.kind !== "message" && item.kind !== "media_group") ||
    !areRepliesEnabled(runtime.options)
  ) {
    return null;
  }

  let candidate: {
    message: Message;
    text: string;
    senderName: string;
    chatTitle: string | undefined;
    botId: number;
    botUsername: string | undefined;
    primaryVoice?: ExtractedVoiceMetadata | null | undefined;
  };

  if (item.kind === "message") {
    if (
      (mode === "trigger" ? !item.triggered : item.triggered) ||
      !isMessageChatIngestAllowed(runtime.options, item.message) ||
      !isMessageReplyAllowed(runtime.options, item.message)
    ) {
      return null;
    }
    candidate = {
      message: item.message,
      text: item.text,
      senderName: item.senderName,
      chatTitle: item.chatTitle,
      botId: item.ctx.me.id,
      botUsername: item.ctx.me.username,
      primaryVoice: item.primaryVoice,
    };
  } else {
    const allowed = item.items.filter((e) =>
      isMessageChatIngestAllowed(runtime.options, e.message),
    );
    if (allowed.length === 0) return null;
    const rep =
      mode === "trigger"
        ? allowed.find(
            (e) =>
              e.triggered && isMessageReplyAllowed(runtime.options, e.message),
          )
        : allowed.some((e) => e.triggered)
          ? undefined
          : (allowed.find((e) => e.text.trim().length > 0) ?? allowed[0]);
    if (
      !rep ||
      (mode === "proactive" &&
        !isMessageReplyAllowed(runtime.options, rep.message))
    ) {
      return null;
    }
    candidate = {
      message: rep.message,
      text:
        mode === "trigger"
          ? rep.text
          : allowed
              .map((e) => e.text.trim())
              .filter(Boolean)
              .join("\n"),
      senderName: rep.senderName,
      chatTitle: getChatTitle(rep.message.chat),
      botId: rep.ctx.me.id,
      botUsername: rep.ctx.me.username,
    };
  }

  const senderId = resolveVerifiedSenderUserId(candidate.message);
  return evaluateKarmaGate(runtime, {
    threadKey,
    senderId,
    senderName: candidate.senderName,
    silent: true,
  }).allowed
    ? { ...candidate, senderId }
    : null;
}

function classifyThreadQueueItem(
  runtime: BotRuntime,
  threadKey: string,
  item: ThreadQueueItem,
): TriggerClassification {
  const candidate = resolveReplyCandidate(runtime, threadKey, item, "trigger");
  return candidate
    ? { kind: "trigger", senderId: candidate.senderId }
    : { kind: "passive" };
}

function detectProactiveMediaKind(message: Message): string | null {
  if (
    (message.photo && message.photo.length > 0) ||
    ("live_photo" in message && message.live_photo)
  ) {
    return "photo";
  }
  if (message.sticker) return "sticker";
  if (message.voice) return "voice_message";
  if (message.animation) return "animation";
  if (message.video_note) return "video_message";
  if (message.video) return "video_file";
  if (message.audio) return "audio_file";
  if (message.document) return "file";
  if (message.poll) return "poll";
  if (message.location) return "location";
  return null;
}

function resolveCachedVoiceTranscriptForMessage(
  runtime: BotRuntime,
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
  return voice
    ? resolveCachedVoiceTranscript(
        runtime,
        threadKey,
        epoch,
        voice.fileUniqueId,
      )
    : null;
}

function ensureProactiveWindowHydrated(
  runtime: BotRuntime,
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
  if (storedEpoch !== epoch) return;
  const filteredEvents = options?.excludeSeqs
    ? events.filter((event) => !options.excludeSeqs!.has(event.seq))
    : events;
  runtime.proactiveWindowBuffer.hydrate(
    threadKey,
    buildHydratedProactiveWindowMessages(filteredEvents, {
      botId: options?.botId,
      maxMessages: options?.maxMessages,
      resolveCachedVoiceTranscript: (fileUniqueId) =>
        resolveCachedVoiceTranscript(runtime, threadKey, epoch, fileUniqueId),
    }),
    epoch,
  );
}

function persistAssistantEvent(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    content: string;
    sentMessage: SentTelegramMessage | undefined;
    botId: number | undefined;
    replyToMessageId: number | null | undefined;
    onPersisted?: () => void;
  },
) {
  const event = runtime.store.appendEvent({
    threadKey: params.threadKey,
    kind: "assistant",
    role: "assistant",
    content: params.content,
    telegramMessageId:
      typeof params.sentMessage?.message_id === "number"
        ? params.sentMessage.message_id
        : undefined,
    replyToMessageId: params.replyToMessageId ?? undefined,
  });
  params.onPersisted?.();
  if (event.inserted && !isGuestThreadKey(params.threadKey)) {
    const epoch = runtime.store.getThreadEpoch(params.threadKey);
    ensureProactiveWindowHydrated(runtime, params.threadKey, epoch, {
      botId: params.botId,
      excludeSeqs: event.seq !== null ? new Set([event.seq]) : undefined,
      maxMessages: PROACTIVE_WINDOW_CONTEXT_LIMIT,
    });
    runtime.proactiveWindowBuffer.push(
      params.threadKey,
      {
        msgId:
          typeof params.sentMessage?.message_id === "number"
            ? params.sentMessage.message_id
            : -(event.seq ?? Date.now()),
        ts:
          typeof params.sentMessage?.date === "number"
            ? params.sentMessage.date
            : Math.floor(Date.now() / 1000),
        senderId: params.botId !== undefined ? String(params.botId) : "bot",
        text: params.content,
        isBot: true,
        replyToId: params.replyToMessageId ?? null,
        replyToText: null,
        media: null,
        stickerEmoji: null,
        forwarded: false,
      },
      epoch,
    );
  }
  return event;
}

function buildProactiveIncomingMessage(
  runtime: BotRuntime,
  threadKey: string,
  epoch: number,
  message: Message,
  text: string,
  senderName: string,
  primaryVoice?: ExtractedVoiceMetadata | null | undefined,
  resolvePrimaryVoice = true,
  botInfo?: BotIdentity | undefined,
): ProactiveWindowMessage {
  const voiceTranscript =
    resolvePrimaryVoice &&
    extractVoiceCaptionTranscript(message, botInfo) === null
      ? resolveCachedVoiceTranscriptForMessage(
          runtime,
          threadKey,
          epoch,
          message,
          primaryVoice,
        )
      : undefined;
  const replyTo = getValidReplyTarget(message);
  const replyToVoiceTranscript =
    extractVoiceCaptionTranscript(replyTo, botInfo) === null
      ? resolveCachedVoiceTranscriptForMessage(
          runtime,
          threadKey,
          epoch,
          replyTo,
        )
      : null;
  const verifiedUserId = resolveVerifiedSenderUserId(message);
  const replyToTextRaw = mergeTextWithVoiceTranscript(
    replyTo ? getMessageText(replyTo).trim() : "",
    replyToVoiceTranscript,
  ).trim();
  return {
    msgId: message.message_id,
    ts: message.date,
    senderId:
      verifiedUserId !== undefined
        ? String(verifiedUserId)
        : message.sender_chat?.id !== undefined
          ? String(message.sender_chat.id)
          : senderName,
    text: mergeTextWithVoiceTranscript(text, voiceTranscript),
    isBot: message.sender_chat === undefined && Boolean(message.from?.is_bot),
    replyToId: replyTo?.message_id ?? null,
    replyToText: replyToTextRaw.length > 0 ? replyToTextRaw : null,
    media: detectProactiveMediaKind(message),
    stickerEmoji: message.sticker?.emoji ?? null,
    forwarded: message.forward_origin !== undefined,
  };
}

function recordProactiveIncomingMessage(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    botInfo: BotIdentity;
    excludeSeqs: readonly number[];
    message: Message;
    text: string;
    senderName: string;
    primaryVoice?: ExtractedVoiceMetadata | null | undefined;
  },
): void {
  const epoch = runtime.store.getThreadEpoch(params.threadKey);
  ensureProactiveWindowHydrated(runtime, params.threadKey, epoch, {
    botId: params.botInfo.id,
    excludeSeqs: new Set(params.excludeSeqs),
    maxMessages: PROACTIVE_WINDOW_CONTEXT_LIMIT,
  });
  runtime.proactiveWindowBuffer.push(
    params.threadKey,
    buildProactiveIncomingMessage(
      runtime,
      params.threadKey,
      epoch,
      params.message,
      params.text,
      params.senderName,
      params.primaryVoice,
      params.primaryVoice !== undefined,
      params.botInfo,
    ),
    epoch,
  );
}

function isProactiveActiveMode(
  mode: RuntimeSettings["proactiveMode"],
): boolean {
  return mode === "shadow" || mode === "live";
}

function getProactiveNowMs(runtime: BotRuntime): number {
  return (runtime.options.nowMs ?? Date.now)();
}

function getLastProactiveActedAt(
  runtime: BotRuntime,
  threadKey: string,
  category: ProactiveCooldownCategory,
): number | null {
  const map =
    category === "react"
      ? runtime.lastProactiveReactAt
      : runtime.lastProactiveReplyAt;
  const inMemory = map.get(threadKey);
  if (inMemory !== undefined) return inMemory;
  return (
    runtime.options.proactiveStore?.getLastActedAt(threadKey, category) ?? null
  );
}

function getProactiveCooldownRemainingMs(
  runtime: BotRuntime,
  threadKey: string,
  category: ProactiveCooldownCategory,
  settings: RuntimeSettings,
  nowMs: number,
): number {
  const cooldownMinutes =
    category === "react"
      ? settings.proactiveReactCooldownMinutes
      : settings.proactiveReplyCooldownMinutes;
  if (cooldownMinutes <= 0) return 0;
  const lastActedAt = getLastProactiveActedAt(runtime, threadKey, category);
  if (lastActedAt === null) return 0;
  const remaining = lastActedAt + cooldownMinutes * 60_000 - nowMs;
  return remaining > 0 ? remaining : 0;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildToolExecutionContext(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    chatId: number;
    topicId: number | null;
    isGuest?: boolean | undefined;
    messageId: number;
    senderId: number | undefined;
    senderName: string | undefined;
  },
): ToolExecutionContext {
  const ownerId = runtime.options.ownerId ?? runtime.options.admin?.ownerId;
  return {
    threadKey: params.threadKey,
    chatId: params.chatId,
    topicId: params.topicId,
    ...(params.isGuest ? { isGuest: true } : {}),
    messageId: params.messageId,
    ...(params.senderId !== undefined ? { senderId: params.senderId } : {}),
    ...(params.senderName !== undefined
      ? { senderName: params.senderName }
      : {}),
    isOwner: ownerId !== undefined && params.senderId === ownerId,
  };
}

interface PrefixRollbackGuard {
  captureAndCommit(
    snapshotEpoch: number,
    pendingCommit?: (() => void) | undefined,
  ): void;
  markCommitted(): void;
  markPersisted(): void;
  rollbackIfNeeded(): void;
}

function createPrefixRollbackGuard(
  runtime: BotRuntime,
  threadKey: string,
): PrefixRollbackGuard {
  let prefixCommitted = false;
  let assistantPersisted = false;
  let preTurnPrefixScopeKey: string | undefined;
  let preTurnPrefixScope: ReturnType<ImagePromptPrefixCache["snapshotScope"]>;
  let preTurnPromptPrefix: PromptPrefixThreadSnapshot | undefined;
  let promptPrefixSnapshotted = false;

  return {
    captureAndCommit(snapshotEpoch, pendingCommit) {
      preTurnPrefixScopeKey = `${threadKey}:${snapshotEpoch}`;
      preTurnPrefixScope = runtime.imagePrefixCache.snapshotScope(
        preTurnPrefixScopeKey,
      );
      preTurnPromptPrefix =
        runtime.options.prefixGuard?.snapshotThread(threadKey);
      promptPrefixSnapshotted = true;
      if (pendingCommit) {
        pendingCommit();
        prefixCommitted = true;
      }
    },
    markCommitted() {
      prefixCommitted = true;
    },
    markPersisted() {
      assistantPersisted = true;
    },
    rollbackIfNeeded() {
      if (assistantPersisted) return;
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
    },
  };
}

async function resolvePromptMessagesForProactive(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    snapshotEpoch: number;
    messages: Parameters<typeof resolvePromptMessagesForAgent>[0];
    pinnedTelegramMessageIds: ReadonlySet<number>;
    pinnedEventSeqs: ReadonlySet<number>;
    onPrefixCommit: (commit: () => void) => void;
  },
): Promise<AgentMessage[]> {
  const mediaSettings = getEffectiveMediaSettings(runtime.options);
  return await resolvePromptMessagesForAgent(params.messages, {
    downloader: runtime.downloader,
    pinnedTelegramMessageIds:
      params.pinnedTelegramMessageIds.size > 0
        ? params.pinnedTelegramMessageIds
        : undefined,
    pinnedEventSeqs:
      params.pinnedEventSeqs.size > 0 ? params.pinnedEventSeqs : undefined,
    maxImagesPerRequest: mediaSettings.maxImagesPerRequest,
    maxTotalImageBytesPerRequest: mediaSettings.maxTotalImageBytesPerRequest,
    imagesEnabled: mediaSettings.imagesEnabled,
    imageDetail: mediaSettings.imageDetail,
    prefixCache: runtime.imagePrefixCache,
    prefixScopeKey: `${params.threadKey}:${params.snapshotEpoch}`,
    onPrefixCommit: params.onPrefixCommit,
  });
}

interface ProactiveConcurrencySlot {
  releaseForSleep(): void;
  reacquireAfterSleep(): void;
}

async function executeProactiveLiveReact(
  runtime: BotRuntime,
  params: PendingProactiveEvaluation,
  recordLiveOutcome: (
    outcome: ProactiveTriggerOutcome,
    reason: string | null,
  ) => void,
): Promise<void> {
  if (runtime.stopping) return;
  const now = getProactiveNowMs(runtime);
  const remainingMs = getProactiveCooldownRemainingMs(
    runtime,
    params.threadKey,
    "react",
    params.settings,
    now,
  );
  if (remainingMs > 0) {
    recordLiveOutcome(
      "cooldown",
      formatProactiveCooldownReason("react", remainingMs),
    );
    return;
  }

  if (!runtime.agent.pickReaction) {
    recordLiveOutcome("skipped", "Reaction picker unavailable");
    return;
  }

  if (runtime.stopping) return;
  const rawChoice = await runtime.agent.pickReaction({
    threadKey: params.threadKey,
    prompt: buildProactiveReactionPrompt(
      params.windowSnapshot,
      params.targetMessage,
    ),
  });
  if (runtime.stopping) return;
  const emoji = rawChoice !== null ? parseReactionChoice(rawChoice) : null;
  if (!emoji) {
    recordLiveOutcome("vetoed", "No fitting reaction");
    return;
  }

  await runtime.withThreadLock(params.threadKey, async () => {
    if (runtime.stopping) return;
    const latestSettings =
      runtime.options.settingsStore?.get() ?? DEFAULT_RUNTIME_SETTINGS;
    if (latestSettings.proactiveMode !== "live") {
      recordLiveOutcome("skipped", "Proactive live mode disabled");
      return;
    }
    if (!areRepliesEnabled(runtime.options)) {
      recordLiveOutcome("skipped", "Replies disabled");
      return;
    }
    if (runtime.store.getThreadEpoch(params.threadKey) !== params.epoch) {
      recordLiveOutcome("skipped", "Thread cleared");
      return;
    }
    const lockNow = getProactiveNowMs(runtime);
    const lockRemainingMs = getProactiveCooldownRemainingMs(
      runtime,
      params.threadKey,
      "react",
      latestSettings,
      lockNow,
    );
    if (lockRemainingMs > 0) {
      recordLiveOutcome(
        "cooldown",
        formatProactiveCooldownReason("react", lockRemainingMs),
      );
      return;
    }

    await runtime.bot.api.setMessageReaction(
      params.chatId,
      params.targetMessage.msgId,
      [{ type: "emoji", emoji }],
    );
    runtime.lastProactiveReactAt.set(params.threadKey, lockNow);
    recordLiveOutcome("acted", emoji);
  });
}

async function executeProactiveLiveReply(
  runtime: BotRuntime,
  params: PendingProactiveEvaluation,
  effectiveAction: ProactiveReplyAction,
  concurrencySlot: ProactiveConcurrencySlot,
  recordLiveOutcome: (
    outcome: ProactiveTriggerOutcome,
    reason: string | null,
  ) => void,
): Promise<void> {
  if (runtime.stopping) return;
  const { logger } = runtime.options;
  const now = getProactiveNowMs(runtime);
  const remainingMs = getProactiveCooldownRemainingMs(
    runtime,
    params.threadKey,
    "reply",
    params.settings,
    now,
  );
  if (remainingMs > 0) {
    recordLiveOutcome(
      "cooldown",
      formatProactiveCooldownReason("reply", remainingMs),
    );
    return;
  }

  const debounceMs = runtime.proactiveReplyDebounceMs;
  if (
    (effectiveAction === "reply_world" || effectiveAction === "reply_memory") &&
    debounceMs > 0
  ) {
    if (runtime.stopping) return;
    const controller = new AbortController();
    runtime.activeProactiveAborts.set(params.threadKey, controller);
    let completed: boolean;
    concurrencySlot.releaseForSleep();
    try {
      completed = await sleepWithSignal(debounceMs, controller.signal);
    } finally {
      if (runtime.activeProactiveAborts.get(params.threadKey) === controller) {
        runtime.activeProactiveAborts.delete(params.threadKey);
      }
      concurrencySlot.reacquireAfterSleep();
    }
    if (runtime.stopping) return;
    if (runtime.pendingProactiveEvaluations.has(params.threadKey)) {
      logger?.debug("proactive_live_superseded_debounce", {
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        messageId: params.targetMessage.msgId,
        action: effectiveAction,
      });
      return;
    }
    if (!completed) {
      logger?.debug("proactive_live_aborted_debounce", {
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        messageId: params.targetMessage.msgId,
        action: effectiveAction,
      });
      return;
    }
  }

  if (runtime.stopping) return;
  await runtime.withThreadLock(params.threadKey, async () => {
    if (runtime.stopping) return;
    const latestSettings =
      runtime.options.settingsStore?.get() ?? DEFAULT_RUNTIME_SETTINGS;
    if (latestSettings.proactiveMode !== "live") {
      recordLiveOutcome("skipped", "Proactive live mode disabled");
      return;
    }
    if (!areRepliesEnabled(runtime.options)) {
      recordLiveOutcome("skipped", "Replies disabled");
      return;
    }
    if (runtime.store.getThreadEpoch(params.threadKey) !== params.epoch) {
      recordLiveOutcome("skipped", "Thread cleared");
      return;
    }
    if (runtime.pendingProactiveEvaluations.has(params.threadKey)) {
      logger?.debug("proactive_live_superseded_lock", {
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        messageId: params.targetMessage.msgId,
        action: effectiveAction,
      });
      return;
    }
    const lastAssistantSeq = runtime.store.getLastAssistantSeqInEpoch(
      params.threadKey,
    );
    if (
      lastAssistantSeq !== null &&
      params.targetEventSeq !== null &&
      lastAssistantSeq > params.targetEventSeq
    ) {
      recordLiveOutcome("skipped", "Bot already replied after target message");
      return;
    }

    const lockNow = getProactiveNowMs(runtime);
    const lockRemainingMs = getProactiveCooldownRemainingMs(
      runtime,
      params.threadKey,
      "reply",
      latestSettings,
      lockNow,
    );
    if (lockRemainingMs > 0) {
      recordLiveOutcome(
        "cooldown",
        formatProactiveCooldownReason("reply", lockRemainingMs),
      );
      return;
    }

    const karmaGate = evaluateKarmaGate(runtime, {
      threadKey: params.threadKey,
      senderId: params.senderId,
      senderName: params.senderName,
      silent: true,
    });
    if (!karmaGate.allowed || karmaGate.karmaTone?.coolTone) {
      recordLiveOutcome("skipped", "Sender restricted by karma");
      return;
    }

    try {
      const { reason } = await compactThreadIfNeeded(
        runtime.store,
        runtime.agent,
        params.threadKey,
        { thresholdRatio: DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO },
      );
      if (reason === "compacted") {
        runtime.backgroundCompaction.recordSuccess(params.threadKey);
      } else if (reason === "empty-summary") {
        runtime.backgroundCompaction.recordFailure(params.threadKey);
      }
    } catch (error) {
      runtime.backgroundCompaction.recordFailure(params.threadKey);
      logErr(
        logger,
        "warn",
        "compaction_failed",
        "Failed to compact thread context:",
        error,
        { threadKey: params.threadKey },
      );
    }

    if (runtime.stopping) return;

    const prefixRollback = createPrefixRollbackGuard(runtime, params.threadKey);
    try {
      const snapshot = runtime.store.getPromptSnapshot(params.threadKey);
      const snapshotMaxSeq = runtime.store.getMaxActiveEventSeq(
        params.threadKey,
      );
      if (snapshotMaxSeq !== null) {
        runtime.activePromptSnapshotMaxSeq.set(
          params.threadKey,
          snapshotMaxSeq,
        );
      }
      let pendingPrefixCommit: (() => void) | undefined;
      const pinnedReplyIds =
        params.targetMessage.replyToId != null
          ? new Set<number>([params.targetMessage.replyToId])
          : new Set<number>();
      const pinnedEventSeqs = new Set<number>(params.targetEventSeqs);
      const baseMessages = await resolvePromptMessagesForProactive(runtime, {
        threadKey: params.threadKey,
        snapshotEpoch: snapshot.epoch,
        messages: snapshot.messages,
        pinnedTelegramMessageIds: pinnedReplyIds,
        pinnedEventSeqs,
        onPrefixCommit: (commit) => {
          pendingPrefixCommit = commit;
        },
      });
      if (runtime.stopping) return;
      const guidance = buildProactiveReplyGuidance(
        effectiveAction,
        params.senderName,
        params.targetMessage.text,
      );
      const messages = appendTextSuffixToLastMessage(
        baseMessages,
        guidance,
        true,
      );
      const toolContext = buildToolExecutionContext(runtime, {
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        messageId: params.targetMessage.msgId,
        senderId: params.senderId,
        senderName: params.senderName,
      });

      prefixRollback.captureAndCommit(snapshot.epoch, pendingPrefixCommit);
      const answer = await runtime.agent.reply({
        sessionId: `tg:${params.threadKey}`,
        cacheKey: `tg:${params.threadKey}:e${snapshot.epoch}`,
        messages,
        botUsername: params.botUsername,
        toolContext,
        suppressPrefixCommitOn: isProactiveSkipResponse,
      });

      if (isProactiveSkipResponse(answer)) {
        recordLiveOutcome("vetoed", "LLM chose to stay silent");
        return;
      }

      const topicOpts =
        params.topicId !== null
          ? { message_thread_id: params.topicId }
          : undefined;
      const firstChunkOptions: Parameters<Bot["api"]["sendMessage"]>[2] = {
        ...topicOpts,
        ...makeReplyParams(params.targetMessage.msgId),
      };
      const sendResult = await sendRichOrPlainChunks({
        text: answer,
        logger,
        fallbackEvent: "proactive_rich_message_fallback",
        fallbackConsoleMessage:
          "Proactive rich message rejected, falling back to plain text:",
        fallbackFields: { threadKey: params.threadKey },
        sendRich: (markdown, isFirst) =>
          runtime.bot.api.sendRichMessage(
            params.chatId,
            { markdown },
            isFirst ? firstChunkOptions : topicOpts,
          ),
        sendPlain: (chunk, isFirst) =>
          runtime.bot.api.sendMessage(
            params.chatId,
            chunk,
            isFirst ? firstChunkOptions : topicOpts,
          ),
      });
      if (sendResult.empty) {
        recordLiveOutcome("vetoed", "LLM chose to stay silent");
        return;
      }

      const assistantEvent = persistAssistantEvent(runtime, {
        threadKey: params.threadKey,
        content: answer,
        sentMessage: sendResult.firstSentMessage,
        botId: params.botId,
        replyToMessageId: params.targetMessage.msgId,
        onPersisted: () => {
          prefixRollback.markPersisted();
        },
      });
      runtime.lastProactiveReplyAt.set(
        params.threadKey,
        getProactiveNowMs(runtime),
      );
      if (assistantEvent.inserted && assistantEvent.seq !== null) {
        runtime.backgroundCompaction.schedule(
          params.threadKey,
          assistantEvent.seq,
        );
      }
      recordLiveOutcome("acted", null);
    } finally {
      runtime.activePromptSnapshotMaxSeq.delete(params.threadKey);
      prefixRollback.rollbackIfNeeded();
    }
  });
}

async function runProactiveEvaluation(
  runtime: BotRuntime,
  params: PendingProactiveEvaluation,
  concurrencySlot: ProactiveConcurrencySlot,
): Promise<void> {
  if (runtime.stopping) return;
  const {
    proactiveTriggerClient: client,
    proactiveStore,
    logger,
  } = runtime.options;
  if (!client || !proactiveStore) return;

  const s = params.settings;
  const isLive = s.proactiveMode === "live";
  const thresholds: ProactiveThresholds = {
    react: s.proactiveReactThreshold / 100,
    reply_world: s.proactiveWorldThreshold / 100,
    reply_memory: s.proactiveMemoryThreshold / 100,
    reply_social: s.proactiveSocialThreshold / 100,
  };
  const enabledFlags: Record<ProactiveActiveAction, boolean> = {
    react: s.proactiveReactEnabled,
    reply_world: s.proactiveWorldEnabled,
    reply_memory: s.proactiveMemoryEnabled,
    reply_social: s.proactiveSocialEnabled,
  };
  const baseRecord = {
    threadKey: params.threadKey,
    chatId: params.chatId,
    topicId: params.topicId,
    chatTitle: params.chatTitle ?? null,
    telegramMessageId: params.targetMessage.msgId,
    senderId: params.senderId ?? null,
    senderName: params.senderName,
    messageExcerpt: params.targetMessage.text,
  };

  let predictedAction: "silent" | ProactiveActiveAction = "silent";
  let predictedProbabilities = {
    react: 0,
    reply_world: 0,
    reply_memory: 0,
    reply_social: 0,
  };
  let predictedLatencyMs: number | null = null;
  let predictedVariant: string | null = null;

  try {
    const result = await client.predict(params.windowSnapshot, thresholds);
    const effectiveAction = result.skippedReason
      ? "silent"
      : selectProactiveAction(result.probabilities, thresholds, enabledFlags);
    const latencyMs = Math.round(result.latencyMs);
    predictedAction = effectiveAction;
    predictedProbabilities = result.probabilities;
    predictedLatencyMs = latencyMs;
    predictedVariant = result.variant;

    if (result.skippedReason || effectiveAction === "silent") {
      const outcome: ProactiveTriggerOutcome = result.skippedReason
        ? "skipped"
        : "silent";
      if (s.proactiveLogSilent) {
        proactiveStore.record({
          ...baseRecord,
          action: effectiveAction,
          outcome,
          reason: result.skippedReason,
          probabilities: result.probabilities,
          latencyMs,
          modelVariant: result.variant,
        });
      }
      logger?.debug(
        isLive ? "proactive_live_evaluated" : "proactive_shadow_evaluated",
        {
          threadKey: params.threadKey,
          chatId: params.chatId,
          topicId: params.topicId,
          messageId: params.targetMessage.msgId,
          action: effectiveAction,
          outcome,
          latencyMs,
          variant: result.variant,
          reason: result.skippedReason,
        },
      );
      return;
    }

    if (!isLive) {
      proactiveStore.record({
        ...baseRecord,
        action: effectiveAction,
        outcome: "shadow",
        reason: result.skippedReason,
        probabilities: result.probabilities,
        latencyMs,
        modelVariant: result.variant,
      });
      logger?.info("proactive_shadow_evaluated", {
        threadKey: params.threadKey,
        chatId: params.chatId,
        topicId: params.topicId,
        messageId: params.targetMessage.msgId,
        action: effectiveAction,
        outcome: "shadow",
        latencyMs,
        variant: result.variant,
        probabilities: result.probabilities,
      });
      return;
    }

    const recordLiveOutcome = (
      outcome: ProactiveTriggerOutcome,
      reason: string | null,
    ): void => {
      proactiveStore.record({
        ...baseRecord,
        action: effectiveAction,
        outcome,
        reason,
        probabilities: result.probabilities,
        latencyMs,
        modelVariant: result.variant,
        createdAt: getProactiveNowMs(runtime),
      });
      logger?.[outcome === "acted" ? "info" : "debug"](
        "proactive_live_evaluated",
        {
          threadKey: params.threadKey,
          chatId: params.chatId,
          topicId: params.topicId,
          messageId: params.targetMessage.msgId,
          action: effectiveAction,
          outcome,
          latencyMs,
          variant: result.variant,
          probabilities: result.probabilities,
          ...(reason !== null ? { reason } : {}),
        },
      );
    };

    if (effectiveAction === "react") {
      await executeProactiveLiveReact(runtime, params, recordLiveOutcome);
    } else {
      await executeProactiveLiveReply(
        runtime,
        params,
        effectiveAction,
        concurrencySlot,
        recordLiveOutcome,
      );
    }
  } catch (error) {
    const safeReason = sanitizeReplyErrorMessage(error, [
      runtime.botToken,
    ]).slice(0, 200);
    logErr(
      logger,
      "warn",
      isLive ? "proactive_live_failed" : "proactive_shadow_failed",
      isLive
        ? "Proactive live evaluation failed:"
        : "Proactive shadow evaluation failed:",
      error,
      {
        threadKey: params.threadKey,
        chatId: params.chatId,
        messageId: params.targetMessage.msgId,
        ...(isLive ? { action: predictedAction } : {}),
      },
    );
    try {
      proactiveStore.record({
        ...baseRecord,
        action: predictedAction,
        outcome: "error",
        reason: safeReason,
        probabilities: predictedProbabilities,
        latencyMs: predictedLatencyMs,
        modelVariant: predictedVariant,
        ...(isLive ? { createdAt: getProactiveNowMs(runtime) } : {}),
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
  if (entities.length === 0) return false;
  const leadingWs = text.length - text.trimStart().length;
  return entities.some(
    (e) =>
      e.type === "text_mention" &&
      e.offset === leadingWs &&
      e.user.id !== botId,
  );
}

function scheduleProactiveEvaluation(
  runtime: BotRuntime,
  threadKey: string,
  item: ThreadQueueItem,
  insertedSeqs: readonly number[],
): void {
  if (
    runtime.stopping ||
    !runtime.options.proactiveTriggerClient ||
    !runtime.options.proactiveStore
  )
    return;
  const settings =
    runtime.options.settingsStore?.get() ?? DEFAULT_RUNTIME_SETTINGS;
  if (!isProactiveActiveMode(settings.proactiveMode)) return;

  const candidate = resolveReplyCandidate(
    runtime,
    threadKey,
    item,
    "proactive",
  );
  if (!candidate) return;

  const epoch = runtime.store.getThreadEpoch(threadKey);
  const targetMessage = buildProactiveIncomingMessage(
    runtime,
    threadKey,
    epoch,
    candidate.message,
    candidate.text,
    candidate.senderName,
    candidate.primaryVoice,
    true,
    { id: candidate.botId, username: candidate.botUsername },
  );
  if (
    getProactivePreFilterSkipReason(targetMessage) !== null ||
    hasLeadingOtherUserTextMention(
      candidate.message,
      candidate.text,
      candidate.botId,
    )
  ) {
    return;
  }

  ensureProactiveWindowHydrated(runtime, threadKey, epoch, {
    botId: candidate.botId,
    maxMessages: PROACTIVE_WINDOW_MAX_MESSAGES,
  });
  const windowSnapshot = runtime.proactiveWindowBuffer.getWindow(
    threadKey,
    epoch,
  );
  if (windowSnapshot.length === 0) return;
  if (windowSnapshot.at(-1)?.msgId !== targetMessage.msgId) return;

  const { chatId, topicId } = parseThreadKey(threadKey);
  const targetEventSeq =
    insertedSeqs.length > 0 ? Math.max(...insertedSeqs) : null;
  const evalParams: PendingProactiveEvaluation = {
    threadKey,
    epoch,
    chatId,
    topicId,
    chatTitle: candidate.chatTitle,
    senderId: candidate.senderId,
    senderName: candidate.senderName,
    botId: candidate.botId,
    botUsername: candidate.botUsername,
    targetEventSeq,
    targetEventSeqs: [...insertedSeqs],
    targetMessage,
    windowSnapshot,
    settings,
  };

  if (runtime.inFlightProactiveThreads.has(threadKey)) {
    const previous = runtime.pendingProactiveEvaluations.get(threadKey);
    runtime.pendingProactiveEvaluations.set(threadKey, evalParams);
    const activeAbort = runtime.activeProactiveAborts.get(threadKey);
    if (activeAbort) {
      activeAbort.abort();
      runtime.activeProactiveAborts.delete(threadKey);
    }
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
  let holdsConcurrencySlot = true;
  const releaseSlot = (): void => {
    if (!holdsConcurrencySlot) return;
    holdsConcurrencySlot = false;
    runtime.inFlightProactiveEvaluations = Math.max(
      0,
      runtime.inFlightProactiveEvaluations - 1,
    );
  };
  const acquireSlot = (): void => {
    if (holdsConcurrencySlot) return;
    holdsConcurrencySlot = true;
    runtime.inFlightProactiveEvaluations += 1;
  };
  const concurrencySlot: ProactiveConcurrencySlot = {
    releaseForSleep: releaseSlot,
    reacquireAfterSleep: acquireSlot,
  };

  void runtime.trackTask(
    (async () => {
      let current: PendingProactiveEvaluation | undefined = evalParams;
      try {
        while (current) {
          await runProactiveEvaluation(runtime, current, concurrencySlot);
          const next = runtime.pendingProactiveEvaluations.get(threadKey);
          runtime.pendingProactiveEvaluations.delete(threadKey);
          const latestSettings =
            runtime.options.settingsStore?.get() ?? DEFAULT_RUNTIME_SETTINGS;
          current =
            !runtime.stopping &&
            next &&
            next.epoch === runtime.store.getThreadEpoch(threadKey) &&
            isProactiveActiveMode(latestSettings.proactiveMode) &&
            areRepliesEnabled(runtime.options)
              ? { ...next, settings: latestSettings }
              : undefined;
        }
      } finally {
        runtime.inFlightProactiveThreads.delete(threadKey);
        runtime.pendingProactiveEvaluations.delete(threadKey);
        releaseSlot();
      }
    })(),
  );
}

function ingestUserMessageEvent(
  runtime: BotRuntime,
  params: {
    threadKey: string;
    message: Message;
    text: string;
    senderName: string;
    chatTitle: string | undefined;
    botInfo: BotIdentity;
    replyToMessageId: number | undefined;
    media: ExtractedMediaResult;
    mediaOptions: {
      maxImageBytes: number | undefined;
      maxPhotoDimension: number | undefined;
    };
    epoch?: number | undefined;
    primaryVoice?: ExtractedVoiceMetadata | null | undefined;
    albumProgress?: { index: number; total: number } | undefined;
    seenRefKeys?: Set<string> | undefined;
    includeVoices?: boolean | undefined;
    skipIfEmpty?: boolean | undefined;
    isTrigger?: boolean | undefined;
    triggerGroup?: string | undefined;
    maxReplyExcerptChars?: number | undefined;
    disableMessageIdDedup?: boolean | undefined;
  },
) {
  const disableMessageIdDedup = params.disableMessageIdDedup === true;
  const mediaCues = formatMediaCues(params.media, params.albumProgress);
  const ref = collectReferencedAttachments(
    runtime.store,
    params.mediaOptions,
    params.threadKey,
    params.message,
    params.replyToMessageId,
    params.seenRefKeys,
    disableMessageIdDedup,
  );

  const voices: AppendChatVoiceInput[] = [];
  let deferredVoiceReply: DeferredVoiceReply | undefined;
  if (params.includeVoices !== false) {
    const epoch =
      params.epoch ?? runtime.store.getThreadEpoch(params.threadKey);
    const refVoices = collectReferencedVoices(
      runtime,
      params.threadKey,
      epoch,
      params.message,
      params.replyToMessageId,
      params.botInfo,
      params.seenRefKeys,
      disableMessageIdDedup,
    );
    if (params.primaryVoice) {
      voices.push(
        buildVoiceInput(
          runtime,
          params.threadKey,
          epoch,
          params.primaryVoice,
          "primary",
          disableMessageIdDedup ? undefined : params.message.message_id,
          extractVoiceCaptionTranscript(params.message, params.botInfo),
        ),
      );
    }
    voices.push(...refVoices.voices);
    deferredVoiceReply = refVoices.deferredVoiceReply;
  }

  const body = composeMessageBody([...mediaCues, ...ref.cues], params.text);
  const primaryAttachments = tagAttachments(
    params.media.attachments,
    "primary",
    disableMessageIdDedup ? undefined : params.message.message_id,
  );
  if (
    params.skipIfEmpty &&
    !body.trim() &&
    primaryAttachments.length === 0 &&
    ref.attachments.length === 0 &&
    !(params.message.external_reply && getQuoteText(params.message.quote))
  ) {
    return {
      inserted: false,
      seq: null as number | null,
      attachmentsToStore: [] as ExtractedImageAttachment[],
      deferredReply: undefined as DeferredReplyAttachment | undefined,
      deferredVoiceReply: undefined as DeferredVoiceReply | undefined,
    };
  }

  const attachmentsToStore = [...primaryAttachments, ...ref.attachments];
  const telegramMessageId =
    !disableMessageIdDedup && params.message.message_id > 0
      ? params.message.message_id
      : undefined;
  const { inserted, seq } = runtime.store.appendEvent({
    threadKey: params.threadKey,
    kind: "message",
    role: "user",
    content: formatIncomingContent(
      params.message,
      body,
      params.senderName,
      params.botInfo,
      {
        trailingColonWhenEmpty: voices.length > 0,
        maxReplyExcerptChars: params.maxReplyExcerptChars,
      },
    ),
    telegramMessageId,
    replyToMessageId: disableMessageIdDedup
      ? undefined
      : params.replyToMessageId,
    senderId: resolveVerifiedSenderUserId(params.message),
    senderName: params.senderName,
    chatTitle: params.chatTitle,
    createdAt: params.message.date * 1000,
    isTrigger: params.isTrigger,
    triggerGroup: params.triggerGroup,
    attachments: attachmentsToStore,
    voices: voices.length > 0 ? voices : undefined,
  });
  return {
    inserted,
    seq,
    attachmentsToStore,
    deferredReply: ref.deferredReply,
    deferredVoiceReply,
  };
}

function ingestThreadQueueItem(
  runtime: BotRuntime,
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
    if (!isMessageChatIngestAllowed(runtime.options, message)) {
      return { insertedSeqs: [] };
    }
    const taggedAttachments = tagAttachments(
      media.attachments,
      "primary",
      message.message_id,
    );
    const existingAttachments = runtime.store.getActiveAttachmentsForMessage(
      threadKey,
      message.message_id,
    );
    const isSameMedia =
      taggedAttachments.length > 0 &&
      taggedAttachments.length === existingAttachments.length &&
      taggedAttachments.every(
        (a, i) => a.fileUniqueId === existingAttachments[i]?.fileUniqueId,
      );

    let voiceInputs: AppendChatVoiceInput[] = [];
    let supersedePriorMessageVoices = false;
    const captionTranscript = extractVoiceCaptionTranscript(message, ctx.me);
    const existingVoices = primaryVoice
      ? runtime.store.getActiveVoicesForMessage(threadKey, message.message_id)
      : [];
    const hasSameVoice =
      primaryVoice !== null &&
      existingVoices.some((v) => v.fileUniqueId === primaryVoice.fileUniqueId);
    if (primaryVoice && !hasSameVoice) {
      voiceInputs = [
        buildVoiceInput(
          runtime,
          threadKey,
          runtime.store.getThreadEpoch(threadKey),
          primaryVoice,
          "primary",
          message.message_id,
          captionTranscript,
        ),
      ];
      supersedePriorMessageVoices = existingVoices.length > 0;
    }

    const attachmentsToStore = isSameMedia ? [] : taggedAttachments;
    const { inserted, seq } = runtime.store.appendEvent({
      threadKey,
      kind: "edit",
      role: "user",
      content: formatIncomingContent(
        message,
        composeMessageBody(formatMediaCues(media), text),
        senderName,
        ctx.me,
        { isEdited: true, trailingColonWhenEmpty: voiceInputs.length > 0 },
      ),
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
      if (primaryVoice && hasSameVoice) {
        const matching = existingVoices.filter(
          (v) => v.fileUniqueId === primaryVoice.fileUniqueId,
        );
        if (captionTranscript !== null) {
          for (const v of matching) {
            if (isVoiceEligibleForTranscription(v)) {
              applyVoiceTranscriptionUpdate(runtime, {
                threadKey,
                epoch: postEditEpoch,
                voice: v,
                update: {
                  transcriptStatus: "skipped",
                  transcriptText: null,
                  transcriptError: VOICE_CAPTION_SKIP_REASON,
                },
              });
            }
          }
        } else {
          for (const v of matching) {
            if (
              v.transcriptStatus === "skipped" &&
              v.transcriptError === VOICE_CAPTION_SKIP_REASON
            ) {
              const cached = resolveCachedVoiceTranscript(
                runtime,
                threadKey,
                postEditEpoch,
                v.fileUniqueId,
              );
              applyVoiceTranscriptionUpdate(runtime, {
                threadKey,
                epoch: postEditEpoch,
                voice: v,
                update:
                  cached !== null
                    ? {
                        transcriptStatus: "done",
                        transcriptText: cached,
                        transcriptError: null,
                      }
                    : {
                        transcriptStatus: "pending",
                        transcriptText: null,
                        transcriptError: null,
                      },
              });
            }
          }
        }
      }
      const cachedVoiceTranscript =
        captionTranscript === null
          ? resolveCachedVoiceTranscriptForMessage(
              runtime,
              threadKey,
              postEditEpoch,
              message,
              primaryVoice,
            )
          : null;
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
      return { insertedSeqs: [seq], insertedAttachments: attachmentsToStore };
    }
    return { insertedSeqs: [], insertedAttachments: [] };
  }

  const mediaOptions = getExtractMediaOptions(runtime.options);

  if (item.kind === "late_media_group") {
    if (!isMessageChatIngestAllowed(runtime.options, item.message)) {
      return { insertedSeqs: [] };
    }
    const { inserted, seq, attachmentsToStore } = ingestUserMessageEvent(
      runtime,
      {
        threadKey,
        ...item,
        botInfo: item.ctx.me,
        mediaOptions,
        includeVoices: false,
        skipIfEmpty: true,
      },
    );
    if (!inserted || seq === null) {
      return { insertedSeqs: [], insertedAttachments: [] };
    }
    recordProactiveIncomingMessage(runtime, {
      threadKey,
      botInfo: item.ctx.me,
      excludeSeqs: [seq],
      message: item.message,
      text: item.text,
      senderName: item.senderName,
    });
    return { insertedSeqs: [seq], insertedAttachments: attachmentsToStore };
  }

  if (item.kind === "message") {
    if (!isMessageChatIngestAllowed(runtime.options, item.message)) {
      return { insertedSeqs: [] };
    }
    const senderId = resolveVerifiedSenderUserId(item.message);
    const wouldReply =
      item.triggered &&
      areRepliesEnabled(runtime.options) &&
      isMessageReplyAllowed(runtime.options, item.message);
    const karmaGate = wouldReply
      ? evaluateKarmaGate(runtime, {
          threadKey,
          senderId,
          senderName: item.senderName,
        })
      : { allowed: false, karmaTone: undefined };
    const effectiveTrigger =
      options.asTrigger && wouldReply && karmaGate.allowed;

    const {
      inserted,
      seq,
      attachmentsToStore,
      deferredReply,
      deferredVoiceReply,
    } = ingestUserMessageEvent(runtime, {
      threadKey,
      ...item,
      botInfo: item.ctx.me,
      mediaOptions,
      isTrigger: effectiveTrigger,
      triggerGroup: effectiveTrigger ? options.triggerGroup : undefined,
    });
    if (!inserted || seq === null) return { insertedSeqs: [] };

    recordProactiveIncomingMessage(runtime, {
      threadKey,
      botInfo: item.ctx.me,
      excludeSeqs: [seq],
      message: item.message,
      text: item.text,
      senderName: item.senderName,
      primaryVoice: item.primaryVoice,
    });
    if (!effectiveTrigger) {
      return { insertedSeqs: [seq], insertedAttachments: attachmentsToStore };
    }
    return {
      insertedSeqs: [seq],
      triggerInfo: {
        ctx: item.ctx,
        replyTargetMessageId: item.message.message_id,
        senderId,
        senderName: item.senderName,
        botUsername: item.ctx.me.username,
        rawTriggerText: formatKarmaTriggerText(item.media, item.trimmedText),
        triggerEventSeqs: [seq],
        pinnedEventSeqs: [seq],
        replyToMessageIds:
          item.replyToMessageId !== undefined ? [item.replyToMessageId] : [],
        createdAtMs: item.message.date * 1000,
        deferredReplies: deferredReply
          ? [{ eventSeq: seq, ...deferredReply }]
          : [],
        deferredVoiceReplies: deferredVoiceReply
          ? [{ eventSeq: seq, ...deferredVoiceReply }]
          : [],
        karmaTone: karmaGate.karmaTone,
      },
    };
  }

  // item.kind === "media_group"
  const allowedItems = item.items.filter((e) =>
    isMessageChatIngestAllowed(runtime.options, e.message),
  );
  if (allowedItems.length === 0) return { insertedSeqs: [] };

  const triggeringItem = areRepliesEnabled(runtime.options)
    ? allowedItems.find(
        (e) => e.triggered && isMessageReplyAllowed(runtime.options, e.message),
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
  let triggerTarget: BufferedMediaGroupItem | undefined;

  const epoch = runtime.store.getThreadEpoch(threadKey);
  for (const [index, entry] of allowedItems.entries()) {
    const res = ingestUserMessageEvent(runtime, {
      threadKey,
      message: entry.message,
      text: entry.text,
      senderName: entry.senderName,
      chatTitle: getChatTitle(entry.message.chat),
      botInfo: entry.ctx.me,
      replyToMessageId: entry.replyToMessageId,
      media: entry.media,
      mediaOptions,
      epoch,
      albumProgress: { index: index + 1, total: allowedItems.length },
      seenRefKeys,
      isTrigger: albumTriggersReply,
      triggerGroup: albumTriggersReply
        ? (options.triggerGroup ?? entry.message.media_group_id)
        : undefined,
    });
    if (!res.inserted || res.seq === null) continue;
    insertedSeqs.push(res.seq);
    insertedAttachments.push(...res.attachmentsToStore);
    if (res.deferredReply) {
      deferredReplies.push({ eventSeq: res.seq, ...res.deferredReply });
    }
    if (res.deferredVoiceReply) {
      deferredVoiceReplies.push({
        eventSeq: res.seq,
        ...res.deferredVoiceReply,
      });
    }
    if (
      albumTriggersReply &&
      entry.triggered &&
      isMessageReplyAllowed(runtime.options, entry.message) &&
      !triggerTarget
    ) {
      triggerTarget = entry;
    }
  }

  const joinedText = allowedItems
    .map((e) => e.text.trim())
    .filter(Boolean)
    .join("\n");
  if (insertedSeqs.length > 0) {
    const rep =
      allowedItems.find((e) => e.text.trim().length > 0) ?? allowedItems[0]!;
    recordProactiveIncomingMessage(runtime, {
      threadKey,
      botInfo: rep.ctx.me,
      excludeSeqs: insertedSeqs,
      message: rep.message,
      text: joinedText,
      senderName: rep.senderName,
    });
  }

  if (!triggerTarget || !albumTriggersReply) {
    return { insertedSeqs, insertedAttachments };
  }

  return {
    insertedSeqs,
    triggerInfo: {
      ctx: triggerTarget.ctx,
      replyTargetMessageId: triggerTarget.message.message_id,
      senderId: resolveVerifiedSenderUserId(triggerTarget.message),
      senderName: triggerTarget.senderName,
      botUsername: triggerTarget.ctx.me.username,
      rawTriggerText: allowedItems
        .map((e, index) =>
          formatKarmaTriggerText(e.media, e.text.trim(), {
            index: index + 1,
            total: allowedItems.length,
          }),
        )
        .filter(Boolean)
        .join("\n"),
      triggerEventSeqs: insertedSeqs,
      pinnedEventSeqs: insertedSeqs,
      replyToMessageIds: Array.from(
        new Set(
          [
            triggerTarget.replyToMessageId,
            ...deferredReplies.map((d) => d.replyToMessageId),
            ...deferredVoiceReplies.map((d) => d.replyToMessageId),
          ].filter((id): id is number => id !== undefined),
        ),
      ),
      createdAtMs: triggerTarget.message.date * 1000,
      deferredReplies,
      deferredVoiceReplies,
      karmaTone: karmaGate.karmaTone,
    },
  };
}

function snapshotActiveDeferredVoices(
  runtime: BotRuntime,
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
    const persisted = existing
      ? runtime.store
          .getVoicesForEventSeq(existing.eventSeq)
          .find((v) => v.id === existing.id)
      : undefined;
    if (persisted) {
      resolvedDeferredVoices.set(deferred.replyToMessageId, persisted);
    }
  }
}

function reattachEvictedDeferredMedia(
  runtime: BotRuntime,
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
        runtime.store.hasActiveEventWithVoice(
          threadKey,
          deferred.replyToMessageId,
        ) ||
        runtime.store
          .getVoicesForEventSeq(deferred.eventSeq)
          .some(
            (v) =>
              v.sourceRole === "reply" &&
              v.originTelegramMessageId === deferred.replyToMessageId,
          )
      ) {
        continue;
      }
      const snap = resolvedDeferredVoices.get(deferred.replyToMessageId);
      const input =
        snap && snap.fileUniqueId === deferred.voice.fileUniqueId
          ? toVoiceInput(deferred.voice, "reply", deferred.replyToMessageId, {
              transcriptStatus: snap.transcriptStatus,
              transcriptText:
                snap.transcriptStatus === "skipped" &&
                snap.transcriptError === VOICE_CAPTION_SKIP_REASON &&
                snap.transcriptText === null &&
                deferred.captionTranscript
                  ? deferred.captionTranscript
                  : snap.transcriptText,
              transcriptError: snap.transcriptError,
              transcriptAttempts: snap.transcriptAttempts,
            })
          : buildVoiceInput(
              runtime,
              threadKey,
              currentEpoch,
              deferred.voice,
              "reply",
              deferred.replyToMessageId,
              deferred.captionTranscript,
            );
      runtime.store.attachVoicesToEvent(deferred.eventSeq, [input]);
    }
  }

  for (const deferred of deferredReplies) {
    if (
      !reattachedDeferredReplies.has(deferred) &&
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

async function resolveMediaWithTelemetry(
  runtime: BotRuntime,
  collector: ReplyTelemetryCollector,
  params: {
    threadKey: string;
    snapshotEpoch: number;
    messages: Parameters<typeof resolvePromptMessagesForAgent>[0];
    pinnedTelegramMessageIds: ReadonlySet<number>;
    pinnedEventSeqs: ReadonlySet<number>;
    isIncremental?: boolean | undefined;
    onPrefixCommit: (commit: () => void) => void;
    fallbackOnError?: (() => AgentMessage[]) | undefined;
  },
): Promise<AgentMessage[]> {
  const mediaSettings = getEffectiveMediaSettings(runtime.options);
  let mediaStats: MediaResolutionStats | undefined;
  const startedAt = collector.now();
  try {
    return await resolvePromptMessagesForAgent(params.messages, {
      downloader: runtime.downloader,
      pinnedTelegramMessageIds:
        params.pinnedTelegramMessageIds.size > 0
          ? params.pinnedTelegramMessageIds
          : undefined,
      pinnedEventSeqs: params.pinnedEventSeqs,
      maxImagesPerRequest: mediaSettings.maxImagesPerRequest,
      maxTotalImageBytesPerRequest: mediaSettings.maxTotalImageBytesPerRequest,
      imagesEnabled: mediaSettings.imagesEnabled,
      imageDetail: mediaSettings.imageDetail,
      prefixCache: runtime.imagePrefixCache,
      prefixScopeKey: `${params.threadKey}:${params.snapshotEpoch}`,
      isIncrementalTail: params.isIncremental,
      onPrefixCommit: params.onPrefixCommit,
      onStats: (stats) => {
        mediaStats = stats;
      },
    });
  } catch (error) {
    if (!params.fallbackOnError) throw error;
    logErr(
      runtime.options.logger,
      "warn",
      "steering_media_resolution_failed",
      "Failed to resolve steered media:",
      error,
      { threadKey: params.threadKey },
    );
    return params.fallbackOnError();
  } finally {
    collector.recordMedia(
      Math.max(0, collector.now() - startedAt),
      mediaStats ?? EMPTY_MEDIA_STATS,
      params.isIncremental ? { isIncremental: true } : undefined,
    );
  }
}

async function runThreadTurn(
  runtime: BotRuntime,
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
    prep: UnpreparedBatchState = createEmptyUnpreparedBatch(),
  ): UnpreparedBatchState => {
    for (const entry of batch) {
      const info = ingestThreadQueueItem(runtime, threadKey, entry.item, {
        asTrigger: entry.isTrigger,
        triggerGroup: entry.isTrigger ? runTriggerGroup : undefined,
      }).triggerInfo;
      if (!info) continue;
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
      activeSenderId ??= info.senderId;
      activeSenderName = info.senderName;
      if (info.karmaTone !== undefined) activeKarmaTone = info.karmaTone;
      for (const seq of info.triggerEventSeqs) {
        prep.triggerEventSeqs.add(seq);
        prep.karmaExcludedSeqs.add(seq);
      }
      for (const seq of info.pinnedEventSeqs) allPinnedEventSeqs.add(seq);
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
      prep.karmaTelegramMessageId = info.replyTargetMessageId;
      prep.karmaSenderId = info.senderId;
      prep.karmaSenderName = info.senderName;
      prep.karmaBotUsername = info.botUsername;
    }
    return prep;
  };

  let pendingPrep = absorbBatch(initialBatch);
  if (replyTargetMessageId === undefined || latestCtx === undefined) return;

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
    onError: (error) =>
      logErr(
        runtime.options.logger,
        "warn",
        "typing_action_failed",
        "Failed to send typing chat action:",
        error,
        { threadKey },
      ),
  });

  const prefixRollback = createPrefixRollbackGuard(runtime, threadKey);

  const resolveVoicesAndKarma = async (
    prep: UnpreparedBatchState,
    targetResolvedVoices: Map<number, StoredVoice>,
    includePassiveLookback?: boolean,
  ): Promise<void> => {
    const startedAt = collector.now();
    try {
      collector.recordVoice(
        await resolveVoicesForTrigger(runtime, {
          threadKey,
          prep,
          resolvedDeferredVoices: targetResolvedVoices,
          includePassiveLookback,
          now: () => collector.now(),
        }),
      );
    } catch (error) {
      collector.recordVoice({
        durationMs: Math.max(0, collector.now() - startedAt),
        candidateCount: 0,
        transcribedCount: 0,
        cacheHitCount: 0,
        failedCount: 0,
      });
      logErr(
        runtime.options.logger,
        "warn",
        "voice_resolution_failed",
        "Failed to resolve voice messages:",
        error,
        { threadKey },
      );
    }
    // Refresh snapshots after resolution so newly transcribed terminal statuses
    // overwrite any earlier pending snapshot before compaction can evict them.
    snapshotActiveDeferredVoices(
      runtime,
      threadKey,
      prep.deferredVoiceReplies,
      targetResolvedVoices,
    );
    // Schedule background karma evaluation AFTER voice resolution so spoken transcripts are evaluated.
    scheduleBatchKarmaEvaluation(runtime, threadKey, prep);
  };

  let firstSentMessage: SentTelegramMessage | undefined;
  let assistantEvent: ReturnType<ChatThreadStore["appendEvent"]> | undefined;

  try {
    try {
      const arrivedDuringTyping = handle.takePreLlmBatch();
      if (arrivedDuringTyping.length > 0) {
        absorbBatch(arrivedDuringTyping, resolvedDeferredVoices, pendingPrep);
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
          await resolveVoicesAndKarma(pendingPrep, resolvedDeferredVoices);

          // Emergency-overflow safety net (200% threshold): moderate overflows
          // (100%-200%) are sent intact and compacted asynchronously post-reply.
          currentStage = "compaction";
          const compactionStart = collector.now();
          try {
            const { reason } = await compactThreadIfNeeded(
              runtime.store,
              runtime.agent,
              threadKey,
              { thresholdRatio: DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO },
            );
            collector.recordCompaction({
              durationMs: Math.max(0, collector.now() - compactionStart),
              ran: reason !== "within-budget",
              outcome: reason as CompactionOutcome,
            });
            if (reason === "compacted") {
              runtime.backgroundCompaction.recordSuccess(threadKey);
            } else if (reason === "empty-summary") {
              runtime.backgroundCompaction.recordFailure(threadKey);
            }
          } catch (error) {
            collector.recordCompaction({
              durationMs: Math.max(0, collector.now() - compactionStart),
              ran: true,
              outcome: "failed",
            });
            runtime.backgroundCompaction.recordFailure(threadKey);
            logErr(
              runtime.options.logger,
              "warn",
              "compaction_failed",
              "Failed to compact thread context:",
              error,
              { threadKey },
            );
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
        const snapshot = runtime.store.getPromptSnapshot(threadKey);
        const snapshotMaxSeq = runtime.store.getMaxActiveEventSeq(threadKey);
        if (snapshotMaxSeq !== null) {
          runtime.activePromptSnapshotMaxSeq.set(threadKey, snapshotMaxSeq);
        } else {
          runtime.activePromptSnapshotMaxSeq.delete(threadKey);
        }
        snapshotEpoch = snapshot.epoch;
        pendingPrefixCommit = undefined;
        messages = applyKarmaToneGuidance(
          await resolveMediaWithTelemetry(runtime, collector, {
            threadKey,
            snapshotEpoch: snapshot.epoch,
            messages: snapshot.messages,
            pinnedTelegramMessageIds: allPinnedReplyToMessageIds,
            pinnedEventSeqs: allPinnedEventSeqs,
            onPrefixCommit: (commit) => {
              pendingPrefixCommit = commit;
            },
          }),
          activeKarmaTone,
        );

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
        if (activeKarmaTone.shouldWarnOnce) appliedWarnGuidance = true;
      }

      const { chatId, topicId } = parseThreadKey(threadKey);
      const toolContext = buildToolExecutionContext(runtime, {
        threadKey,
        chatId,
        topicId,
        messageId: replyTargetMessageId,
        senderId: activeSenderId,
        senderName: activeSenderName,
      });

      const consumeSteeringMessages =
        activeSenderId !== undefined
          ? async (): Promise<AgentMessage[]> => {
              const steeredItems = handle.takeSteeringTriggers();
              if (steeredItems.length === 0) return [];
              const steeredResolvedVoices = new Map<number, StoredVoice>();
              const steeredPrep = absorbBatch(
                steeredItems.map((item) => ({
                  item,
                  isTrigger: true,
                  senderId: activeSenderId,
                })),
                steeredResolvedVoices,
              );
              if (steeredPrep.triggerEventSeqs.size === 0) return [];
              if (replyTargetMessageId !== undefined) {
                toolContext.messageId = replyTargetMessageId;
              }

              const pendingReplyVoiceIds = new Set(
                steeredPrep.deferredVoiceReplies
                  .filter((d) => {
                    const v = steeredResolvedVoices.get(d.replyToMessageId);
                    return v && v.transcriptStatus !== "done";
                  })
                  .map((d) => d.replyToMessageId),
              );

              await resolveVoicesAndKarma(
                steeredPrep,
                steeredResolvedVoices,
                false,
              );
              // Re-attach any evicted deferred voices/images synchronously right before
              // getPromptMessageForEvents (no awaits in between).
              reattachEvictedDeferredMedia(
                runtime,
                threadKey,
                steeredPrep.deferredVoiceReplies,
                steeredResolvedVoices,
                steeredPrep.deferredReplies,
                new Set(),
              );

              const newlyResolvedReplyVoiceLines: string[] = [];
              for (const replyId of pendingReplyVoiceIds) {
                if (!runtime.store.hasActiveEventWithVoice(threadKey, replyId))
                  continue;
                const updated = runtime.store.getActivePrimaryVoiceForMessage(
                  threadKey,
                  replyId,
                );
                if (updated?.transcriptStatus !== "done") continue;
                const alreadyAttached = Array.from(
                  steeredPrep.triggerEventSeqs,
                ).some((seq) =>
                  runtime.store
                    .getVoicesForEventSeq(seq)
                    .some(
                      (v) =>
                        v.sourceRole === "reply" &&
                        (v.originTelegramMessageId === replyId ||
                          v.fileUniqueId === updated.fileUniqueId),
                    ),
                );
                const sanitized = !alreadyAttached
                  ? sanitizeVoiceTranscript(updated.transcriptText ?? "")
                  : "";
                if (sanitized) {
                  newlyResolvedReplyVoiceLines.push(
                    `[replied voice ${formatVoiceDuration(updated.duration)}]: ${sanitized}`,
                  );
                }
              }

              const promptMessage = runtime.store.getPromptMessageForEvents(
                Array.from(steeredPrep.triggerEventSeqs),
                "[Follow-up message]",
              );
              if (!promptMessage) return [];
              const prevMaxSeq =
                runtime.activePromptSnapshotMaxSeq.get(threadKey);
              const nextMaxSeq = Math.max(
                prevMaxSeq ?? -1,
                ...steeredPrep.triggerEventSeqs,
              );
              if (nextMaxSeq >= 0) {
                runtime.activePromptSnapshotMaxSeq.set(threadKey, nextMaxSeq);
              }

              let steeredMessages = await resolveMediaWithTelemetry(
                runtime,
                collector,
                {
                  threadKey,
                  snapshotEpoch,
                  messages: [promptMessage],
                  pinnedTelegramMessageIds: steeredPrep.replyToMessageIds,
                  pinnedEventSeqs: steeredPrep.triggerEventSeqs,
                  isIncremental: true,
                  onPrefixCommit: (commit) => {
                    commit();
                    prefixRollback.markCommitted();
                  },
                  fallbackOnError: () => [
                    { role: "user", content: promptMessage.content },
                  ],
                },
              );

              if (newlyResolvedReplyVoiceLines.length > 0) {
                steeredMessages = appendTextSuffixToLastMessage(
                  steeredMessages,
                  `\n${newlyResolvedReplyVoiceLines.join("\n")}`,
                );
              }
              if (activeKarmaTone?.coolTone && steeredMessages.length > 0) {
                const needsWarnNow =
                  activeKarmaTone.shouldWarnOnce && !appliedWarnGuidance;
                if (needsWarnNow || !appliedCoolTone) {
                  steeredMessages = applyKarmaToneGuidance(steeredMessages, {
                    ...activeKarmaTone,
                    shouldWarnOnce: needsWarnNow,
                  });
                  appliedCoolTone = true;
                  if (needsWarnNow) appliedWarnGuidance = true;
                }
              }
              return steeredMessages;
            }
          : undefined;

      prefixRollback.captureAndCommit(snapshotEpoch, pendingPrefixCommit);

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
        if (error instanceof PromptPrefixMutationError) throw error;
        replyFailed = true;
        turnOutcome = "failed";
        turnFailure = { stage: agentFailedStage ?? "llm", error };
      }
    } finally {
      typing.stop();
    }

    const replyOptions = makeReplyParams(replyTargetMessageId);
    const sendPlainReply = (text: string) =>
      measureTelegramSend(() => latestCtx!.reply(text, replyOptions));

    currentStage = "telegram_send";
    if (replyFailed) {
      await sendPlainReply(ERROR_MESSAGE);
      return;
    }
    if (!answer) {
      turnOutcome = "empty";
      await sendPlainReply(EMPTY_RESPONSE_MESSAGE);
      return;
    }

    const sendResult = await sendRichOrPlainChunks({
      text: answer,
      logger: runtime.options.logger,
      fallbackEvent: "rich_message_fallback",
      fallbackConsoleMessage:
        "Rich message rejected, falling back to plain text:",
      fallbackFields: { threadKey },
      sendRich: (markdown, isFirst) =>
        measureTelegramSend(() =>
          latestCtx!.replyWithRichMessage(
            { markdown },
            isFirst ? replyOptions : undefined,
          ),
        ),
      sendPlain: (chunk, isFirst) =>
        measureTelegramSend(() =>
          latestCtx!.reply(chunk, isFirst ? replyOptions : undefined),
        ),
    });
    if (sendResult.empty) {
      turnOutcome = "empty";
      await sendPlainReply(EMPTY_RESPONSE_MESSAGE);
      return;
    }
    firstSentMessage = sendResult.firstSentMessage;

    assistantEvent = persistAssistantEvent(runtime, {
      threadKey,
      content: answer,
      sentMessage: firstSentMessage,
      botId: latestCtx.me.id,
      replyToMessageId: replyTargetMessageId,
      onPersisted: () => {
        prefixRollback.markPersisted();
      },
    });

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
      collector.recordBackgroundCompactionScheduled(
        runtime.backgroundCompaction.schedule(threadKey, assistantEvent.seq),
      );
    }
  } catch (error) {
    if (turnFailure === undefined) {
      turnOutcome = "failed";
      turnFailure = { stage: currentStage, error };
    }
    throw error;
  } finally {
    runtime.activePromptSnapshotMaxSeq.delete(threadKey);
    prefixRollback.rollbackIfNeeded();
    const snapshot = collector.finalize({
      outcome: turnOutcome,
      ...(turnFailure !== undefined ? { failedStage: turnFailure.stage } : {}),
    });
    if (turnOutcome === "failed") {
      logWithFallback(
        runtime.options.logger,
        "error",
        "reply_failed",
        formatReplyLogFields(snapshot, {
          error: turnFailure?.error,
          secrets: [runtime.botToken],
        }),
        "Failed to generate agent response:",
        sanitizeReplyErrorMessage(turnFailure?.error, [runtime.botToken]),
      );
    } else {
      runtime.options.logger?.info(
        "reply_completed",
        formatReplyLogFields(snapshot),
      );
    }
  }
}

function enqueueThreadItem(
  runtime: BotRuntime,
  threadKey: string,
  item: ThreadQueueItem,
): Promise<void> | undefined {
  if (runtime.shouldDetachUpdates()) {
    runtime.threadCoordinator.enqueueDetached(threadKey, item);
    return undefined;
  }
  return runtime.threadCoordinator.enqueue(threadKey, item);
}

function extractNonAlbumMedia(
  options: CreateBotOptions,
  message: Message,
  trimmedText: string,
  primaryVoice: ExtractedVoiceMetadata | null,
): ExtractedMediaResult {
  return extractMessageMedia(message, {
    ...getExtractMediaOptions(options),
    includeNonImagePlaceholder:
      !primaryVoice &&
      (Boolean(trimmedText) ||
        message.forward_origin !== undefined ||
        message.external_reply !== undefined),
  });
}

function hasSupportedGuestContent(
  message: Message,
  trimmedText: string,
  primaryVoice: ExtractedVoiceMetadata | null,
  media: ExtractedMediaResult,
  mediaOptions: {
    maxImageBytes: number | undefined;
    maxPhotoDimension: number | undefined;
  },
): boolean {
  if (
    trimmedText.length > 0 ||
    primaryVoice !== null ||
    media.attachments.length > 0 ||
    media.placeholders.length > 0 ||
    getQuoteText(message.quote).length > 0
  ) {
    return true;
  }

  const replyTo = getValidReplyTarget(message);
  if (replyTo) {
    if (
      getMessageText(replyTo).trim().length > 0 ||
      extractVoiceMetadata(replyTo) !== null
    ) {
      return true;
    }
    const refMedia = extractReferencedImage(replyTo, mediaOptions);
    if (refMedia.attachments.length > 0 || refMedia.placeholders.length > 0) {
      return true;
    }
  }

  if (message.external_reply) {
    if (extractVoiceMetadata(message.external_reply) !== null) {
      return true;
    }
    const extMedia = extractReferencedImage(
      message.external_reply,
      mediaOptions,
    );
    if (extMedia.attachments.length > 0 || extMedia.placeholders.length > 0) {
      return true;
    }
  }

  return false;
}

interface GuestTurnInput {
  ctx: Context;
  message: Message;
  threadKey: string;
  inlineMessageId: string;
  senderId: number | undefined;
  senderName: string;
  chatTitle: string | undefined;
  text: string;
  trimmedText: string;
  primaryVoice: ExtractedVoiceMetadata | null;
  media: ExtractedMediaResult;
  replyToMessageId: number | undefined;
  karmaTone: KarmaToneGuidance | undefined;
}

async function runGuestTurn(
  runtime: BotRuntime,
  input: GuestTurnInput,
): Promise<void> {
  const {
    ctx,
    message,
    threadKey,
    inlineMessageId,
    senderId,
    senderName,
    chatTitle,
    text,
    trimmedText,
    primaryVoice,
    media,
    replyToMessageId,
    karmaTone,
  } = input;

  const collector = createReplyTelemetryCollector({ threadKey });
  let currentStage: ReplyFailedStage = "unknown";
  let turnOutcome: ReplyOutcome = "ok";
  let turnFailure: { stage: ReplyFailedStage; error: unknown } | undefined;
  let placeholderUpdated = false;

  const measureTelegramSend = async <T>(fn: () => Promise<T>): Promise<T> => {
    const sendStart = collector.now();
    try {
      return await fn();
    } finally {
      collector.addTelegramSendMs(collector.now() - sendStart);
    }
  };

  const editGuestPlainText = async (rawText: string): Promise<void> => {
    const plain =
      truncatePlainTextMessage(rawText, MAX_PLAIN_MESSAGE_CHARS) ||
      EMPTY_RESPONSE_MESSAGE;
    await measureTelegramSend(() =>
      runtime.bot.api.editMessageTextInline(inlineMessageId, plain),
    );
    placeholderUpdated = true;
  };

  const isPrivateGuestDm = message.chat.type === "private";
  const effectiveReplyToMessageId = isPrivateGuestDm
    ? undefined
    : replyToMessageId;

  const prefixRollback = createPrefixRollbackGuard(runtime, threadKey);

  try {
    const mediaOptions = getExtractMediaOptions(runtime.options);
    const triggerGroup = `guest:${crypto.randomUUID()}`;
    const ingested = ingestUserMessageEvent(runtime, {
      threadKey,
      message,
      text,
      senderName,
      chatTitle,
      botInfo: ctx.me,
      replyToMessageId: effectiveReplyToMessageId,
      media,
      mediaOptions,
      primaryVoice,
      isTrigger: true,
      triggerGroup,
      maxReplyExcerptChars: MAX_GUEST_REPLY_EXCERPT_CHARS,
      disableMessageIdDedup: isPrivateGuestDm,
    });

    if (!ingested.inserted || ingested.seq === null) {
      runtime.options.logger?.info("guest_duplicate_message_skipped", {
        threadKey,
        telegramMessageId: message.message_id,
      });
      turnOutcome = "empty";
      await editGuestPlainText(EMPTY_RESPONSE_MESSAGE);
      return;
    }

    const prep = createEmptyUnpreparedBatch();
    const resolvedDeferredVoices = new Map<number, StoredVoice>();
    const allDeferredReplies: PendingDeferredReply[] = [];
    const allDeferredVoiceReplies: PendingDeferredVoiceReply[] = [];
    const allPinnedEventSeqs = new Set<number>([ingested.seq]);
    const allPinnedReplyToMessageIds = new Set<number>();

    prep.triggerEventSeqs.add(ingested.seq);
    prep.karmaExcludedSeqs.add(ingested.seq);
    if (effectiveReplyToMessageId !== undefined) {
      allPinnedReplyToMessageIds.add(effectiveReplyToMessageId);
      prep.replyToMessageIds.add(effectiveReplyToMessageId);
    }
    if (ingested.deferredReply) {
      const pending = { eventSeq: ingested.seq, ...ingested.deferredReply };
      allDeferredReplies.push(pending);
      prep.deferredReplies.push(pending);
    }
    if (ingested.deferredVoiceReply) {
      const pending = {
        eventSeq: ingested.seq,
        ...ingested.deferredVoiceReply,
      };
      allDeferredVoiceReplies.push(pending);
      prep.deferredVoiceReplies.push(pending);
    }
    prep.createdAtMs = message.date * 1000;
    const karmaText = formatKarmaTriggerText(media, trimmedText);
    if (karmaText.trim().length > 0) {
      prep.rawTriggerTexts.push(karmaText);
    }
    prep.karmaTelegramMessageId =
      !isPrivateGuestDm && message.message_id > 0
        ? message.message_id
        : undefined;
    prep.karmaSenderId = senderId;
    prep.karmaSenderName = senderName;
    prep.karmaBotUsername = ctx.me.username;

    if (prep.deferredVoiceReplies.length > 0) {
      snapshotActiveDeferredVoices(
        runtime,
        threadKey,
        prep.deferredVoiceReplies,
        resolvedDeferredVoices,
      );
    }

    currentStage = "voice";
    const voiceStartedAt = collector.now();
    try {
      collector.recordVoice(
        await resolveVoicesForTrigger(runtime, {
          threadKey,
          prep,
          resolvedDeferredVoices,
          includePassiveLookback: false,
          now: () => collector.now(),
        }),
      );
    } catch (error) {
      collector.recordVoice({
        durationMs: Math.max(0, collector.now() - voiceStartedAt),
        candidateCount: 0,
        transcribedCount: 0,
        cacheHitCount: 0,
        failedCount: 0,
      });
      logErr(
        runtime.options.logger,
        "warn",
        "voice_resolution_failed",
        "Failed to resolve guest voice messages:",
        error,
        { threadKey },
      );
    }
    snapshotActiveDeferredVoices(
      runtime,
      threadKey,
      prep.deferredVoiceReplies,
      resolvedDeferredVoices,
    );
    scheduleBatchKarmaEvaluation(runtime, threadKey, prep);

    currentStage = "compaction";
    const compactionStart = collector.now();
    try {
      const { reason } = await compactThreadIfNeeded(
        runtime.store,
        runtime.agent,
        threadKey,
        { thresholdRatio: DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO },
      );
      collector.recordCompaction({
        durationMs: Math.max(0, collector.now() - compactionStart),
        ran: reason !== "within-budget",
        outcome: reason as CompactionOutcome,
      });
      if (reason === "compacted") {
        runtime.backgroundCompaction.recordSuccess(threadKey);
      } else if (reason === "empty-summary") {
        runtime.backgroundCompaction.recordFailure(threadKey);
      }
    } catch (error) {
      collector.recordCompaction({
        durationMs: Math.max(0, collector.now() - compactionStart),
        ran: true,
        outcome: "failed",
      });
      runtime.backgroundCompaction.recordFailure(threadKey);
      logErr(
        runtime.options.logger,
        "warn",
        "compaction_failed",
        "Failed to compact guest thread context:",
        error,
        { threadKey },
      );
    }

    reattachEvictedDeferredMedia(
      runtime,
      threadKey,
      allDeferredVoiceReplies,
      resolvedDeferredVoices,
      allDeferredReplies,
      new Set(),
    );

    currentStage = "media";
    const snapshot = runtime.store.getPromptSnapshot(threadKey);
    const snapshotMaxSeq = runtime.store.getMaxActiveEventSeq(threadKey);
    if (snapshotMaxSeq !== null) {
      runtime.activePromptSnapshotMaxSeq.set(threadKey, snapshotMaxSeq);
    } else {
      runtime.activePromptSnapshotMaxSeq.delete(threadKey);
    }
    let pendingPrefixCommit: (() => void) | undefined;
    const messages = applyKarmaToneGuidance(
      await resolveMediaWithTelemetry(runtime, collector, {
        threadKey,
        snapshotEpoch: snapshot.epoch,
        messages: snapshot.messages,
        pinnedTelegramMessageIds: allPinnedReplyToMessageIds,
        pinnedEventSeqs: allPinnedEventSeqs,
        onPrefixCommit: (commit) => {
          pendingPrefixCommit = commit;
        },
      }),
      karmaTone,
    );
    const appliedWarnGuidance = Boolean(
      karmaTone?.coolTone &&
      karmaTone.shouldWarnOnce &&
      messages.at(-1)?.role === "user",
    );

    const { chatId, topicId } = parseThreadKey(threadKey);
    const toolContext = buildToolExecutionContext(runtime, {
      threadKey,
      chatId,
      topicId,
      isGuest: true,
      messageId: message.message_id,
      senderId,
      senderName,
    });

    prefixRollback.captureAndCommit(snapshot.epoch, pendingPrefixCommit);

    currentStage = "llm";
    let answer: string | undefined;
    let replyFailed = false;
    let agentFailedStage: "tool_resolve" | "llm" | undefined;
    try {
      answer = await runtime.agent.reply({
        sessionId: `tg:${threadKey}`,
        cacheKey: `tg:${threadKey}:e${snapshot.epoch}`,
        messages,
        botUsername: ctx.me.username,
        isGuest: true,
        toolContext,
        onTelemetry: (telemetry) => {
          agentFailedStage = telemetry.failedStage;
          collector.recordAgentTelemetry(telemetry);
        },
      });
    } catch (error) {
      if (error instanceof PromptPrefixMutationError) throw error;
      replyFailed = true;
      turnOutcome = "failed";
      turnFailure = { stage: agentFailedStage ?? "llm", error };
    }

    currentStage = "telegram_send";
    if (replyFailed) {
      await editGuestPlainText(ERROR_MESSAGE);
      return;
    }
    if (!answer || !answer.trim()) {
      turnOutcome = "empty";
      await editGuestPlainText(EMPTY_RESPONSE_MESSAGE);
      return;
    }

    const richMarkdown = prepareSingleRichMessage(answer);
    if (!richMarkdown) {
      const plain = truncatePlainTextMessage(answer, MAX_PLAIN_MESSAGE_CHARS);
      if (!plain) {
        turnOutcome = "empty";
        await editGuestPlainText(EMPTY_RESPONSE_MESSAGE);
        return;
      }
      await measureTelegramSend(() =>
        runtime.bot.api.editMessageTextInline(inlineMessageId, plain),
      );
      placeholderUpdated = true;
    } else {
      try {
        await measureTelegramSend(() =>
          runtime.bot.api.editMessageTextInline(inlineMessageId, {
            markdown: richMarkdown,
          }),
        );
        placeholderUpdated = true;
      } catch (error) {
        if (!(error instanceof GrammyError && error.error_code === 400)) {
          throw error;
        }
        const details: LogFields = {
          threadKey,
          errorCode: error.error_code,
          description: error.description,
        };
        logWithFallback(
          runtime.options.logger,
          "warn",
          "guest_rich_message_fallback",
          details,
          "Guest rich message rejected, falling back to plain text:",
          details,
        );
        await editGuestPlainText(answer);
      }
    }

    const assistantEvent = persistAssistantEvent(runtime, {
      threadKey,
      content: answer,
      sentMessage: undefined,
      botId: ctx.me.id,
      replyToMessageId: effectiveReplyToMessageId,
      onPersisted: () => {
        prefixRollback.markPersisted();
      },
    });

    if (runtime.options.karmaStore && karmaTone) {
      runtime.options.karmaStore.markReplySent(
        karmaTone.senderId,
        toKarmaPolicy(runtime.options.settingsStore?.get()),
        {
          warned: appliedWarnGuidance,
          inCooldown: karmaTone.inCooldown,
          senderName: karmaTone.senderName,
        },
        runtime.options.karmaNowMs?.(),
      );
    }

    if (assistantEvent.inserted && assistantEvent.seq !== null) {
      collector.recordBackgroundCompactionScheduled(
        runtime.backgroundCompaction.schedule(threadKey, assistantEvent.seq),
      );
    }
  } catch (error) {
    if (turnFailure === undefined) {
      turnOutcome = "failed";
      turnFailure = { stage: currentStage, error };
    }
    if (!placeholderUpdated) {
      try {
        await editGuestPlainText(ERROR_MESSAGE);
      } catch (editError) {
        logErr(
          runtime.options.logger,
          "warn",
          "guest_error_fallback_edit_failed",
          "Failed to update guest placeholder after error:",
          editError,
          { threadKey },
        );
      }
    }
    throw error;
  } finally {
    runtime.activePromptSnapshotMaxSeq.delete(threadKey);
    prefixRollback.rollbackIfNeeded();
    const snapshot = collector.finalize({
      outcome: turnOutcome,
      ...(turnFailure !== undefined ? { failedStage: turnFailure.stage } : {}),
    });
    if (turnOutcome === "failed") {
      logWithFallback(
        runtime.options.logger,
        "error",
        "reply_failed",
        formatReplyLogFields(snapshot, {
          error: turnFailure?.error,
          secrets: [runtime.botToken],
        }),
        "Failed to generate guest agent response:",
        sanitizeReplyErrorMessage(turnFailure?.error, [runtime.botToken]),
      );
    } else {
      runtime.options.logger?.info(
        "reply_completed",
        formatReplyLogFields(snapshot),
      );
    }
  }
}

async function handleGuestMessage(
  runtime: BotRuntime,
  ctx: Context & { guestMessage: Message },
): Promise<void> {
  const message = ctx.guestMessage;
  if (message.from?.id === ctx.me.id) return;

  const guestQueryId = message.guest_query_id?.trim();
  if (!guestQueryId) return;

  if (!isGuestModeEnabled(runtime.options)) return;
  if (!areRepliesEnabled(runtime.options)) return;
  if (!isGuestReplyAllowed(runtime.options.settingsStore?.get(), message)) {
    return;
  }

  const threadKey = getGuestThreadKey(message);
  if (!threadKey) return;

  const text = getMessageText(message);
  const trimmedText = text.trim();
  const primaryVoice = extractVoiceMetadata(message);
  const media = extractNonAlbumMedia(
    runtime.options,
    message,
    trimmedText,
    primaryVoice,
  );
  const mediaOptions = getExtractMediaOptions(runtime.options);
  if (
    !hasSupportedGuestContent(
      message,
      trimmedText,
      primaryVoice,
      media,
      mediaOptions,
    )
  ) {
    return;
  }

  const senderId = resolveVerifiedSenderUserId(message);
  const senderName = formatSenderName(message.from, message.sender_chat);
  const karmaGate = evaluateKarmaGate(runtime, {
    threadKey,
    senderId,
    senderName,
  });
  if (!karmaGate.allowed) return;

  const queryResultId = `g_${crypto.randomUUID().replaceAll("-", "")}`;
  let inlineMessageId: string;
  try {
    const sentGuest = await runtime.bot.api.answerGuestQuery(guestQueryId, {
      type: "article",
      id: queryResultId,
      title: "Thinking…",
      input_message_content: {
        message_text: "…",
      },
    });
    inlineMessageId = sentGuest.inline_message_id;
  } catch (error) {
    logErr(
      runtime.options.logger,
      "warn",
      "guest_answer_query_failed",
      "Failed to acknowledge guest query:",
      error,
      { threadKey },
    );
    return;
  }
  if (!inlineMessageId) {
    runtime.options.logger?.warn("guest_answer_query_missing_inline_id", {
      threadKey,
    });
    return;
  }

  const chatTitle = formatGuestChatTitle(message);
  const replyToMessageId = getValidReplyTarget(message)?.message_id;

  const run = runtime.trackTask(
    runtime.withThreadLock(threadKey, () =>
      runGuestTurn(runtime, {
        ctx,
        message,
        threadKey,
        inlineMessageId,
        senderId,
        senderName,
        chatTitle,
        text,
        trimmedText,
        primaryVoice,
        media,
        replyToMessageId,
        karmaTone: karmaGate.karmaTone,
      }),
    ),
  );

  if (runtime.shouldDetachUpdates()) {
    void run.catch((error) => {
      logErr(
        runtime.options.logger,
        "error",
        "guest_update_failed",
        `Failed to process guest update on thread ${threadKey}:`,
        error,
        { threadKey },
      );
    });
    return;
  }

  await run;
}

async function handleIncomingMessage(
  runtime: BotRuntime,
  ctx: Context & { message: Message },
  onOwnerPrivateAdmin?: () => Promise<void>,
): Promise<void> {
  const message = ctx.message;
  if (ctx.from?.id === ctx.me.id) return;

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
    await onOwnerPrivateAdmin?.();
    await ctx.reply("Manage Vesper Agent settings in the admin panel.", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "Open Admin Panel", web_app: { url: admin.webAppUrl } }],
        ],
      },
    });
    return;
  }

  if (
    !isGroupChat(message.chat.type) ||
    !isMessageChatIngestAllowed(runtime.options, message)
  ) {
    return;
  }

  const text = getMessageText(message);
  const trimmedText = text.trim();
  const triggerAliases =
    runtime.options.settingsStore?.get().triggerAliases ??
    DEFAULT_RUNTIME_SETTINGS.triggerAliases;
  const triggered = isBotTriggered(
    message,
    text,
    message.entities ?? message.caption_entities ?? [],
    ctx.me,
    triggerAliases,
  );
  if (
    message.sticker !== undefined &&
    !trimmedText &&
    message.forward_origin === undefined &&
    message.external_reply === undefined &&
    (!triggered || message.sticker.is_animated || message.sticker.is_video)
  ) {
    return;
  }

  const threadKey = getThreadKey(message);
  const senderName = formatSenderName(message.from, message.sender_chat);
  const chatTitle = getChatTitle(message.chat);
  const replyToMessageId = getValidReplyTarget(message)?.message_id;

  if (message.media_group_id !== undefined) {
    const media = extractMessageMedia(message, {
      ...getExtractMediaOptions(runtime.options),
      includeNonImagePlaceholder: true,
    });
    const groupKey = `${threadKey}:${message.media_group_id}`;
    if (runtime.mediaGroupBuffer.wasRecentlyFlushed(groupKey)) {
      return enqueueThreadItem(runtime, threadKey, {
        kind: "late_media_group",
        ctx,
        message,
        text,
        senderName,
        chatTitle,
        replyToMessageId,
        media,
      });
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
  const media = extractNonAlbumMedia(
    runtime.options,
    message,
    trimmedText,
    primaryVoice,
  );
  if (
    !trimmedText &&
    !primaryVoice &&
    extractVoiceMetadata(message.external_reply) === null &&
    media.attachments.length === 0 &&
    media.placeholders.length === 0 &&
    !(message.external_reply && getQuoteText(message.quote))
  ) {
    return;
  }

  return enqueueThreadItem(runtime, threadKey, {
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
}

function handleEditedMessage(
  runtime: BotRuntime,
  ctx: Context & { editedMessage: Message },
): Promise<void> | undefined {
  const message = ctx.editedMessage;
  if (
    !isGroupChat(message.chat.type) ||
    ctx.from?.id === ctx.me.id ||
    !isMessageChatIngestAllowed(runtime.options, message)
  ) {
    return;
  }

  const text = getMessageText(message);
  const trimmedText = text.trim();
  const primaryVoice = extractVoiceMetadata(message);
  const media = extractNonAlbumMedia(
    runtime.options,
    message,
    trimmedText,
    primaryVoice,
  );
  if (
    !trimmedText &&
    !primaryVoice &&
    media.attachments.length === 0 &&
    media.placeholders.length === 0
  ) {
    return;
  }

  return enqueueThreadItem(runtime, getThreadKey(message), {
    kind: "edit",
    ctx,
    message,
    text,
    senderName: formatSenderName(message.from, message.sender_chat),
    chatTitle: getChatTitle(message.chat),
    replyToMessageId: getValidReplyTarget(message)?.message_id,
    primaryVoice,
    media,
  });
}

function schedulePassiveImagePrefetch(
  runtime: BotRuntime,
  threadKey: string,
  attachments: readonly AppendChatAttachmentInput[],
): void {
  if (attachments.length === 0) return;
  const activeWindowMs =
    runtime.options.imagePrefetchActiveWindowMs ??
    DEFAULT_IMAGE_PREFETCH_ACTIVE_WINDOW_MS;
  const mediaSettings = getEffectiveMediaSettings(runtime.options);
  const maxImages =
    mediaSettings.maxImagesPerRequest ?? DEFAULT_MAX_IMAGES_PER_REQUEST;
  if (
    !Number.isFinite(activeWindowMs) ||
    activeWindowMs <= 0 ||
    !mediaSettings.imagesEnabled ||
    !Number.isFinite(maxImages) ||
    maxImages <= 0
  ) {
    return;
  }
  const lastAssistantAt = runtime.store.getLastAssistantTimestamp(threadKey);
  if (
    lastAssistantAt === null ||
    (runtime.options.imagePrefetchNowMs ?? Date.now)() - lastAssistantAt >
      activeWindowMs
  ) {
    return;
  }

  const limit = Math.floor(maxImages);
  const targets: AppendChatAttachmentInput[] = [];
  const seen = new Set<string>();
  for (
    let i = attachments.length - 1;
    i >= 0 && targets.length < limit;
    i -= 1
  ) {
    const a = attachments[i]!;
    if (!seen.has(a.fileUniqueId)) {
      seen.add(a.fileUniqueId);
      targets.push(a);
    }
  }

  for (const a of targets.toReversed()) {
    void runtime.trackTask(
      runtime.imagePrefetchSemaphore
        .run(async () => {
          await runtime.downloader({
            fileId: a.fileId,
            fileUniqueId: a.fileUniqueId,
            fileSize: a.fileSize,
          });
        })
        .catch((error) => {
          runtime.options.logger?.debug("image_prefetch_failed", {
            threadKey,
            fileUniqueId: a.fileUniqueId,
            ...serializeError(error),
          });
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
  const bot = new Bot(token, {
    ...config,
    client: { fetch, ...config?.client },
  });
  const { trackTask, hasActiveTasks, drainActiveTasks } = createTaskTracker();
  const withThreadLock = options.withThreadLock ?? createThreadLockRunner();
  let pollingActive = false;
  const shouldDetachUpdates = (): boolean =>
    pollingActive || options.detachUpdates === true;
  const liveOrOption = <K extends keyof RuntimeSettings, T>(
    key: K,
    fallback: T,
  ): (() => RuntimeSettings[K]) | T =>
    options.settingsStore ? () => options.settingsStore!.get()[key] : fallback;

  const baseDownloadOpts = {
    botApi: bot.api,
    token,
    apiRoot: config?.client?.apiRoot,
  };
  const downloader =
    options.downloadImage ??
    createTelegramImageDownloader({
      ...baseDownloadOpts,
      maxImageBytes: liveOrOption("maxImageBytes", options.maxImageBytes),
      maxTotalImageBytesPerRequest: liveOrOption(
        "maxTotalImageBytesPerRequest",
        options.maxTotalImageBytesPerRequest,
      ),
      maxImagesPerRequest: liveOrOption(
        "maxImagesPerRequest",
        options.maxImagesPerRequest,
      ),
    });
  const audioDownloader =
    options.downloadAudio ??
    createTelegramAudioDownloader({
      ...baseDownloadOpts,
      maxAudioBytes: options.maxAudioBytes,
    });
  const backgroundCompaction = new BackgroundCompactionCoordinator({
    store,
    summarizer: agent,
    trackTask,
    onError: (threadKey, error) =>
      logErr(
        options.logger,
        "warn",
        "background_compaction_failed",
        "Failed to compact thread context in background:",
        error,
        { threadKey },
      ),
  });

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
        const deferredForEagerVoice = schedulePassiveEagerVoiceTranscription(
          runtime,
          threadKey,
          item,
          result.insertedSeqs,
        );
        if (!deferredForEagerVoice) {
          scheduleProactiveEvaluation(
            runtime,
            threadKey,
            item,
            result.insertedSeqs,
          );
        }
        schedulePassiveImagePrefetch(
          runtime,
          threadKey,
          result.insertedAttachments ?? [],
        );
      }
    },
    onTurn: (threadKey, initialBatch, handle) => {
      runtime.pendingProactiveEvaluations.delete(threadKey);
      const activeAbort = runtime.activeProactiveAborts.get(threadKey);
      if (activeAbort) {
        activeAbort.abort();
        runtime.activeProactiveAborts.delete(threadKey);
      }
      return runThreadTurn(runtime, threadKey, initialBatch, handle);
    },
    onDetachedError: (threadKey, error) =>
      logErr(
        options.logger,
        "error",
        "thread_update_failed",
        `Failed to process update on thread ${threadKey}:`,
        error,
        { threadKey },
      ),
  });

  const mediaGroupBuffer = new MediaGroupBuffer<BufferedMediaGroupItem>({
    debounceMs: liveOrOption(
      "mediaGroupDebounceMs",
      options.mediaGroupDebounceMs,
    ),
    maxWaitMs: liveOrOption("mediaGroupMaxWaitMs", options.mediaGroupMaxWaitMs),
    onError: (key, error) =>
      logErr(
        options.logger,
        "error",
        "media_group_failed",
        `Failed to process media group ${key}:`,
        error,
        { mediaGroupKey: key },
      ),
    onFlush: async (_key, items) => {
      if (items[0]) {
        await threadCoordinator.enqueue(items[0].threadKey, {
          kind: "media_group",
          items,
        });
      }
    },
  });

  const runtime: BotRuntime = {
    bot,
    agent,
    store,
    downloader,
    audioDownloader,
    audioTranscriber: options.audioTranscriber,
    audioSemaphore: createSemaphore(DEFAULT_AUDIO_DOWNLOAD_CONCURRENCY),
    inFlightVoiceTranscriptions: new Map(),
    activePromptSnapshotMaxSeq: new Map(),
    backgroundVoiceAbort: new AbortController(),
    voiceTranscriptCache:
      options.voiceTranscriptCache ?? new VoiceTranscriptLruCache(),
    imagePrefixCache: options.imagePrefixCache ?? new ImagePromptPrefixCache(),
    imagePrefetchSemaphore: createSemaphore(DEFAULT_IMAGE_PREFETCH_CONCURRENCY),
    isStandardTelegramApi: isStandardTelegramApiRoot(config?.client?.apiRoot),
    botToken: token,
    options,
    withThreadLock,
    trackTask,
    backgroundCompaction,
    mediaGroupBuffer,
    proactiveWindowBuffer: new ProactiveWindowBuffer(),
    inFlightProactiveEvaluations: 0,
    inFlightProactiveThreads: new Set(),
    pendingProactiveEvaluations: new Map(),
    activeProactiveAborts: new Map(),
    lastProactiveReactAt: new Map(),
    lastProactiveReplyAt: new Map(),
    proactiveReplyDebounceMs: Math.max(
      0,
      Math.trunc(
        options.proactiveReplyDebounceMs ?? DEFAULT_PROACTIVE_REPLY_DEBOUNCE_MS,
      ),
    ),
    maxConcurrentProactiveEvals: Math.max(
      1,
      Math.trunc(
        options.maxConcurrentProactiveEvals ??
          DEFAULT_MAX_CONCURRENT_PROACTIVE_EVALS,
      ),
    ),
    stopping: false,
    threadCoordinator,
    shouldDetachUpdates,
  };

  let ownerMenuConfigured = false;
  const ensureOwnerMenuOnce = options.admin
    ? async (): Promise<void> => {
        if (!ownerMenuConfigured && options.admin) {
          ownerMenuConfigured = await ensureOwnerAdminMenu(bot, options.admin);
        }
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
      "message:video_note",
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
  bot.on("guest_message", (ctx) => handleGuestMessage(runtime, ctx));
  bot.catch((error) => {
    logWithFallback(
      options.logger,
      "error",
      "unhandled_bot_error",
      serializeError(error.error),
      "Unhandled bot error:",
      error.error,
    );
  });

  const drainPendingWork = async (): Promise<void> => {
    while (true) {
      await mediaGroupBuffer.flushAll();
      await threadCoordinator.drain();
      if (!hasActiveTasks() && !threadCoordinator.hasPendingWork()) break;
      await drainActiveTasks();
    }
  };

  const originalStart = bot.start.bind(bot);
  bot.start = async (startOptions) => {
    if (pollingActive) return originalStart(startOptions);
    runtime.stopping = false;
    if (runtime.backgroundVoiceAbort.signal.aborted) {
      runtime.backgroundVoiceAbort = new AbortController();
    }
    pollingActive = true;
    try {
      await originalStart(startOptions);
    } finally {
      pollingActive = false;
    }
  };

  const cancelProactiveWork = (): void => {
    runtime.pendingProactiveEvaluations.clear();
    for (const controller of runtime.activeProactiveAborts.values()) {
      controller.abort();
    }
    runtime.activeProactiveAborts.clear();
  };

  const cancelBackgroundVoiceWork = (): void => {
    runtime.backgroundVoiceAbort.abort();
  };

  const originalStop = bot.stop.bind(bot);
  let stopLock: Promise<void> = Promise.resolve();
  bot.stop = (): Promise<void> => {
    const run = stopLock
      .catch(() => {})
      .then(async () => {
        const wasPolling = pollingActive;
        if (wasPolling) {
          runtime.stopping = true;
          cancelProactiveWork();
        }
        cancelBackgroundVoiceWork();
        try {
          await originalStop();
        } finally {
          if (wasPolling) {
            cancelProactiveWork();
          }
          cancelBackgroundVoiceWork();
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
