import { Bot, type BotConfig, type Context } from "grammy";
import type { BotFullInfo, Message, MessageEntity } from "grammy/types";
import type { Agent } from "./agent.ts";
import { compactThreadIfNeeded } from "./compaction.ts";
import { type ChatThreadStore, getThreadKey } from "./thread-store.ts";

interface BotIdentity {
  id: number;
  username?: string | undefined;
}

export const EMPTY_RESPONSE_MESSAGE =
  "I couldn't generate a response. Please try again.";
export const ERROR_MESSAGE =
  "Something went wrong while generating a response. Please try again.";

const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;

function isGroupChat(chatType: string): boolean {
  return chatType === "group" || chatType === "supergroup";
}

function splitMessage(text: string): string[] {
  if (text.length <= MAX_TELEGRAM_MESSAGE_LENGTH) {
    return [text];
  }

  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += MAX_TELEGRAM_MESSAGE_LENGTH) {
    chunks.push(text.slice(i, i + MAX_TELEGRAM_MESSAGE_LENGTH));
  }
  return chunks;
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

function formatIncomingContent(
  message: Message,
  text: string,
  senderName: string,
  botInfo: BotIdentity,
): string {
  const replyTo = message.reply_to_message;
  if (replyTo && replyTo.forum_topic_created === undefined) {
    const replyTargetName =
      replyTo.from?.id === botInfo.id
        ? botInfo.username
          ? `@${botInfo.username}`
          : "you"
        : formatSenderName(replyTo.from, replyTo.sender_chat);
    return `${senderName} (reply to ${replyTargetName}): ${text}`;
  }

  return `${senderName}: ${text}`;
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

  const replyTo = message.reply_to_message;
  return (
    replyTo !== undefined &&
    replyTo.from?.id === botInfo.id &&
    replyTo.forum_topic_created === undefined
  );
}

function createThreadLockRunner(): (
  threadKey: string,
  fn: () => Promise<void>,
) => Promise<void> {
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

export function createBot(
  token: string,
  agent: Agent,
  store: ChatThreadStore,
  config?: BotConfig<Context>,
): Bot {
  const bot = config ? new Bot(token, config) : new Bot(token);
  const withThreadLock = createThreadLockRunner();

  bot.on(["message:text", "message:caption"], async (ctx) => {
    const message = ctx.message;
    if (!isGroupChat(message.chat.type)) {
      return;
    }
    if (ctx.from?.id === ctx.me.id) {
      return;
    }

    const text = message.text ?? message.caption ?? "";
    if (!text.trim()) {
      return;
    }

    const entities = message.entities ?? message.caption_entities ?? [];
    const threadKey = getThreadKey(message);
    const senderName = formatSenderName(message.from, message.sender_chat);
    const content = formatIncomingContent(message, text, senderName, ctx.me);
    const replyToMessageId =
      message.reply_to_message &&
      message.reply_to_message.forum_topic_created === undefined
        ? message.reply_to_message.message_id
        : undefined;
    const triggered = isBotTriggered(message, text, entities, ctx.me);

    await withThreadLock(threadKey, async () => {
      const { inserted } = store.appendEvent({
        threadKey,
        kind: "message",
        role: "user",
        content,
        telegramMessageId: message.message_id,
        replyToMessageId,
        senderId: message.from?.id,
        senderName,
        createdAt: message.date * 1000,
      });

      if (!inserted || !triggered) {
        return;
      }

      try {
        await ctx.replyWithChatAction("typing");
      } catch (error) {
        console.warn("Failed to send typing chat action:", error);
      }

      try {
        await compactThreadIfNeeded(store, agent, threadKey);
      } catch (error) {
        console.warn("Failed to compact thread context:", error);
      }

      const snapshot = store.getPromptSnapshot(threadKey);
      const replyOptions = {
        reply_parameters: {
          message_id: message.message_id,
          allow_sending_without_reply: true,
        },
      };

      let answer: string;
      try {
        answer = await agent.reply({
          sessionId: `tg:${threadKey}`,
          cacheKey: `tg:${threadKey}:e${snapshot.epoch}`,
          messages: snapshot.messages,
          botUsername: ctx.me.username,
        });
      } catch (error) {
        console.error("Failed to generate agent response:", error);
        await ctx.reply(ERROR_MESSAGE, replyOptions);
        return;
      }

      if (!answer) {
        await ctx.reply(EMPTY_RESPONSE_MESSAGE, replyOptions);
        return;
      }

      const chunks = splitMessage(answer);
      let firstSentMessage: Message.TextMessage | undefined;
      for (const [index, chunk] of chunks.entries()) {
        const sent =
          index === 0
            ? await ctx.reply(chunk, replyOptions)
            : await ctx.reply(chunk);
        if (index === 0) {
          firstSentMessage = sent;
        }
      }

      store.appendEvent({
        threadKey,
        kind: "assistant",
        role: "assistant",
        content: answer,
        telegramMessageId:
          typeof firstSentMessage?.message_id === "number"
            ? firstSentMessage.message_id
            : undefined,
        replyToMessageId: message.message_id,
      });
    });
  });

  bot.on(["edited_message:text", "edited_message:caption"], async (ctx) => {
    const message = ctx.editedMessage;
    if (!isGroupChat(message.chat.type)) {
      return;
    }
    if (ctx.from?.id === ctx.me.id) {
      return;
    }

    const text = message.text ?? message.caption ?? "";
    if (!text.trim()) {
      return;
    }

    const threadKey = getThreadKey(message);
    const senderName = formatSenderName(message.from, message.sender_chat);
    const replyToMessageId =
      message.reply_to_message &&
      message.reply_to_message.forum_topic_created === undefined
        ? message.reply_to_message.message_id
        : undefined;

    await withThreadLock(threadKey, async () => {
      store.appendEvent({
        threadKey,
        kind: "edit",
        role: "user",
        content: `${senderName} (edited): ${text}`,
        telegramMessageId: message.message_id,
        replyToMessageId,
        senderId: message.from?.id,
        senderName,
        createdAt: (message.edit_date ?? message.date) * 1000,
      });
    });
  });

  bot.catch((error) => {
    console.error("Unhandled bot error:", error.error);
  });

  return bot;
}
