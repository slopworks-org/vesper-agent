import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { START_MESSAGE } from "../src/bot.ts";
import { loadE2eConfig } from "./env.ts";
import {
  type RunningLocalBot,
  startLocalBot,
  TelegramTestDriver,
} from "./telegram-driver.ts";

describe("Telegram + OpenRouter E2E", () => {
  let runningBot: RunningLocalBot | null = null;
  let driver: TelegramTestDriver | null = null;

  beforeAll(async () => {
    const config = loadE2eConfig();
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

  test("replies with the welcome message on /start", async () => {
    if (!driver) {
      throw new Error("Driver not initialized.");
    }

    const reply = await driver.sendAndWait("/start", { timeoutMs: 20_000 });

    expect(reply.messages).toHaveLength(1);
    expect(reply.messages[0]?.text).toBe(START_MESSAGE);
  }, 30_000);

  test("sends a typing action and returns a real OpenRouter reply", async () => {
    if (!driver) {
      throw new Error("Driver not initialized.");
    }

    const reply = await driver.sendAndWait(
      "Reply with only the word PONG and nothing else.",
      { timeoutMs: 45_000 },
    );

    expect(reply.sawTyping).toBe(true);
    expect(reply.messages.length).toBeGreaterThanOrEqual(1);
    const combinedText = reply.messages.map((m) => m.text).join("\n");
    expect(combinedText.toUpperCase()).toContain("PONG");
  }, 60_000);
});
