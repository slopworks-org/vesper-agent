import {
  MemoryStorage,
  type Message,
  MtPeerNotFoundError,
  TelegramClient,
  type UserTypingUpdate,
} from "@mtcute/bun";
import type { Bot } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { createAgent } from "../src/agent.ts";
import { createBot } from "../src/bot.ts";
import { ChatThreadStore } from "../src/thread-store.ts";
import type { E2eConfig } from "./env.ts";

interface ObservedEntity {
  kind: string;
  offset: number;
  length: number;
}

interface ObservedMessage {
  id: number;
  text: string;
  entities: ObservedEntity[];
  edited: boolean;
}

export interface BotReplyResult {
  messages: ObservedMessage[];
  sawTyping: boolean;
  elapsedMs: number;
}

export interface SendAndWaitOptions {
  chatId?: number | undefined;
  replyToMessageId?: number | undefined;
  timeoutMs?: number | undefined;
  expectedCount?: number | undefined;
  settleMs?: number | undefined;
}

export interface SendPassiveOptions {
  chatId?: number | undefined;
  replyToMessageId?: number | undefined;
}

export interface ExpectNoReplyOptions {
  chatId?: number | undefined;
  replyToMessageId?: number | undefined;
  waitMs?: number | undefined;
}

export interface RunningLocalBot {
  bot: Bot;
  botInfo: BotFullInfo;
  username: string;
  stop(): Promise<void>;
}

export async function startLocalBot(
  config: Pick<
    E2eConfig,
    "telegramBotToken" | "openRouterApiKey" | "openRouterModel"
  >,
): Promise<RunningLocalBot> {
  const agent = createAgent({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
  });
  const store = new ChatThreadStore(":memory:");
  const bot = createBot(config.telegramBotToken, agent, store);

  let settled = false;
  let resolveStart!: (botInfo: BotFullInfo) => void;
  let rejectStart!: (error: unknown) => void;
  const startedPromise = new Promise<BotFullInfo>((resolve, reject) => {
    resolveStart = resolve;
    rejectStart = reject;
  });

  const runPromise = bot
    .start({
      drop_pending_updates: true,
      onStart: (botInfo) => {
        settled = true;
        resolveStart(botInfo);
      },
    })
    .catch((error: unknown) => {
      if (!settled) {
        settled = true;
        rejectStart(error);
      } else {
        throw error;
      }
    });

  let botInfo: BotFullInfo;
  try {
    botInfo = await startedPromise;
  } catch (error) {
    store.close();
    throw error;
  }

  if (!botInfo.username) {
    await bot.stop();
    store.close();
    throw new Error("Bot does not have a username.");
  }

  return {
    bot,
    botInfo,
    username: botInfo.username,
    async stop() {
      try {
        await bot.stop();
        await runPromise;
      } finally {
        store.close();
      }
    },
  };
}

function toObservedMessage(msg: Message, edited: boolean): ObservedMessage {
  return {
    id: msg.id,
    text: msg.text,
    entities: msg.entities.map((entity) => ({
      kind: entity.kind,
      offset: entity.offset,
      length: entity.length,
    })),
    edited,
  };
}

export class TelegramTestDriver {
  private readonly tg: TelegramClient;
  private botPeerId: number | null = null;
  private botUsername: string | null = null;
  private readonly session: string;
  private readonly resolvedChatIds = new Set<number>();

  constructor(
    config: Pick<
      E2eConfig,
      "telegramTestApiId" | "telegramTestApiHash" | "telegramTestSession"
    >,
  ) {
    this.tg = new TelegramClient({
      apiId: config.telegramTestApiId,
      apiHash: config.telegramTestApiHash,
      storage: new MemoryStorage(),
      logLevel: Bun.env.E2E_DEBUG === "1" ? 3 : 0,
    });
    this.session = config.telegramTestSession;
  }

  async connect(
    botUsername: string,
  ): Promise<{ userId: number; name: string }> {
    const self = await this.tg.start({ session: this.session });
    const normalized = botUsername.replace(/^@/, "");
    const peer = await this.tg.getPeer(normalized);

    this.botUsername = normalized;
    this.botPeerId = peer.id;
    this.resolvedChatIds.add(peer.id);

    return {
      userId: self.id,
      name: self.username ? `@${self.username}` : self.displayName,
    };
  }

  private async ensureChatPeer(chatId: number): Promise<void> {
    if (this.resolvedChatIds.has(chatId)) {
      return;
    }

    try {
      await this.tg.resolvePeer(chatId);
      this.resolvedChatIds.add(chatId);
      return;
    } catch (error) {
      if (!(error instanceof MtPeerNotFoundError)) {
        throw error;
      }
    }

    // MemoryStorage starts empty, so supergroups (-100...) need a dialog scan to learn accessHash.
    for await (const dialog of this.tg.iterDialogs({ archived: "keep" })) {
      if (dialog.peer.id === chatId) {
        await this.tg.resolvePeer(chatId);
        this.resolvedChatIds.add(chatId);
        return;
      }
    }

    throw new Error(
      `Chat ${chatId} was not found in the test user's dialogs (make sure the test user is a member of that group).`,
    );
  }

  async sendPassive(
    text: string,
    options: SendPassiveOptions = {},
  ): Promise<number> {
    if (this.botPeerId === null) {
      throw new Error("TelegramTestDriver is not connected.");
    }

    const targetChatId = options.chatId ?? this.botPeerId;
    await this.ensureChatPeer(targetChatId);
    const sent = await this.tg.sendText(
      targetChatId,
      text,
      options.replyToMessageId !== undefined
        ? { replyTo: options.replyToMessageId }
        : undefined,
    );
    return sent.id;
  }

  async expectNoReply(
    text: string,
    options: ExpectNoReplyOptions = {},
  ): Promise<void> {
    if (this.botPeerId === null || this.botUsername === null) {
      throw new Error("TelegramTestDriver is not connected.");
    }

    const botPeerId = this.botPeerId;
    const targetChatId = options.chatId ?? botPeerId;
    const waitMs = options.waitMs ?? 4_000;
    let sentMessageId = 0;

    await this.ensureChatPeer(targetChatId);

    await new Promise<void>((resolve, reject) => {
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.tg.onNewMessage.remove(handleMessage);
        this.tg.onEditMessage.remove(handleMessage);
      };

      const handleMessage = (msg: Message) => {
        if (done || msg.isOutgoing) {
          return;
        }
        if (msg.chat.id !== targetChatId || msg.sender.id !== botPeerId) {
          return;
        }
        if (sentMessageId > 0 && msg.id <= sentMessageId) {
          return;
        }
        done = true;
        cleanup();
        reject(
          new Error(
            `Expected no reply from @${this.botUsername}, but received: ${msg.text}`,
          ),
        );
      };

      const timer = setTimeout(() => {
        if (done) {
          return;
        }
        done = true;
        cleanup();
        resolve();
      }, waitMs);

      this.tg.onNewMessage.add(handleMessage);
      this.tg.onEditMessage.add(handleMessage);

      this.tg
        .sendText(
          targetChatId,
          text,
          options.replyToMessageId !== undefined
            ? { replyTo: options.replyToMessageId }
            : undefined,
        )
        .then((sent) => {
          sentMessageId = sent.id;
        })
        .catch((error: unknown) => {
          if (done) {
            return;
          }
          done = true;
          cleanup();
          reject(error);
        });
    });
  }

  async sendAndWait(
    text: string,
    options: SendAndWaitOptions = {},
  ): Promise<BotReplyResult> {
    if (this.botPeerId === null || this.botUsername === null) {
      throw new Error("TelegramTestDriver is not connected.");
    }

    const botPeerId = this.botPeerId;
    const targetChatId = options.chatId ?? botPeerId;
    const timeoutMs = options.timeoutMs ?? 45_000;
    const expectedCount = options.expectedCount ?? 1;
    const settleMs = options.settleMs ?? 800;

    await this.ensureChatPeer(targetChatId);

    const observedById = new Map<number, ObservedMessage>();
    const order: number[] = [];
    let sawTyping = false;
    let sentMessageId = 0;
    const startedAt = Date.now();

    return await new Promise<BotReplyResult>((resolve, reject) => {
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      let done = false;

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
        }
        this.tg.onNewMessage.remove(handleNewMessage);
        this.tg.onEditMessage.remove(handleEditMessage);
        this.tg.onUserTyping.remove(handleTyping);
      };

      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        cleanup();
        const messages = order
          .map((id) => observedById.get(id))
          .filter((msg): msg is ObservedMessage => msg !== undefined);
        resolve({
          messages,
          sawTyping,
          elapsedMs: Date.now() - startedAt,
        });
      };

      const scheduleSettle = () => {
        if (order.length < expectedCount) {
          return;
        }
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
        }
        settleTimer = setTimeout(finish, settleMs);
      };

      const isIncomingFromBot = (msg: Message): boolean => {
        if (msg.isOutgoing) {
          return false;
        }
        if (msg.chat.id !== targetChatId) {
          return false;
        }
        if (msg.sender.id !== botPeerId) {
          return false;
        }
        if (sentMessageId > 0 && msg.id <= sentMessageId) {
          return false;
        }
        return true;
      };

      const handleNewMessage = (msg: Message) => {
        if (!isIncomingFromBot(msg)) {
          return;
        }
        if (!observedById.has(msg.id)) {
          order.push(msg.id);
        }
        observedById.set(msg.id, toObservedMessage(msg, false));
        scheduleSettle();
      };

      const handleEditMessage = (msg: Message) => {
        if (!isIncomingFromBot(msg)) {
          return;
        }
        if (!observedById.has(msg.id)) {
          order.push(msg.id);
        }
        observedById.set(msg.id, toObservedMessage(msg, true));
        scheduleSettle();
      };

      const handleTyping = (update: UserTypingUpdate) => {
        if (
          update.chatId === targetChatId &&
          update.userId === botPeerId &&
          update.status === "typing"
        ) {
          sawTyping = true;
        }
      };

      const timeoutTimer = setTimeout(() => {
        if (done) {
          return;
        }
        done = true;
        cleanup();
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${expectedCount} reply(s) from @${this.botUsername} in chat ${targetChatId} (received ${order.length}).`,
          ),
        );
      }, timeoutMs);

      this.tg.onNewMessage.add(handleNewMessage);
      this.tg.onEditMessage.add(handleEditMessage);
      this.tg.onUserTyping.add(handleTyping);

      this.tg
        .sendText(
          targetChatId,
          text,
          options.replyToMessageId !== undefined
            ? { replyTo: options.replyToMessageId }
            : undefined,
        )
        .then((sent) => {
          sentMessageId = sent.id;
        })
        .catch((error: unknown) => {
          if (done) {
            return;
          }
          done = true;
          cleanup();
          reject(error);
        });
    });
  }

  async close(): Promise<void> {
    await this.tg.destroy();
  }
}
