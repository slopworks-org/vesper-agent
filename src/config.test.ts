import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config.ts";

describe("loadConfig", () => {
  test("returns trimmed TELEGRAM_BOT_TOKEN", () => {
    const config = loadConfig({ TELEGRAM_BOT_TOKEN: "  123:abc  " });
    expect(config).toEqual({ telegramBotToken: "123:abc" });
  });

  test("throws when TELEGRAM_BOT_TOKEN is missing", () => {
    expect(() => loadConfig({})).toThrow("TELEGRAM_BOT_TOKEN");
  });

  test("throws when TELEGRAM_BOT_TOKEN is blank", () => {
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: "   " })).toThrow(
      "TELEGRAM_BOT_TOKEN",
    );
  });
});
