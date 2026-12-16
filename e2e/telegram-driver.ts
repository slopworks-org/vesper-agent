import {
  InputMedia,
  MemoryStorage,
  type Message,
  MtPeerNotFoundError,
  TelegramClient,
  type tl,
  type UserTypingUpdate,
} from "@mtcute/bun";
import type { Bot } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { createAgent } from "../src/agent.ts";
import { createBot, ensureGroupBotSettings } from "../src/bot.ts";
import {
  ChatThreadStore,
  type ChatThreadStoreOptions,
} from "../src/thread-store.ts";
import { type E2eConfig, saveE2eEnv } from "./env.ts";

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
  isRichMessage: boolean;
  richBlockKinds: string[];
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

export interface SendPhotoAndWaitOptions extends SendAndWaitOptions {
  caption?: string | undefined;
  fileName?: string | undefined;
}

export interface AlbumPhotoInput {
  photo: Uint8Array;
  caption?: string | undefined;
  fileName?: string | undefined;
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
  store: ChatThreadStore;
  settingsUpdated: boolean;
  username: string;
  stop(): Promise<void>;
}

export async function startLocalBot(
  config: Pick<
    E2eConfig,
    "telegramBotToken" | "openRouterApiKey" | "openRouterModel"
  >,
  options?: {
    storeOptions?: ChatThreadStoreOptions | undefined;
  },
): Promise<RunningLocalBot> {
  const agent = createAgent({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
  });
  const store = new ChatThreadStore(":memory:", options?.storeOptions);
  const bot = createBot(config.telegramBotToken, agent, store);

  let settingsUpdated: boolean;
  try {
    const settings = await ensureGroupBotSettings(bot);
    settingsUpdated = settings.updated;
  } catch (error) {
    store.close();
    throw error;
  }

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
    try {
      await bot.stop();
      await runPromise.catch(() => {});
    } finally {
      store.close();
    }
    throw new Error("Bot does not have a username.");
  }

  return {
    bot,
    botInfo,
    store,
    settingsUpdated,
    username: botInfo.username,
    async stop() {
      try {
        await bot.stop();
        await runPromise;
      } finally {
        try {
          await bot.stop();
        } catch (error) {
          console.error("Failed to drain local bot:", error);
        } finally {
          store.close();
        }
      }
    },
  };
}

function extractRichText(richText: tl.TypeRichText): string {
  switch (richText._) {
    case "textEmpty":
    case "textImage":
      return "";
    case "textPlain":
      return richText.text;
    case "textConcat":
      return richText.texts.map(extractRichText).join("");
    case "textMath":
      return richText.source;
    case "textCustomEmoji":
      return richText.alt;
    case "textUrl":
      return extractRichText(richText.text) || richText.url;
    case "textEmail":
      return extractRichText(richText.text) || richText.email;
    case "textPhone":
      return extractRichText(richText.text) || richText.phone;
    case "textBold":
    case "textItalic":
    case "textUnderline":
    case "textStrike":
    case "textFixed":
    case "textSubscript":
    case "textSuperscript":
    case "textMarked":
    case "textAnchor":
    case "textSpoiler":
    case "textMention":
    case "textHashtag":
    case "textBotCommand":
    case "textCashtag":
    case "textAutoUrl":
    case "textAutoEmail":
    case "textAutoPhone":
    case "textBankCard":
    case "textMentionName":
    case "textDate":
    case "textDiff":
    case "textButton":
    case "textTonAddress":
      return extractRichText(richText.text);
  }
}

function extractPageCaption(caption: tl.TypePageCaption): string {
  return [extractRichText(caption.text), extractRichText(caption.credit)]
    .filter((part) => part.length > 0)
    .join(" — ");
}

function formatListItemText(
  content: string,
  options: { checkbox?: boolean; checked?: boolean; num?: string },
): string {
  if (!content) {
    return "";
  }
  const prefix = options.checkbox
    ? options.checked
      ? "[x] "
      : "[ ] "
    : options.num
      ? `${options.num}. `
      : "";
  return `${prefix}${content}`;
}

function extractListItem(
  item: tl.TypePageListItem | tl.TypePageListOrderedItem,
): string {
  const num = "num" in item ? item.num : undefined;
  const content =
    item._ === "pageListItemText" || item._ === "pageListOrderedItemText"
      ? extractRichText(item.text)
      : extractRichBlocks(item.blocks);
  return formatListItemText(content, {
    ...(item.checkbox !== undefined ? { checkbox: item.checkbox } : {}),
    ...(item.checked !== undefined ? { checked: item.checked } : {}),
    ...(num !== undefined ? { num } : {}),
  });
}

function extractRichBlock(block: tl.TypePageBlock): string {
  switch (block._) {
    case "pageBlockUnsupported":
    case "pageBlockDivider":
    case "pageBlockAnchor":
      return "";
    case "pageBlockTitle":
    case "pageBlockSubtitle":
    case "pageBlockHeader":
    case "pageBlockSubheader":
    case "pageBlockParagraph":
    case "pageBlockPreformatted":
    case "pageBlockFooter":
    case "pageBlockKicker":
    case "pageBlockHeading1":
    case "pageBlockHeading2":
    case "pageBlockHeading3":
    case "pageBlockHeading4":
    case "pageBlockHeading5":
    case "pageBlockHeading6":
    case "pageBlockThinking":
      return extractRichText(block.text);
    case "pageBlockAuthorDate":
      return extractRichText(block.author);
    case "pageBlockMath":
      return block.source;
    case "pageBlockBlockquote":
    case "pageBlockPullquote":
      return [extractRichText(block.text), extractRichText(block.caption)]
        .filter((part) => part.length > 0)
        .join("\n");
    case "pageBlockBlockquoteBlocks":
      return [extractRichBlocks(block.blocks), extractRichText(block.caption)]
        .filter((part) => part.length > 0)
        .join("\n");
    case "pageBlockList":
    case "pageBlockOrderedList":
      return block.items
        .map(extractListItem)
        .filter((part) => part.length > 0)
        .join("\n");
    case "pageBlockTable": {
      const title = extractRichText(block.title);
      const rows = block.rows
        .map((row) =>
          row.cells
            .map((cell) => (cell.text ? extractRichText(cell.text) : ""))
            .filter((cellText) => cellText.length > 0)
            .join(" | "),
        )
        .filter((rowText) => rowText.length > 0);
      return [title, ...rows].filter((part) => part.length > 0).join("\n");
    }
    case "pageBlockDetails":
      return [extractRichText(block.title), extractRichBlocks(block.blocks)]
        .filter((part) => part.length > 0)
        .join("\n");
    case "pageBlockCover":
      return extractRichBlocks([block.cover]);
    case "pageBlockCollage":
    case "pageBlockSlideshow":
      return [extractRichBlocks(block.items), extractPageCaption(block.caption)]
        .filter((part) => part.length > 0)
        .join("\n");
    case "pageBlockEmbedPost":
      return [
        extractRichBlocks(block.blocks),
        extractPageCaption(block.caption),
      ]
        .filter((part) => part.length > 0)
        .join("\n");
    case "pageBlockPhoto":
    case "pageBlockVideo":
    case "pageBlockAudio":
    case "pageBlockDocument":
    case "pageBlockEmbed":
    case "pageBlockMap":
    case "inputPageBlockMap":
      return extractPageCaption(block.caption);
    case "pageBlockRelatedArticles": {
      const title = extractRichText(block.title);
      const articles = block.articles.map((article) =>
        [article.title, article.description, article.url]
          .filter((part): part is string => Boolean(part && part.length > 0))
          .join(" — "),
      );
      return [title, ...articles].filter((part) => part.length > 0).join("\n");
    }
    case "pageBlockButtonRow":
      return block.buttons
        .map((button) => extractRichText(button.text))
        .filter((part) => part.length > 0)
        .join(" ");
    case "pageBlockChannel":
      return "title" in block.channel ? block.channel.title : "";
  }
}

function extractRichBlocks(blocks: readonly tl.TypePageBlock[]): string {
  return blocks
    .map(extractRichBlock)
    .filter((part) => part.length > 0)
    .join("\n");
}

function collectRichBlockKinds(blocks: readonly tl.TypePageBlock[]): string[] {
  const kinds: string[] = [];
  for (const block of blocks) {
    kinds.push(block._);
    switch (block._) {
      case "pageBlockList":
        for (const item of block.items) {
          if (item._ === "pageListItemBlocks") {
            kinds.push(...collectRichBlockKinds(item.blocks));
          }
        }
        break;
      case "pageBlockOrderedList":
        for (const item of block.items) {
          if (item._ === "pageListOrderedItemBlocks") {
            kinds.push(...collectRichBlockKinds(item.blocks));
          }
        }
        break;
      case "pageBlockBlockquoteBlocks":
      case "pageBlockDetails":
      case "pageBlockEmbedPost":
        kinds.push(...collectRichBlockKinds(block.blocks));
        break;
      case "pageBlockCollage":
      case "pageBlockSlideshow":
        kinds.push(...collectRichBlockKinds(block.items));
        break;
      case "pageBlockCover":
        kinds.push(...collectRichBlockKinds([block.cover]));
        break;
      default:
        break;
    }
  }
  return kinds;
}

function extractMessageText(msg: Message): string {
  if (msg.text.length > 0) {
    return msg.text;
  }
  if (msg.richMessage) {
    return extractRichBlocks(msg.richMessage.blocks);
  }
  return "";
}

function toObservedMessage(msg: Message, edited: boolean): ObservedMessage {
  const richMessage = msg.richMessage;
  return {
    id: msg.id,
    text: extractMessageText(msg),
    entities: msg.entities.map((entity) => ({
      kind: entity.kind,
      offset: entity.offset,
      length: entity.length,
    })),
    edited,
    isRichMessage: richMessage !== null,
    richBlockKinds: richMessage
      ? collectRichBlockKinds(richMessage.blocks)
      : [],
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

  async ensureTestGroup(configuredChatId?: number): Promise<{
    chatId: number;
    title: string;
    created: boolean;
  }> {
    if (this.botPeerId === null || this.botUsername === null) {
      throw new Error("TelegramTestDriver is not connected.");
    }

    if (configuredChatId !== undefined) {
      await this.ensureChatPeer(configuredChatId);
      const chat = await this.tg.getChat(configuredChatId);
      if (chat.migratedToId !== null) {
        await this.ensureChatPeer(chat.migratedToId);
        const migratedChat = await this.tg.getChat(chat.migratedToId);
        return {
          chatId: migratedChat.id,
          title: migratedChat.title,
          created: false,
        };
      }
      return {
        chatId: configuredChatId,
        title: chat.title,
        created: false,
      };
    }

    const expectedTitle = `Vesper E2E (@${this.botUsername})`;
    for await (const dialog of this.tg.iterDialogs({ archived: "keep" })) {
      const peer = dialog.peer;
      if (
        peer.type === "chat" &&
        peer.isGroup &&
        peer.isMember &&
        !peer.isBanned &&
        !peer.isLikelyUnavailable &&
        peer.migratedToId === null &&
        peer.title === expectedTitle
      ) {
        await this.ensureChatPeer(peer.id);
        const existingMember = await this.tg.getChatMember({
          chatId: peer.id,
          userId: this.botPeerId,
        });
        if (!existingMember?.isMember) {
          const missing = await this.tg.addChatMembers(
            peer.id,
            this.botPeerId,
            {},
          );
          if (missing.length > 0) {
            throw new Error(
              `Found existing test group "${expectedTitle}" (${peer.id}), but failed to add @${this.botUsername}.`,
            );
          }
        }
        saveE2eEnv({ TELEGRAM_TEST_CHAT_ID: String(peer.id) });
        return {
          chatId: peer.id,
          title: peer.title,
          created: false,
        };
      }
    }

    const { chat, missing } = await this.tg.createGroup({
      title: expectedTitle,
      users: [this.botPeerId],
    });
    if (missing.length > 0) {
      throw new Error(
        `Created test group "${expectedTitle}" (${chat.id}), but failed to add @${this.botUsername}. Ensure can_join_groups is enabled.`,
      );
    }

    this.resolvedChatIds.add(chat.id);
    saveE2eEnv({ TELEGRAM_TEST_CHAT_ID: String(chat.id) });
    return {
      chatId: chat.id,
      title: chat.title,
      created: true,
    };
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
            `Expected no reply from @${this.botUsername}, but received: ${extractMessageText(msg)}`,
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
    return this.waitForBotReply(options, async (targetChatId) => {
      const sent = await this.tg.sendText(
        targetChatId,
        text,
        options.replyToMessageId !== undefined
          ? { replyTo: options.replyToMessageId }
          : undefined,
      );
      return sent.id;
    });
  }

  async sendPhotoAndWait(
    photo: Uint8Array,
    options: SendPhotoAndWaitOptions = {},
  ): Promise<BotReplyResult> {
    return this.waitForBotReply(options, async (targetChatId) => {
      const sent = await this.tg.sendMedia(
        targetChatId,
        InputMedia.photo(photo, {
          ...(options.caption !== undefined
            ? { caption: options.caption }
            : {}),
          ...(options.fileName !== undefined
            ? { fileName: options.fileName }
            : {}),
        }),
        options.replyToMessageId !== undefined
          ? { replyTo: options.replyToMessageId }
          : undefined,
      );
      return sent.id;
    });
  }

  async sendAlbumAndWait(
    items: readonly AlbumPhotoInput[],
    options: SendAndWaitOptions = {},
  ): Promise<BotReplyResult> {
    return this.waitForBotReply(options, async (targetChatId) => {
      const medias = items.map((item) =>
        InputMedia.photo(item.photo, {
          ...(item.caption !== undefined ? { caption: item.caption } : {}),
          ...(item.fileName !== undefined ? { fileName: item.fileName } : {}),
        }),
      );
      const sentMessages = await this.tg.sendMediaGroup(
        targetChatId,
        medias,
        options.replyToMessageId !== undefined
          ? { replyTo: options.replyToMessageId }
          : undefined,
      );
      return sentMessages.reduce((maxId, msg) => Math.max(maxId, msg.id), 0);
    });
  }

  private async waitForBotReply(
    options: SendAndWaitOptions,
    sendFn: (targetChatId: number) => Promise<number>,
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

      sendFn(targetChatId)
        .then((id) => {
          sentMessageId = id;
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
