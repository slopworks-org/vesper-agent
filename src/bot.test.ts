import { describe, expect, test } from "bun:test";
import type { BotFullInfo, Update } from "grammy/types";
import { createBot, HELLO_MESSAGE } from "./bot.ts";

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

function setupTestBot() {
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const bot = createBot("test-token", { botInfo: BOT_INFO });

  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
  });

  return { bot, calls };
}

describe("createBot", () => {
  test("replies with hello world on /start", async () => {
    const { bot, calls } = setupTestBot();

    await bot.handleUpdate(createTextUpdate("/start", true));

    expect(calls).toEqual([
      {
        method: "sendMessage",
        payload: { chat_id: 42, text: HELLO_MESSAGE },
      },
    ]);
  });

  test("replies with hello world on text messages", async () => {
    const { bot, calls } = setupTestBot();

    await bot.handleUpdate(createTextUpdate("hi"));

    expect(calls).toEqual([
      {
        method: "sendMessage",
        payload: { chat_id: 42, text: HELLO_MESSAGE },
      },
    ]);
  });
});
