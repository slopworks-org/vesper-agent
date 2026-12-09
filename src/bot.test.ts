import { describe, expect, spyOn, test } from "bun:test";
import type { BotFullInfo, MessageEntity, Update } from "grammy/types";
import type {
  Agent,
  AgentReplyRequest,
  AgentSummarizeRequest,
} from "./agent.ts";
import {
  createBot,
  EMPTY_RESPONSE_MESSAGE,
  ensureGroupBotSettings,
  ERROR_MESSAGE,
} from "./bot.ts";
import {
  ChatThreadStore,
  type ChatThreadStoreOptions,
} from "./thread-store.ts";

const BOT_INFO: BotFullInfo = {
  id: 1,
  is_bot: true,
  first_name: "Vesper",
  username: "vesper_agent_bot",
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

function createGroupTextUpdate(options: {
  updateId?: number;
  messageId?: number;
  chatId?: number;
  chatType?: "group" | "supergroup" | "private";
  from?: {
    id: number;
    is_bot?: boolean;
    first_name: string;
    last_name?: string;
    username?: string;
  };
  senderChat?: { id: number; type: "channel" | "supergroup"; title: string };
  text: string;
  entities?: MessageEntity[];
  replyToMessage?: Omit<
    NonNullable<NonNullable<Update["message"]>["reply_to_message"]>,
    "reply_to_message"
  >;
  isTopicMessage?: boolean;
  messageThreadId?: number;
}): Update {
  const chatId = options.chatId ?? -1001;
  const chatType = options.chatType ?? "supergroup";
  const chat =
    chatType === "private"
      ? { id: chatId, type: "private" as const, first_name: "Alice" }
      : chatType === "group"
        ? { id: chatId, type: "group" as const, title: "Test Group" }
        : { id: chatId, type: "supergroup" as const, title: "Test Group" };

  return {
    update_id: options.updateId ?? options.messageId ?? 1,
    message: {
      message_id: options.messageId ?? 1,
      date: 1_700_000_000,
      chat,
      from: options.from
        ? {
            id: options.from.id,
            is_bot: options.from.is_bot ?? false,
            first_name: options.from.first_name,
            ...(options.from.last_name
              ? { last_name: options.from.last_name }
              : {}),
            ...(options.from.username
              ? { username: options.from.username }
              : {}),
          }
        : { id: 999, is_bot: false, first_name: "Alice" },
      ...(options.senderChat ? { sender_chat: options.senderChat } : {}),
      text: options.text,
      ...(options.entities ? { entities: options.entities } : {}),
      ...(options.replyToMessage
        ? {
            reply_to_message: options.replyToMessage as NonNullable<
              NonNullable<Update["message"]>["reply_to_message"]
            >,
          }
        : {}),
      ...(options.isTopicMessage
        ? { is_topic_message: options.isTopicMessage }
        : {}),
      ...(options.messageThreadId !== undefined
        ? { message_thread_id: options.messageThreadId }
        : {}),
    },
  };
}

function setupTestBot(
  agent: Pick<Agent, "reply"> & Partial<Pick<Agent, "summarize">>,
  options: {
    botInfo?: BotFullInfo;
    failChatAction?: boolean;
    storeOptions?: ChatThreadStoreOptions;
  } = {},
) {
  const store = new ChatThreadStore(":memory:", options.storeOptions);
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const botInfo = options.botInfo ?? BOT_INFO;
  const fullAgent: Agent = {
    reply: agent.reply,
    summarize:
      agent.summarize ??
      (async () => {
        throw new Error("Unexpected summarize call");
      }),
  };
  const bot = createBot("test-token", fullAgent, store, { botInfo });
  let nextSentId = 900;

  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });

    if (method === "sendChatAction" && options.failChatAction) {
      throw new Error("Transient chat action error");
    }

    if (method === "sendMessage") {
      const p = payload as Record<string, unknown>;
      return {
        ok: true,
        result: {
          message_id: nextSentId++,
          date: 1_700_000_001,
          chat: { id: p.chat_id, type: "supergroup", title: "Test Group" },
          text: String(p.text ?? ""),
        },
      } as unknown as Awaited<ReturnType<typeof _prev>>;
    }

    return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
  });

  return { bot, store, calls };
}

describe("createBot", () => {
  test("ignores private chats and channel posts without writing to store or calling agent", async () => {
    const requests: AgentReplyRequest[] = [];
    const { bot, store, calls } = setupTestBot({
      async reply(req) {
        requests.push(req);
        return "unused";
      },
    });

    try {
      await bot.handleUpdate(
        createGroupTextUpdate({
          chatId: 42,
          chatType: "private",
          from: { id: 42, first_name: "Alice" },
          text: "/start",
          entities: [{ type: "bot_command", offset: 0, length: 6 }],
        }),
      );
      await bot.handleUpdate(
        createGroupTextUpdate({
          chatId: 42,
          chatType: "private",
          from: { id: 42, first_name: "Alice" },
          text: "Hello @vesper_agent_bot",
          entities: [{ type: "mention", offset: 6, length: 17 }],
        }),
      );
      await bot.handleUpdate({
        update_id: 3,
        channel_post: {
          message_id: 10,
          date: 1_700_000_000,
          chat: { id: -10099, type: "channel", title: "News" },
          text: "Announcement @vesper_agent_bot",
          entities: [{ type: "mention", offset: 13, length: 17 }],
        },
      });

      expect(requests).toEqual([]);
      expect(calls).toEqual([]);
      expect(store.getPromptSnapshot("42").messages).toEqual([]);
      expect(store.getPromptSnapshot("-10099").messages).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("ignores bot self messages and empty/whitespace messages", async () => {
    const requests: AgentReplyRequest[] = [];
    const { bot, store, calls } = setupTestBot({
      async reply(req) {
        requests.push(req);
        return "unused";
      },
    });

    try {
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 1,
          from: { id: BOT_INFO.id, is_bot: true, first_name: "Vesper" },
          text: "@vesper_agent_bot self ping",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 2,
          from: { id: 10, first_name: "Alice" },
          text: "   \n\t  ",
        }),
      );

      expect(requests).toEqual([]);
      expect(calls).toEqual([]);
      expect(store.getPromptSnapshot("-1001").messages).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("records passive group messages and supplies coalesced context when mentioned", async () => {
    const requests: AgentReplyRequest[] = [];
    const { bot, store, calls } = setupTestBot({
      async reply(req) {
        requests.push(req);
        return "Привет, Борис!";
      },
    });

    try {
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 10,
          chatType: "group",
          from: { id: 101, first_name: "Андрей" },
          text: "Привет",
        }),
      );
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 11,
          chatType: "group",
          from: { id: 102, first_name: "Борис", last_name: "Иванов" },
          text: "Прив, @VESPER_AGENT_BOT",
          entities: [{ type: "mention", offset: 6, length: 17 }],
        }),
      );

      expect(requests).toEqual([
        {
          sessionId: "tg:-1001",
          cacheKey: "tg:-1001:e1",
          botUsername: "vesper_agent_bot",
          messages: [
            {
              role: "user",
              content: "Андрей: Привет\nБорис Иванов: Прив, @VESPER_AGENT_BOT",
            },
          ],
        },
      ]);

      expect(calls).toEqual([
        {
          method: "sendChatAction",
          payload: { chat_id: -1001, action: "typing" },
        },
        {
          method: "sendMessage",
          payload: {
            chat_id: -1001,
            text: "Привет, Борис!",
            reply_parameters: {
              message_id: 11,
              allow_sending_without_reply: true,
            },
          },
        },
      ]);

      expect(store.getPromptSnapshot("-1001").messages).toEqual([
        {
          role: "user",
          content: "Андрей: Привет\nБорис Иванов: Прив, @VESPER_AGENT_BOT",
        },
        { role: "assistant", content: "Привет, Борис!" },
      ]);
    } finally {
      store.close();
    }
  });

  test("supports text_mention, bot_command@bot, caption mentions, and replies to bot", async () => {
    const requests: AgentReplyRequest[] = [];
    const { bot, store } = setupTestBot({
      async reply(req) {
        requests.push(req);
        return `reply-${requests.length}`;
      },
    });

    try {
      // text_mention
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 1,
          from: { id: 10, first_name: "", username: "alice" },
          text: "Hey Vesper",
          entities: [
            {
              type: "text_mention",
              offset: 4,
              length: 6,
              user: { id: BOT_INFO.id, is_bot: true, first_name: "Vesper" },
            },
          ],
        }),
      );

      // bot_command for another bot does not trigger
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 2,
          from: { id: 10, first_name: "Alice" },
          text: "/help@other_bot",
          entities: [{ type: "bot_command", offset: 0, length: 15 }],
        }),
      );

      // bot_command ending with @botUsername triggers
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 3,
          from: { id: 10, first_name: "Alice" },
          text: "/ask@Vesper_Agent_Bot what's up?",
          entities: [{ type: "bot_command", offset: 0, length: 21 }],
        }),
      );

      // photo caption mention triggers (sender_chat takes precedence over synthetic from)
      await bot.handleUpdate({
        update_id: 4,
        message: {
          message_id: 4,
          date: 1_700_000_000,
          chat: { id: -1001, type: "supergroup", title: "Test Group" },
          from: {
            id: 136817688,
            is_bot: true,
            first_name: "Channel",
            username: "Channel_Bot",
          },
          sender_chat: {
            id: -10088,
            type: "channel",
            title: "Linked Channel",
          },
          photo: [
            {
              file_id: "f1",
              file_unique_id: "u1",
              width: 100,
              height: 100,
            },
          ],
          caption: "Look @vesper_agent_bot",
          caption_entities: [{ type: "mention", offset: 5, length: 17 }],
        },
      });

      // reply to bot triggers and formats reply target as @botUsername
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 5,
          from: { id: 11, first_name: "Bob" },
          text: "Follow up question",
          replyToMessage: {
            message_id: 900,
            date: 1_700_000_000,
            chat: { id: -1001, type: "supergroup", title: "Test Group" },
            from: {
              id: BOT_INFO.id,
              is_bot: true,
              first_name: "Vesper",
              username: "vesper_agent_bot",
            },
            text: "reply-1",
          },
        }),
      );

      expect(requests).toHaveLength(4);
      expect(requests[0]?.messages).toEqual([
        { role: "user", content: "@alice: Hey Vesper" },
      ]);
      expect(requests[2]?.messages.at(-1)?.content).toBe(
        "Linked Channel: Look @vesper_agent_bot",
      );
      expect(requests[3]?.messages.at(-1)?.content).toBe(
        "Bob (reply to @vesper_agent_bot): Follow up question",
      );
    } finally {
      store.close();
    }
  });

  test("ignores forum_topic_created as a reply target and isolates topic threads", async () => {
    const requests: AgentReplyRequest[] = [];
    const { bot, store } = setupTestBot({
      async reply(req) {
        requests.push(req);
        return "topic reply";
      },
    });

    try {
      // Topic root created by bot should NOT trigger as a reply to bot
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 1,
          from: { id: 10, first_name: "Alice" },
          text: "Starting discussion in topic",
          isTopicMessage: true,
          messageThreadId: 77,
          replyToMessage: {
            message_id: 77,
            date: 1_700_000_000,
            chat: { id: -1001, type: "supergroup", title: "Test Group" },
            from: { id: BOT_INFO.id, is_bot: true, first_name: "Vesper" },
            forum_topic_created: { name: "General", icon_color: 0 },
          },
        }),
      );

      expect(requests).toHaveLength(0);

      // Mention in topic 77
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 2,
          from: { id: 11, first_name: "Bob" },
          text: "@vesper_agent_bot summarize",
          entities: [{ type: "mention", offset: 0, length: 17 }],
          isTopicMessage: true,
          messageThreadId: 77,
        }),
      );

      expect(requests).toEqual([
        {
          sessionId: "tg:-1001:77",
          cacheKey: "tg:-1001:77:e1",
          botUsername: "vesper_agent_bot",
          messages: [
            {
              role: "user",
              content:
                "Alice: Starting discussion in topic\nBob: @vesper_agent_bot summarize",
            },
          ],
        },
      ]);
    } finally {
      store.close();
    }
  });

  test("appends edited_message text and caption passively without triggering LLM", async () => {
    const requests: AgentReplyRequest[] = [];
    const { bot, store } = setupTestBot({
      async reply(req) {
        requests.push(req);
        return "seen edit";
      },
    });

    try {
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 10,
          from: { id: 10, first_name: "Alice" },
          text: "Typo mesage",
        }),
      );
      await bot.handleUpdate({
        update_id: 2,
        edited_message: {
          message_id: 10,
          date: 1_700_000_000,
          edit_date: 1_700_000_010,
          chat: { id: -1001, type: "supergroup", title: "Test Group" },
          from: { id: 10, is_bot: false, first_name: "Alice" },
          text: "Fixed message @vesper_agent_bot",
          entities: [{ type: "mention", offset: 14, length: 17 }],
        },
      });
      await bot.handleUpdate({
        update_id: 3,
        edited_message: {
          message_id: 11,
          date: 1_700_000_000,
          edit_date: 1_700_000_020,
          chat: { id: -1001, type: "supergroup", title: "Test Group" },
          from: { id: 11, is_bot: false, first_name: "Bob" },
          photo: [
            {
              file_id: "f1",
              file_unique_id: "u1",
              width: 100,
              height: 100,
            },
          ],
          caption: "Edited caption",
        },
      });

      expect(requests).toHaveLength(0);
      expect(store.getPromptSnapshot("-1001").messages).toEqual([
        {
          role: "user",
          content:
            "Alice: Typo mesage\nAlice (edited): Fixed message @vesper_agent_bot\nBob (edited): Edited caption",
        },
      ]);
    } finally {
      store.close();
    }
  });

  test("deduplicates redelivered updates and skips duplicate replies", async () => {
    let replyCalls = 0;
    const { bot, store, calls } = setupTestBot({
      async reply() {
        replyCalls += 1;
        return "Once only";
      },
    });

    try {
      const update = createGroupTextUpdate({
        updateId: 1,
        messageId: 55,
        from: { id: 10, first_name: "Alice" },
        text: "ping @vesper_agent_bot",
        entities: [{ type: "mention", offset: 5, length: 17 }],
      });

      await bot.handleUpdate(update);
      await bot.handleUpdate({ ...update, update_id: 2 });

      expect(replyCalls).toBe(1);
      expect(
        calls.filter((call) => call.method === "sendMessage"),
      ).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("chunks long replies, continues on sendChatAction failure, and avoids storing error/empty replies", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const longAnswer = "a".repeat(4096) + "b".repeat(10);
    let mode: "long" | "empty" | "error" = "long";

    try {
      const { bot, store, calls } = setupTestBot(
        {
          async reply() {
            if (mode === "error") {
              throw new Error("OpenRouter failure");
            }
            if (mode === "empty") {
              return "";
            }
            return longAnswer;
          },
        },
        { failChatAction: true },
      );

      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 1,
          from: { id: 10, first_name: "Alice" },
          text: "@vesper_agent_bot long",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(calls.filter((call) => call.method === "sendMessage")).toEqual([
        {
          method: "sendMessage",
          payload: {
            chat_id: -1001,
            text: "a".repeat(4096),
            reply_parameters: {
              message_id: 1,
              allow_sending_without_reply: true,
            },
          },
        },
        {
          method: "sendMessage",
          payload: {
            chat_id: -1001,
            text: "b".repeat(10),
          },
        },
      ]);

      mode = "empty";
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 2,
          from: { id: 10, first_name: "Alice" },
          text: "@vesper_agent_bot empty",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );
      expect(calls.at(-1)).toEqual({
        method: "sendMessage",
        payload: {
          chat_id: -1001,
          text: EMPTY_RESPONSE_MESSAGE,
          reply_parameters: {
            message_id: 2,
            allow_sending_without_reply: true,
          },
        },
      });

      mode = "error";
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 3,
          from: { id: 10, first_name: "Alice" },
          text: "@vesper_agent_bot fail",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(calls.at(-1)).toEqual({
        method: "sendMessage",
        payload: {
          chat_id: -1001,
          text: ERROR_MESSAGE,
          reply_parameters: {
            message_id: 3,
            allow_sending_without_reply: true,
          },
        },
      });

      // Only the successful assistant message was persisted; empty/error replies were not.
      expect(store.getPromptSnapshot("-1001").messages).toEqual([
        { role: "user", content: "Alice: @vesper_agent_bot long" },
        { role: "assistant", content: longAnswer },
        {
          role: "user",
          content:
            "Alice: @vesper_agent_bot empty\nAlice: @vesper_agent_bot fail",
        },
      ]);

      store.close();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("serializes concurrent updates per thread so LLM snapshots never interleave", async () => {
    const snapshotsSeen: AgentReplyRequest["messages"][] = [];
    let turn = 0;
    let resolveStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });

    const { bot, store } = setupTestBot({
      async reply(req) {
        turn += 1;
        snapshotsSeen.push(req.messages);
        if (turn === 1) {
          resolveStarted();
          await turn1Gate;
          return "First reply";
        }
        return "Second reply";
      },
    });

    try {
      const p1 = bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 1,
          from: { id: 10, first_name: "Alice" },
          text: "@vesper_agent_bot one",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );

      await firstStarted;

      const p2 = bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 2,
          from: { id: 11, first_name: "Bob" },
          text: "@vesper_agent_bot two",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );

      // While turn 1 is still in flight, turn 2 must NOT have called agent.reply yet
      await Promise.resolve();
      await Promise.resolve();
      expect(snapshotsSeen).toHaveLength(1);

      releaseTurn1();
      await Promise.all([p1, p2]);

      expect(snapshotsSeen).toEqual([
        [{ role: "user", content: "Alice: @vesper_agent_bot one" }],
        [
          { role: "user", content: "Alice: @vesper_agent_bot one" },
          { role: "assistant", content: "First reply" },
          { role: "user", content: "Bob: @vesper_agent_bot two" },
        ],
      ]);
    } finally {
      store.close();
    }
  });

  test("compacts before replying on triggered turn, rotates cacheKey to e2, and ignores passive overflow", async () => {
    const replyRequests: AgentReplyRequest[] = [];
    const summarizeRequests: AgentSummarizeRequest[] = [];

    const { bot, store } = setupTestBot(
      {
        async reply(req) {
          replyRequests.push(req);
          return "Got it!";
        },
        async summarize(req) {
          summarizeRequests.push(req);
          return "- Alice discussed topic A.";
        },
      },
      {
        storeOptions: {
          maxContextChars: 500,
          retainContextChars: 120,
          maxSummaryChars: 160,
        },
      },
    );

    try {
      // Passive messages exceeding maxContextChars must NOT trigger summarize or reply
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 1,
          from: { id: 10, first_name: "Alice" },
          text: `Topic A ${"X".repeat(220)}`,
        }),
      );
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 2,
          from: { id: 11, first_name: "Bob" },
          text: `More details ${"Y".repeat(200)}`,
        }),
      );
      await bot.handleUpdate({
        update_id: 3,
        edited_message: {
          message_id: 2,
          date: 1_700_000_000,
          edit_date: 1_700_000_010,
          chat: { id: -1001, type: "supergroup", title: "Test Group" },
          from: { id: 11, is_bot: false, first_name: "Bob" },
          text: "Edited details",
        },
      });

      expect(summarizeRequests).toEqual([]);
      expect(replyRequests).toEqual([]);
      expect(store.getPromptSnapshot("-1001").epoch).toBe(1);

      // Triggered turn compacts first and passes rotated epoch + memory block to reply
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 4,
          from: { id: 12, first_name: "Cara" },
          text: "@vesper_agent_bot what did Alice say?",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );

      expect(summarizeRequests).toHaveLength(1);
      expect(summarizeRequests[0]?.mode).toBe("episode");
      expect(replyRequests).toHaveLength(1);
      expect(replyRequests[0]?.cacheKey).toBe("tg:-1001:e2");
      expect(replyRequests[0]?.messages[0]?.content).toContain(
        "[Conversation memory — earlier messages compacted for context]",
      );
      expect(replyRequests[0]?.messages[0]?.content).toContain(
        "- Alice discussed topic A.",
      );
      expect(replyRequests[0]?.messages[0]?.content).toContain(
        "Cara: @vesper_agent_bot what did Alice say?",
      );
    } finally {
      store.close();
    }
  });

  test("logs warning and still replies with uncompacted history if compaction fails", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const replyRequests: AgentReplyRequest[] = [];

    try {
      const { bot, store, calls } = setupTestBot(
        {
          async reply(req) {
            replyRequests.push(req);
            return "Fallback reply";
          },
          async summarize() {
            throw new Error("Summarizer unavailable");
          },
        },
        {
          storeOptions: {
            maxContextChars: 400,
            retainContextChars: 100,
            maxSummaryChars: 50,
          },
        },
      );

      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 1,
          from: { id: 10, first_name: "Alice" },
          text: "A".repeat(380),
        }),
      );
      await bot.handleUpdate(
        createGroupTextUpdate({
          messageId: 2,
          from: { id: 11, first_name: "Bob" },
          text: "@vesper_agent_bot help",
          entities: [{ type: "mention", offset: 0, length: 17 }],
        }),
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(replyRequests).toHaveLength(1);
      expect(replyRequests[0]?.cacheKey).toBe("tg:-1001:e1");
      expect(replyRequests[0]?.messages).toEqual([
        {
          role: "user",
          content: `Alice: ${"A".repeat(380)}\nBob: @vesper_agent_bot help`,
        },
      ]);
      expect(calls.some((call) => call.method === "sendMessage")).toBe(true);

      store.close();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

function createSettingsTestBot(initial: BotFullInfo) {
  const store = new ChatThreadStore(":memory:");
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  let current = { ...initial };
  const bot = createBot(
    "test-token",
    {
      async reply() {
        return "unused";
      },
      async summarize() {
        return "unused";
      },
    },
    store,
  );

  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });

    if (method === "getMe") {
      return {
        ok: true,
        result: { ...current },
      } as unknown as Awaited<ReturnType<typeof _prev>>;
    }

    if (method === "setMySettings") {
      const p = payload as {
        can_join_groups?: boolean;
        can_read_all_group_messages?: boolean;
      };
      current = {
        ...current,
        ...(p.can_join_groups !== undefined
          ? { can_join_groups: p.can_join_groups }
          : {}),
        ...(p.can_read_all_group_messages !== undefined
          ? { can_read_all_group_messages: p.can_read_all_group_messages }
          : {}),
      };
      return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
    }

    return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
  });

  return { bot, store, calls };
}

describe("ensureGroupBotSettings", () => {
  test("calls setMySettings when can_join_groups is false", async () => {
    const { bot, store, calls } = createSettingsTestBot({
      ...BOT_INFO,
      can_join_groups: false,
      can_read_all_group_messages: true,
    });

    try {
      const result = await ensureGroupBotSettings(bot);

      expect(result.updated).toBe(true);
      expect(result.botInfo.can_join_groups).toBe(true);
      expect(result.botInfo.can_read_all_group_messages).toBe(true);
      expect(calls).toEqual([
        { method: "getMe", payload: {} },
        {
          method: "setMySettings",
          payload: {
            can_join_groups: true,
            can_read_all_group_messages: true,
          },
        },
        { method: "getMe", payload: {} },
      ]);
    } finally {
      store.close();
    }
  });

  test("calls setMySettings when can_read_all_group_messages is false", async () => {
    const { bot, store, calls } = createSettingsTestBot({
      ...BOT_INFO,
      can_join_groups: true,
      can_read_all_group_messages: false,
    });

    try {
      const result = await ensureGroupBotSettings(bot);

      expect(result.updated).toBe(true);
      expect(result.botInfo.can_join_groups).toBe(true);
      expect(result.botInfo.can_read_all_group_messages).toBe(true);
      expect(calls).toEqual([
        { method: "getMe", payload: {} },
        {
          method: "setMySettings",
          payload: {
            can_join_groups: true,
            can_read_all_group_messages: true,
          },
        },
        { method: "getMe", payload: {} },
      ]);
    } finally {
      store.close();
    }
  });

  test("does not call setMySettings when both group settings are already enabled", async () => {
    const { bot, store, calls } = createSettingsTestBot(BOT_INFO);

    try {
      const result = await ensureGroupBotSettings(bot);

      expect(result.updated).toBe(false);
      expect(result.botInfo.can_join_groups).toBe(true);
      expect(result.botInfo.can_read_all_group_messages).toBe(true);
      expect(calls).toEqual([{ method: "getMe", payload: {} }]);
    } finally {
      store.close();
    }
  });
});
