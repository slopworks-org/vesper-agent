import { Bot, type BotConfig, type Context, GrammyError } from "grammy";
import type { BotFullInfo, Message, MessageEntity } from "grammy/types";
import {
  isChatAllowed,
  isReplyAllowed,
  resolveVerifiedSenderUserId,
} from "./access-control.ts";
import type {
  RuntimeSettings,
  RuntimeSettingsStore,
} from "./admin/settings-store.ts";
import type { Agent, AgentImageDetail, AgentMessage } from "./agent.ts";
import { compactThreadIfNeeded } from "./compaction.ts";
import type { KarmaEvaluator } from "./karma-evaluator.ts";
import {
  DEFAULT_KARMA_POLICY,
  type KarmaPolicy,
  type KarmaStore,
} from "./karma-store.ts";
import { type Logger, serializeError } from "./log.ts";
import { MediaGroupBuffer } from "./media-group-buffer.ts";
import type { StoredReminder } from "./reminder-store.ts";
import {
  createTelegramImageDownloader,
  type ExtractedImageAttachment,
  type ExtractedMediaResult,
  extractMessageMedia,
  extractReferencedImage,
  type ImageDownloader,
  resolvePromptMessagesForAgent,
} from "./telegram-media.ts";
import {
  extractRichMessageText,
  prepareRichMessageChunks,
  splitPlainTextMessage,
} from "./telegram-rich-message.ts";
import {
  type ChatThreadStore,
  getThreadKey,
  parseThreadKey,
} from "./thread-store.ts";
import type { ToolExecutionContext } from "./tools/registry.ts";
import { startTypingIndicator } from "./typing-indicator.ts";

interface BotIdentity {
  id: number;
  username?: string | undefined;
}

export type ThreadLockRunner = (
  threadKey: string,
  fn: () => Promise<void>,
) => Promise<void>;

export interface BotAdminOptions {
  ownerId: number;
  webAppUrl: string;
}

export interface CreateBotOptions {
  mediaGroupDebounceMs?: number | undefined;
  mediaGroupMaxWaitMs?: number | undefined;
  typingRefreshIntervalMs?: number | undefined;
  downloadImage?: ImageDownloader | undefined;
  maxImageBytes?: number | undefined;
  maxImagesPerRequest?: number | undefined;
  maxTotalImageBytesPerRequest?: number | undefined;
  settingsStore?: RuntimeSettingsStore | undefined;
  ownerId?: number | undefined;
  admin?: BotAdminOptions | undefined;
  withThreadLock?: ThreadLockRunner | undefined;
  logger?: Logger | undefined;
  karmaStore?: KarmaStore | undefined;
  karmaEvaluator?: KarmaEvaluator | undefined;
  karmaNowMs?: (() => number) | undefined;
}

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
    runtime.options.logger?.info("karma_reply_suppressed", {
      threadKey: params.threadKey,
      userId: params.senderId,
      reason: decision.reason,
      score: decision.state.score,
    });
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

  const suffix = karmaTone.shouldWarnOnce
    ? KARMA_WARN_ONCE_SUFFIX
    : KARMA_COOL_TONE_SUFFIX;

  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex === -1) {
    return messages;
  }

  const target = messages[lastUserIndex]!;
  const updated: AgentMessage =
    typeof target.content === "string"
      ? { ...target, content: `${target.content}${suffix}` }
      : {
          ...target,
          content: [...target.content, { type: "text", text: suffix }],
        };

  const copy = [...messages];
  copy[lastUserIndex] = updated;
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

interface BotRuntime {
  agent: Agent;
  store: ChatThreadStore;
  downloader: ImageDownloader;
  options: CreateBotOptions;
  withThreadLock: ThreadLockRunner;
  trackTask: (promise: Promise<void>) => Promise<void>;
  mediaGroupBuffer: MediaGroupBuffer<BufferedMediaGroupItem>;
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
  const chatTitle = senderChat?.title?.trim();
  if (chatTitle) {
    return chatTitle;
  }

  const chatUsername = senderChat?.username?.trim();
  if (chatUsername) {
    return `@${chatUsername}`;
  }

  const fullName = [from?.first_name, from?.last_name]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");
  if (fullName) {
    return fullName;
  }

  const username = from?.username?.trim();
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

function formatReplyExcerpt(
  message: Message,
  replyTo: NonNullable<Message["reply_to_message"]>,
): string {
  const rawSource =
    (!message.external_reply ? message.quote?.text?.trim() : undefined) ||
    getMessageText(replyTo);
  const normalized = rawSource.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  const codePoints = Array.from(normalized);
  const bounded =
    codePoints.length <= MAX_REPLY_EXCERPT_CHARS
      ? normalized
      : `${codePoints
          .slice(0, MAX_REPLY_EXCERPT_CHARS - 1)
          .join("")
          .trimEnd()}…`;
  return bounded.replaceAll('"', '\\"');
}

function formatIncomingContent(
  message: Message,
  text: string,
  senderName: string,
  botInfo: BotIdentity,
): string {
  const replyTo = getValidReplyTarget(message);
  if (replyTo) {
    const replyTargetName =
      replyTo.from?.id === botInfo.id
        ? botInfo.username
          ? `@${botInfo.username}`
          : "you"
        : formatSenderName(replyTo.from, replyTo.sender_chat);
    const excerpt = formatReplyExcerpt(message, replyTo);
    const replyLabel = excerpt
      ? `${replyTargetName}: "${excerpt}"`
      : replyTargetName;
    return `${senderName} (reply to ${replyLabel}): ${text}`;
  }

  return `${senderName}: ${text}`;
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
        cues.push(
          attachment.fileName
            ? `[${prefix}${counter}: ${attachment.fileName}]`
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
  quoteText?: string,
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
      case "document":
        cues.push(
          attachment.fileName
            ? `[${prefix} image: ${attachment.fileName}]`
            : `[${prefix} image]`,
        );
        break;
      case "document_thumbnail":
        cues.push(
          attachment.fileName
            ? `[${prefix} image: ${attachment.fileName} (preview)]`
            : `[${prefix} image (preview)]`,
        );
        break;
    }
  }

  if (media.attachments.length === 0) {
    cues.push(...media.placeholders);
  }

  const trimmedQuote = quoteText?.trim();
  if (trimmedQuote) {
    cues.push(`(quote: "${trimmedQuote}")`);
  }

  return { cues, attachments: media.attachments };
}

function isBotTriggered(
  message: Message,
  text: string,
  entities: readonly MessageEntity[],
  botInfo: BotIdentity,
): boolean {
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
  const trimmedCreator = reminder.createdByName?.trim();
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
    "store" | "options" | "withThreadLock" | "trackTask"
  >,
  api: Bot["api"],
  reminder: StoredReminder,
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

      runtime.store.appendEvent({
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
    }),
  );
}

async function generateAndSendReply(
  runtime: Pick<BotRuntime, "agent" | "store" | "downloader" | "options">,
  params: {
    ctx: Context;
    threadKey: string;
    replyTargetMessageId: number;
    senderId?: number | undefined;
    senderName?: string | undefined;
    pinnedTelegramMessageId?: number | undefined;
    deferredReply?: PendingDeferredReply | undefined;
    karmaTone?: KarmaToneGuidance | undefined;
  },
): Promise<void> {
  const {
    ctx,
    threadKey,
    replyTargetMessageId,
    senderId,
    senderName,
    pinnedTelegramMessageId,
    deferredReply,
    karmaTone,
  } = params;

  const replyOptions = {
    reply_parameters: {
      message_id: replyTargetMessageId,
      allow_sending_without_reply: true,
    },
  };

  type ChatActionAbortSignal = Parameters<Context["replyWithChatAction"]>[2];

  let answer: string | undefined;
  let replyFailed = false;
  const typing = await startTypingIndicator({
    intervalMs: runtime.options.typingRefreshIntervalMs,
    sendTyping: async (signal) => {
      await ctx.replyWithChatAction(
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

  try {
    try {
      await compactThreadIfNeeded(runtime.store, runtime.agent, threadKey);
    } catch (error) {
      if (runtime.options.logger) {
        runtime.options.logger.warn("compaction_failed", {
          threadKey,
          ...serializeError(error),
        });
      } else {
        console.warn("Failed to compact thread context:", error);
      }
    }

    // Re-attach the replied-to image if compaction evicted the referenced event from the active window.
    if (
      deferredReply &&
      !runtime.store.hasActiveEventWithAttachments(
        threadKey,
        deferredReply.replyToMessageId,
      )
    ) {
      runtime.store.attachToEvent(
        deferredReply.eventSeq,
        deferredReply.attachments,
      );
    }

    const mediaSettings = getEffectiveMediaSettings(runtime.options);
    const snapshot = runtime.store.getPromptSnapshot(threadKey);
    const resolvedMessages = await resolvePromptMessagesForAgent(
      snapshot.messages,
      {
        downloader: runtime.downloader,
        pinnedTelegramMessageId,
        maxImagesPerRequest: mediaSettings.maxImagesPerRequest,
        maxTotalImageBytesPerRequest:
          mediaSettings.maxTotalImageBytesPerRequest,
        imagesEnabled: mediaSettings.imagesEnabled,
        imageDetail: mediaSettings.imageDetail,
      },
    );
    const messages = applyKarmaToneGuidance(resolvedMessages, karmaTone);
    const { chatId, topicId } = parseThreadKey(threadKey);
    const ownerId = runtime.options.ownerId ?? runtime.options.admin?.ownerId;
    const toolContext: ToolExecutionContext = {
      threadKey,
      chatId,
      topicId,
      messageId: replyTargetMessageId,
      ...(senderId !== undefined ? { senderId } : {}),
      ...(senderName !== undefined ? { senderName } : {}),
      isOwner:
        ownerId !== undefined && senderId !== undefined && senderId === ownerId,
    };

    try {
      answer = await runtime.agent.reply({
        sessionId: `tg:${threadKey}`,
        cacheKey: `tg:${threadKey}:e${snapshot.epoch}`,
        messages,
        botUsername: ctx.me.username,
        toolContext,
      });
    } catch (error) {
      replyFailed = true;
      if (runtime.options.logger) {
        runtime.options.logger.error("agent_reply_failed", {
          threadKey,
          ...serializeError(error),
        });
      } else {
        console.error("Failed to generate agent response:", error);
      }
    }
  } finally {
    typing.stop();
  }

  if (replyFailed) {
    await ctx.reply(ERROR_MESSAGE, replyOptions);
    return;
  }

  if (!answer) {
    await ctx.reply(EMPTY_RESPONSE_MESSAGE, replyOptions);
    return;
  }

  const richChunks = prepareRichMessageChunks(answer);
  let firstSentMessage:
    Message.RichMessageMessage | Message.TextMessage | undefined;

  if (richChunks.length === 0) {
    const plainChunks = splitPlainTextMessage(answer);
    if (plainChunks.length === 0) {
      await ctx.reply(EMPTY_RESPONSE_MESSAGE, replyOptions);
      return;
    }
    firstSentMessage = await sendPlainTextChunks(
      ctx,
      plainChunks,
      replyOptions,
      firstSentMessage,
    );
  } else {
    for (const [index, chunk] of richChunks.entries()) {
      try {
        const sent = await ctx.replyWithRichMessage(
          { markdown: chunk },
          firstSentMessage === undefined ? replyOptions : undefined,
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
        firstSentMessage = await sendPlainTextChunks(
          ctx,
          fallbackChunks.length > 0
            ? fallbackChunks
            : splitPlainTextMessage(answer),
          replyOptions,
          firstSentMessage,
        );
      }
    }
  }

  runtime.store.appendEvent({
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

  if (
    runtime.options.karmaStore &&
    karmaTone &&
    firstSentMessage !== undefined
  ) {
    runtime.options.karmaStore.markReplySent(
      karmaTone.senderId,
      toKarmaPolicy(runtime.options.settingsStore?.get()),
      {
        warned: karmaTone.shouldWarnOnce,
        inCooldown: karmaTone.inCooldown,
        senderName: karmaTone.senderName,
      },
      runtime.options.karmaNowMs?.(),
    );
  }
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
            deferredReply = {
              replyToMessageId,
              attachments: refMedia.attachments,
            };
          }
        } else {
          seenRefKeys?.add(refKey);
          const formatted = formatReferencedMediaCues("replied", refMedia);
          cues.push(...formatted.cues);
          attachments.push(...formatted.attachments);
        }
      }
    }
  }

  if (message.external_reply) {
    const extKey = `external:${message.external_reply.message_id ?? "none"}`;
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
          message.quote?.text,
        );
        cues.push(...formatted.cues);
        attachments.push(...formatted.attachments);
      }
    }
  }

  return { cues, attachments, deferredReply };
}

async function flushMediaGroup(
  runtime: BotRuntime,
  items: BufferedMediaGroupItem[],
): Promise<void> {
  const first = items[0];
  if (!first) {
    return;
  }

  const threadKey = first.threadKey;
  await runtime.trackTask(
    runtime.withThreadLock(threadKey, async () => {
      const allowedItems = items.filter((item) =>
        isChatIngestAllowed(runtime.options, item.message),
      );
      if (allowedItems.length === 0) {
        return;
      }

      const total = allowedItems.length;
      const repliesEnabled = areRepliesEnabled(runtime.options);
      const triggeringItem = repliesEnabled
        ? allowedItems.find(
            (item) =>
              item.triggered &&
              isMessageReplyAllowed(runtime.options, item.message),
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
        triggeringItem !== undefined && karmaGate.allowed;
      const seenRefKeys = new Set<string>();
      const insertedSeqs = new Set<number>();
      let triggerTarget:
        | {
            item: BufferedMediaGroupItem;
            eventSeq: number;
            deferredReply?: DeferredReplyAttachment | undefined;
          }
        | undefined;

      const mediaSettings = getEffectiveMediaSettings(runtime.options);
      for (const [index, item] of allowedItems.entries()) {
        const mediaCues = formatMediaCues(item.media, {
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
          item.message,
          item.replyToMessageId,
          seenRefKeys,
        );
        const body = composeMessageBody([...mediaCues, ...ref.cues], item.text);
        const content = formatIncomingContent(
          item.message,
          body,
          item.senderName,
          item.ctx.me,
        );

        const { inserted, seq } = runtime.store.appendEvent({
          threadKey,
          kind: "message",
          role: "user",
          content,
          telegramMessageId: item.message.message_id,
          replyToMessageId: item.replyToMessageId,
          senderId: resolveVerifiedSenderUserId(item.message),
          senderName: item.senderName,
          chatTitle: getChatTitle(item.message.chat),
          createdAt: item.message.date * 1000,
          isTrigger: albumTriggersReply,
          triggerGroup: albumTriggersReply
            ? item.message.media_group_id
            : undefined,
          attachments: [...item.media.attachments, ...ref.attachments],
        });

        if (inserted && seq !== null) {
          insertedSeqs.add(seq);
          if (
            albumTriggersReply &&
            item.triggered &&
            isMessageReplyAllowed(runtime.options, item.message) &&
            triggerTarget === undefined
          ) {
            triggerTarget = {
              item,
              eventSeq: seq,
              deferredReply: ref.deferredReply,
            };
          }
        }
      }

      if (!triggerTarget || !repliesEnabled) {
        return;
      }

      scheduleKarmaEvaluation(runtime, {
        threadKey,
        senderId: resolveVerifiedSenderUserId(triggerTarget.item.message),
        senderName: triggerTarget.item.senderName,
        botUsername: triggerTarget.item.ctx.me.username,
        triggerMessage: allowedItems
          .map((item) => item.text.trim())
          .filter(Boolean)
          .join("\n"),
        excludedSeqs: insertedSeqs,
      });

      await generateAndSendReply(runtime, {
        ctx: triggerTarget.item.ctx,
        threadKey,
        replyTargetMessageId: triggerTarget.item.message.message_id,
        senderId: resolveVerifiedSenderUserId(triggerTarget.item.message),
        senderName: triggerTarget.item.senderName,
        pinnedTelegramMessageId: triggerTarget.item.replyToMessageId,
        deferredReply: triggerTarget.deferredReply
          ? {
              eventSeq: triggerTarget.eventSeq,
              ...triggerTarget.deferredReply,
            }
          : undefined,
        karmaTone: karmaGate.karmaTone,
      });
    }),
  );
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

  if (message.sticker !== undefined && !trimmedText) {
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
      await runtime.trackTask(
        runtime.withThreadLock(threadKey, async () => {
          if (!isChatIngestAllowed(runtime.options, message)) {
            return;
          }
          const body = composeMessageBody(formatMediaCues(media), text);
          if (!body.trim() && media.attachments.length === 0) {
            return;
          }
          const content = formatIncomingContent(
            message,
            body,
            senderName,
            ctx.me,
          );
          runtime.store.appendEvent({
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
            attachments: media.attachments,
          });
        }),
      );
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

  const media = extractMessageMedia(message, {
    maxImageBytes: mediaSettings.maxImageBytes,
    maxPhotoDimension: mediaSettings.maxPhotoDimension,
    includeNonImagePlaceholder: Boolean(trimmedText),
  });

  if (
    !trimmedText &&
    media.attachments.length === 0 &&
    media.placeholders.length === 0
  ) {
    return;
  }

  await runtime.trackTask(
    runtime.withThreadLock(threadKey, async () => {
      if (!isChatIngestAllowed(runtime.options, message)) {
        return;
      }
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
      const content = formatIncomingContent(message, body, senderName, ctx.me);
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
      const willReply = wouldReply && karmaGate.allowed;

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
        isTrigger: willReply,
        attachments: [...media.attachments, ...ref.attachments],
      });

      if (!inserted || seq === null || !willReply) {
        return;
      }

      scheduleKarmaEvaluation(runtime, {
        threadKey,
        senderId,
        senderName,
        botUsername: ctx.me.username,
        triggerMessage: trimmedText,
        excludedSeqs: new Set([seq]),
      });

      await generateAndSendReply(runtime, {
        ctx,
        threadKey,
        replyTargetMessageId: message.message_id,
        senderId,
        senderName,
        pinnedTelegramMessageId: replyToMessageId,
        deferredReply: ref.deferredReply
          ? { eventSeq: seq, ...ref.deferredReply }
          : undefined,
        karmaTone: karmaGate.karmaTone,
      });
    }),
  );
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
  const media = extractMessageMedia(message, {
    maxImageBytes: mediaSettings.maxImageBytes,
    maxPhotoDimension: mediaSettings.maxPhotoDimension,
    includeNonImagePlaceholder: Boolean(trimmedText),
  });

  if (
    !trimmedText &&
    media.attachments.length === 0 &&
    media.placeholders.length === 0
  ) {
    return;
  }

  const threadKey = getThreadKey(message);
  const senderName = formatSenderName(message.from, message.sender_chat);
  const chatTitle = getChatTitle(message.chat);
  const replyToMessageId = getValidReplyTarget(message)?.message_id;
  const body = composeMessageBody(formatMediaCues(media), text);

  await runtime.trackTask(
    runtime.withThreadLock(threadKey, async () => {
      if (!isChatIngestAllowed(runtime.options, message)) {
        return;
      }
      runtime.store.appendEvent({
        threadKey,
        kind: "edit",
        role: "user",
        content: `${senderName} (edited): ${body}`,
        telegramMessageId: message.message_id,
        replyToMessageId,
        senderId: resolveVerifiedSenderUserId(message),
        senderName,
        chatTitle,
        createdAt: (message.edit_date ?? message.date) * 1000,
        attachments: media.attachments,
      });
    }),
  );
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
  const downloader =
    options.downloadImage ??
    createTelegramImageDownloader({
      botApi: bot.api,
      token,
      apiRoot: config?.client?.apiRoot,
      maxImageBytes: options.settingsStore
        ? () => options.settingsStore!.get().maxImageBytes
        : options.maxImageBytes,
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
      await flushMediaGroup(runtime, items);
    },
  });

  const runtime: BotRuntime = {
    agent,
    store,
    downloader,
    options,
    withThreadLock: options.withThreadLock ?? createThreadLockRunner(),
    trackTask,
    mediaGroupBuffer,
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
      if (!hasActiveTasks()) {
        break;
      }
      await drainActiveTasks();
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
    deliverReminderToThread(runtime, bot.api, reminder);

  return vesperBot;
}
