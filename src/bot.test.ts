import { describe, expect, spyOn, test } from "bun:test";
import type { BotFullInfo, Update } from "grammy/types";
import type { Agent } from "./agent.ts";
import {
  createBot,
  EMPTY_RESPONSE_MESSAGE,
  ERROR_MESSAGE,
  START_MESSAGE,
} from "./bot.ts";

const BOT_INFO: BotFullInfo = {
  id: 1,
  is_bot: true,
  first_name: "Vesper",
  username: "vesper_agent_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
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

function createTextUpdate(text: string, isCommand = false): Update {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 42, type: "private", first_name: "Alice" },
      from: { id: 42, is_bot: false, first_name: "Alice" },
      text,
      ...(isCommand
        ? {
            entities: [{ type: "bot_command", offset: 0, length: text.length }],
          }
        : {}),
    },
  };
}

function setupTestBot(agent: Agent) {
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const bot = createBot("test-token", agent, { botInfo: BOT_INFO });

  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
  });

  return { bot, calls };
}

describe("createBot", () => {
  test("replies with welcome message on /start without calling agent", async () => {
    const prompts: string[] = [];
    const { bot, calls } = setupTestBot({
      async ask(prompt) {
        prompts.push(prompt);
        return "unused";
      },
    });

    await bot.handleUpdate(createTextUpdate("/start", true));

    expect(prompts).toEqual([]);
    expect(calls).toEqual([
      {
        method: "sendMessage",
        payload: { chat_id: 42, text: START_MESSAGE },
      },
    ]);
  });

  test("forwards text messages to agent and replies with answer", async () => {
    const prompts: string[] = [];
    const { bot, calls } = setupTestBot({
      async ask(prompt) {
        prompts.push(prompt);
        return "Hello from DeepSeek";
      },
    });

    await bot.handleUpdate(createTextUpdate("Who are you?"));

    expect(prompts).toEqual(["Who are you?"]);
    expect(calls).toEqual([
      {
        method: "sendChatAction",
        payload: { chat_id: 42, action: "typing" },
      },
      {
        method: "sendMessage",
        payload: { chat_id: 42, text: "Hello from DeepSeek" },
      },
    ]);
  });

  test("replies with fallback message when agent returns empty text", async () => {
    const { bot, calls } = setupTestBot({
      async ask() {
        return "";
      },
    });

    await bot.handleUpdate(createTextUpdate("hi"));

    expect(calls).toEqual([
      {
        method: "sendChatAction",
        payload: { chat_id: 42, action: "typing" },
      },
      {
        method: "sendMessage",
        payload: { chat_id: 42, text: EMPTY_RESPONSE_MESSAGE },
      },
    ]);
  });

  test("splits replies exceeding Telegram's 4096-character limit", async () => {
    const longAnswer = "a".repeat(4096) + "b".repeat(10);
    const { bot, calls } = setupTestBot({
      async ask() {
        return longAnswer;
      },
    });

    await bot.handleUpdate(createTextUpdate("write something long"));

    expect(calls).toEqual([
      {
        method: "sendChatAction",
        payload: { chat_id: 42, action: "typing" },
      },
      {
        method: "sendMessage",
        payload: { chat_id: 42, text: "a".repeat(4096) },
      },
      {
        method: "sendMessage",
        payload: { chat_id: 42, text: "b".repeat(10) },
      },
    ]);
  });

  test("replies with error message when agent fails", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { bot, calls } = setupTestBot({
        async ask() {
          throw new Error("OpenRouter timeout");
        },
      });

      await bot.handleUpdate(createTextUpdate("hi"));

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([
        {
          method: "sendChatAction",
          payload: { chat_id: 42, action: "typing" },
        },
        {
          method: "sendMessage",
          payload: { chat_id: 42, text: ERROR_MESSAGE },
        },
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
