import {
  MemoryStorage,
  type Message,
  TelegramClient,
  type UserTypingUpdate,
} from "@mtcute/bun";
import type { Bot } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { createAgent } from "../src/agent.ts";
import { createBot } from "../src/bot.ts";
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
  timeoutMs?: number;
  expectedCount?: number;
  settleMs?: number;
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
  const bot = createBot(config.telegramBotToken, agent);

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

  const botInfo = await startedPromise;
  if (!botInfo.username) {
    await bot.stop();
    throw new Error("Bot does not have a username.");
  }

  return {
    bot,
    botInfo,
    username: botInfo.username,
    async stop() {
      await bot.stop();
      await runPromise;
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

  private readonly session: string;

  async connect(
    botUsername: string,
  ): Promise<{ userId: number; name: string }> {
    const self = await this.tg.start({ session: this.session });
    const normalized = botUsername.replace(/^@/, "");
    const peer = await this.tg.getPeer(normalized);

    this.botUsername = normalized;
    this.botPeerId = peer.id;

    return {
      userId: self.id,
      name: self.username ? `@${self.username}` : self.displayName,
    };
  }

  async sendAndWait(
    text: string,
    options: SendAndWaitOptions = {},
  ): Promise<BotReplyResult> {
    if (this.botPeerId === null || this.botUsername === null) {
      throw new Error("TelegramTestDriver is not connected.");
    }

    const botPeerId = this.botPeerId;
    const timeoutMs = options.timeoutMs ?? 45_000;
    const expectedCount = options.expectedCount ?? 1;
    const settleMs = options.settleMs ?? 800;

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
        if (msg.chat.id !== botPeerId) {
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
        if (update.chatId === botPeerId && update.status === "typing") {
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
            `Timed out after ${timeoutMs}ms waiting for ${expectedCount} reply(s) from @${this.botUsername} (received ${order.length}).`,
          ),
        );
      }, timeoutMs);

      this.tg.onNewMessage.add(handleNewMessage);
      this.tg.onEditMessage.add(handleEditMessage);
      this.tg.onUserTyping.add(handleTyping);

      this.tg
        .sendText(botPeerId, text)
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
