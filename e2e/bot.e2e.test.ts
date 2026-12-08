import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadE2eConfig } from "./env.ts";
import {
  type RunningLocalBot,
  startLocalBot,
  TelegramTestDriver,
} from "./telegram-driver.ts";

describe("Telegram + OpenRouter E2E", () => {
  let runningBot: RunningLocalBot | null = null;
  let driver: TelegramTestDriver | null = null;
  let groupChatId: number | undefined;
  let firstReplyId: number | undefined;

  beforeAll(async () => {
    const config = loadE2eConfig();
    runningBot = await startLocalBot(config);

    expect(runningBot.botInfo.can_join_groups).toBe(true);
    expect(runningBot.botInfo.can_read_all_group_messages).toBe(true);

    driver = new TelegramTestDriver(config);
    await driver.connect(runningBot.username);

    const group = await driver.ensureTestGroup(config.telegramTestChatId);
    groupChatId = group.chatId;
    console.log(
      `Using E2E test group "${group.title}" (${group.chatId}, ${group.created ? "created" : "reused"}, settingsUpdated=${runningBot.settingsUpdated})`,
    );
  });

  afterAll(async () => {
    if (driver) {
      await driver.close();
    }
    if (runningBot) {
      await runningBot.stop();
    }
  });

  test("ignores private direct messages", async () => {
    if (!driver) {
      throw new Error("Driver not initialized.");
    }

    await driver.expectNoReply("Hello in DM", { waitMs: 4_000 });
  }, 15_000);

  test("stores passive group messages silently without replying", async () => {
    if (!driver || groupChatId === undefined) {
      throw new Error("Group E2E prerequisites are not initialized.");
    }

    await driver.expectNoReply(
      "Andrey says: remember the secret code word PINEAPPLE.",
      { chatId: groupChatId, waitMs: 4_000 },
    );
  }, 15_000);

  test("responds to @mention in group using earlier passive message context", async () => {
    if (!driver || !runningBot || groupChatId === undefined) {
      throw new Error("Group E2E prerequisites are not initialized.");
    }

    const mentionReply = await driver.sendAndWait(
      `@${runningBot.username} Boris asking: what secret code word did Andrey just share? Reply with only that word.`,
      { chatId: groupChatId, timeoutMs: 45_000 },
    );

    expect(mentionReply.sawTyping).toBe(true);
    expect(mentionReply.messages.length).toBeGreaterThanOrEqual(1);
    const firstText = mentionReply.messages.map((m) => m.text).join("\n");
    expect(firstText.toUpperCase()).toContain("PINEAPPLE");

    firstReplyId = mentionReply.messages[0]?.id;
    expect(firstReplyId).toBeDefined();
  }, 60_000);

  test("responds to direct reply to bot message with conversation context", async () => {
    if (!driver || groupChatId === undefined || firstReplyId === undefined) {
      throw new Error("Follow-up E2E prerequisites are not initialized.");
    }

    const followUp = await driver.sendAndWait(
      "Repeat that same secret code word in lowercase only.",
      {
        chatId: groupChatId,
        replyToMessageId: firstReplyId,
        timeoutMs: 45_000,
      },
    );

    expect(followUp.sawTyping).toBe(true);
    expect(followUp.messages.length).toBeGreaterThanOrEqual(1);
    const followUpText = followUp.messages.map((m) => m.text).join("\n");
    expect(followUpText.toLowerCase()).toContain("pineapple");
  }, 60_000);
});
