import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL } from "./agent.ts";
import { loadConfig } from "./config.ts";
import { DEFAULT_DATABASE_PATH } from "./thread-store.ts";

describe("loadConfig", () => {
  test("returns trimmed required values and defaults", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "  123:abc  ",
      OPENROUTER_API_KEY: "  sk-or-test  ",
    });

    expect(config).toEqual({
      telegramBotToken: "123:abc",
      openRouterApiKey: "sk-or-test",
      openRouterModel: DEFAULT_MODEL,
      databasePath: DEFAULT_DATABASE_PATH,
    });
  });

  test("uses trimmed DATABASE_PATH when provided and falls back when blank", () => {
    const custom = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      DATABASE_PATH: "  /tmp/custom.sqlite  ",
    });
    expect(custom.databasePath).toBe("/tmp/custom.sqlite");

    const blank = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      DATABASE_PATH: "   ",
    });
    expect(blank.databasePath).toBe(DEFAULT_DATABASE_PATH);
  });

  test("uses trimmed OPENROUTER_MODEL when provided", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_MODEL: "  deepseek/deepseek-v4-pro-0813  ",
    });

    expect(config.openRouterModel).toBe("deepseek/deepseek-v4-pro-0813");
  });

  test("falls back to default model when OPENROUTER_MODEL is blank", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_MODEL: "   ",
    });

    expect(config.openRouterModel).toBe(DEFAULT_MODEL);
  });

  test("throws when TELEGRAM_BOT_TOKEN is missing", () => {
    expect(() => loadConfig({ OPENROUTER_API_KEY: "sk-or-test" })).toThrow(
      "TELEGRAM_BOT_TOKEN",
    );
  });

  test("throws when TELEGRAM_BOT_TOKEN is blank", () => {
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "   ",
        OPENROUTER_API_KEY: "sk-or-test",
      }),
    ).toThrow("TELEGRAM_BOT_TOKEN");
  });

  test("throws when OPENROUTER_API_KEY is missing", () => {
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: "123:abc" })).toThrow(
      "OPENROUTER_API_KEY",
    );
  });

  test("throws when OPENROUTER_API_KEY is blank", () => {
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "   ",
      }),
    ).toThrow("OPENROUTER_API_KEY");
  });
});
