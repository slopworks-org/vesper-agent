import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadE2eConfig, loadMergedE2eEnv } from "./env.ts";
import {
  type RunningLocalBot,
  startLocalBot,
  TelegramTestDriver,
} from "./telegram-driver.ts";

const hasGroupChatId = Boolean(
  loadMergedE2eEnv().TELEGRAM_TEST_CHAT_ID?.trim(),
);

describe("Telegram + OpenRouter E2E", () => {
  let runningBot: RunningLocalBot | null = null;
  let driver: TelegramTestDriver | null = null;
  let groupChatId: number | undefined;

  beforeAll(async () => {
    const config = loadE2eConfig();
    groupChatId = config.telegramTestChatId;
    if (groupChatId === undefined) {
      console.warn(
        "Skipping group E2E tests: TELEGRAM_TEST_CHAT_ID is not set.",
      );
    }

    runningBot = await startLocalBot(config);
    driver = new TelegramTestDriver(config);
    await driver.connect(runningBot.username);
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

  test.skipIf(!hasGroupChatId)(
    "records passive group messages, responds to @mention with prior context, and replies in thread",
    async () => {
      if (!driver || !runningBot || groupChatId === undefined) {
        throw new Error("Group E2E prerequisites are not initialized.");
      }

      await driver.sendPassive("Remember the secret code word: PINEAPPLE.", {
        chatId: groupChatId,
      });

      // Allow Telegram polling to deliver the passive message before the mention arrives.
      await Bun.sleep(1_500);

      const mentionReply = await driver.sendAndWait(
        `@${runningBot.username} What secret code word did I just share? Reply with only that word.`,
        { chatId: groupChatId, timeoutMs: 45_000 },
      );

      expect(mentionReply.sawTyping).toBe(true);
      expect(mentionReply.messages.length).toBeGreaterThanOrEqual(1);
      const firstText = mentionReply.messages.map((m) => m.text).join("\n");
      expect(firstText.toUpperCase()).toContain("PINEAPPLE");

      const firstReplyId = mentionReply.messages[0]?.id;
      if (firstReplyId === undefined) {
        throw new Error("Expected a bot reply message ID.");
      }

      const followUp = await driver.sendAndWait(
        "Repeat that same secret code word in lowercase only.",
        {
          chatId: groupChatId,
          replyToMessageId: firstReplyId,
          timeoutMs: 45_000,
        },
      );

      expect(followUp.messages.length).toBeGreaterThanOrEqual(1);
      const followUpText = followUp.messages.map((m) => m.text).join("\n");
      expect(followUpText.toLowerCase()).toContain("pineapple");
    },
    120_000,
  );
});
