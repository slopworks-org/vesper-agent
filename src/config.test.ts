import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL } from "./agent.ts";
import {
  DEFAULT_ADMIN_HOST,
  DEFAULT_ADMIN_PORT,
  loadConfig,
} from "./config.ts";
import {
  DEFAULT_DATABASE_PATH,
  DEFAULT_MAX_CONTEXT_CHARS,
} from "./thread-store.ts";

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
      openRouterCompactionModel: DEFAULT_MODEL,
      databasePath: DEFAULT_DATABASE_PATH,
      maxContextChars: DEFAULT_MAX_CONTEXT_CHARS,
      toolsEnabled: true,
      logFormat: "pretty",
      http: {
        host: DEFAULT_ADMIN_HOST,
        port: DEFAULT_ADMIN_PORT,
      },
      karmaEvaluatorMode: "remote",
      karmaGateThreshold: 25,
    });
  });

  test("resolves HTTP bind settings from HOST/PORT fallbacks and LOG_FORMAT from NODE_ENV", () => {
    const prod = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      NODE_ENV: "production",
      HOST: "0.0.0.0",
      PORT: "8080",
    });
    expect(prod.logFormat).toBe("json");
    expect(prod.http).toEqual({ host: "0.0.0.0", port: 8080 });

    const override = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      HOST: "0.0.0.0",
      PORT: "8080",
      ADMIN_HOST: "127.0.0.1",
      ADMIN_PORT: "9090",
      LOG_FORMAT: "json",
    });
    expect(override.logFormat).toBe("json");
    expect(override.http).toEqual({ host: "127.0.0.1", port: 9090 });

    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        PORT: "70000",
      }),
    ).toThrow("PORT");

    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        LOG_FORMAT: "yaml",
      }),
    ).toThrow("LOG_FORMAT");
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

  test("uses trimmed OPENROUTER_MODEL when provided and propagates default to compactionModel", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_MODEL: "  deepseek/deepseek-v4-pro-0813  ",
    });

    expect(config.openRouterModel).toBe("deepseek/deepseek-v4-pro-0813");
    expect(config.openRouterCompactionModel).toBe(
      "deepseek/deepseek-v4-pro-0813",
    );
  });

  test("falls back to default model when OPENROUTER_MODEL is blank", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_MODEL: "   ",
    });

    expect(config.openRouterModel).toBe(DEFAULT_MODEL);
    expect(config.openRouterCompactionModel).toBe(DEFAULT_MODEL);
  });

  test("uses trimmed OPENROUTER_COMPACTION_MODEL when provided and falls back when blank", () => {
    const custom = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_MODEL: "main/model",
      OPENROUTER_COMPACTION_MODEL: "  cheap/compact-model  ",
    });
    expect(custom.openRouterCompactionModel).toBe("cheap/compact-model");

    const blank = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_MODEL: "main/model",
      OPENROUTER_COMPACTION_MODEL: "   ",
    });
    expect(blank.openRouterCompactionModel).toBe("main/model");
  });

  test("parses optional OPENROUTER_PROVIDER and OPENROUTER_COMPACTION_PROVIDER", () => {
    const configured = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_PROVIDER: "  modelrun/fp8  ",
      OPENROUTER_COMPACTION_PROVIDER: "  google-ai-studio  ",
    });
    expect(configured.openRouterProvider).toBe("modelrun/fp8");
    expect(configured.openRouterCompactionProvider).toBe("google-ai-studio");

    const blank = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENROUTER_PROVIDER: "   ",
      OPENROUTER_COMPACTION_PROVIDER: "",
    });
    expect(blank.openRouterProvider).toBeUndefined();
    expect(blank.openRouterCompactionProvider).toBeUndefined();
  });

  test("parses MAX_CONTEXT_CHARS when valid, falls back when blank, and rejects invalid values", () => {
    const custom = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      MAX_CONTEXT_CHARS: "  64000  ",
    });
    expect(custom.maxContextChars).toBe(64_000);

    const blank = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      MAX_CONTEXT_CHARS: "   ",
    });
    expect(blank.maxContextChars).toBe(DEFAULT_MAX_CONTEXT_CHARS);

    for (const invalid of ["0", "-10", "12.5", "abc", "100px"]) {
      expect(() =>
        loadConfig({
          TELEGRAM_BOT_TOKEN: "123:abc",
          OPENROUTER_API_KEY: "sk-or-test",
          MAX_CONTEXT_CHARS: invalid,
        }),
      ).toThrow("MAX_CONTEXT_CHARS");
    }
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

  test("parses optional admin panel config and fails fast on partial or invalid admin env vars", () => {
    const enabled = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      ADMIN_OWNER_ID: "  424242  ",
      ADMIN_WEBAPP_URL: "  https://bot.example.com/admin/  ",
    });
    expect(enabled.admin).toEqual({
      ownerId: 424242,
      webAppUrl: "https://bot.example.com/admin",
      host: DEFAULT_ADMIN_HOST,
      port: DEFAULT_ADMIN_PORT,
    });

    const customBind = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      ADMIN_OWNER_ID: "424242",
      ADMIN_WEBAPP_URL: "https://bot.example.com/",
      ADMIN_HOST: "0.0.0.0",
      ADMIN_PORT: "9090",
    });
    expect(customBind.admin).toEqual({
      ownerId: 424242,
      webAppUrl: "https://bot.example.com/",
      host: "0.0.0.0",
      port: 9090,
    });

    // Partial configuration fails fast
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        ADMIN_OWNER_ID: "424242",
      }),
    ).toThrow("ADMIN_WEBAPP_URL");

    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        ADMIN_WEBAPP_URL: "https://bot.example.com",
      }),
    ).toThrow("ADMIN_OWNER_ID");

    // Non-HTTPS URL fails fast
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        ADMIN_OWNER_ID: "424242",
        ADMIN_WEBAPP_URL: "http://bot.example.com",
      }),
    ).toThrow("https://");

    // URL with embedded credentials fails fast
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        ADMIN_OWNER_ID: "424242",
        ADMIN_WEBAPP_URL: "https://user:pass@bot.example.com",
      }),
    ).toThrow("credentials");

    // Invalid owner ID or port fails fast
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        ADMIN_OWNER_ID: "-5",
        ADMIN_WEBAPP_URL: "https://bot.example.com",
      }),
    ).toThrow("ADMIN_OWNER_ID");

    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        ADMIN_OWNER_ID: "424242",
        ADMIN_WEBAPP_URL: "https://bot.example.com",
        ADMIN_PORT: "70000",
      }),
    ).toThrow("ADMIN_PORT");
  });

  test("parses TOOLS_ENABLED with strict validation", () => {
    const defaults = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      TOOLS_ENABLED: "   ",
    });
    expect(defaults.toolsEnabled).toBe(true);

    for (const truthy of ["true", "TRUE", " 1 "]) {
      const cfg = loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        TOOLS_ENABLED: truthy,
      });
      expect(cfg.toolsEnabled).toBe(true);
    }

    for (const falsy of ["false", "FALSE", " 0 "]) {
      const cfg = loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        TOOLS_ENABLED: falsy,
      });
      expect(cfg.toolsEnabled).toBe(false);
    }

    for (const invalidBool of ["yes", "no", "on", "off", "2", "abc"]) {
      expect(() =>
        loadConfig({
          TELEGRAM_BOT_TOKEN: "123:abc",
          OPENROUTER_API_KEY: "sk-or-test",
          TOOLS_ENABLED: invalidBool,
        }),
      ).toThrow("TOOLS_ENABLED");
    }
  });

  test("parses optional PROACTIVE_TRIGGER_URL and rejects invalid values", () => {
    const blank = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      PROACTIVE_TRIGGER_URL: "   ",
    });
    expect("proactiveTriggerUrl" in blank).toBe(false);

    const httpRoot = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      PROACTIVE_TRIGGER_URL: "  http://trigger-sidecar:8090/  ",
    });
    expect(httpRoot.proactiveTriggerUrl).toBe("http://trigger-sidecar:8090/");

    const httpsPath = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      PROACTIVE_TRIGGER_URL: "https://trigger.example.com/v1/",
    });
    expect(httpsPath.proactiveTriggerUrl).toBe(
      "https://trigger.example.com/v1",
    );

    for (const invalid of [
      "not-a-url",
      "ftp://trigger.example.com",
      "ws://trigger.example.com",
      "http://user:pass@trigger.example.com",
      "https://secret@trigger.example.com",
    ]) {
      expect(() =>
        loadConfig({
          TELEGRAM_BOT_TOKEN: "123:abc",
          OPENROUTER_API_KEY: "sk-or-test",
          PROACTIVE_TRIGGER_URL: invalid,
        }),
      ).toThrow("PROACTIVE_TRIGGER_URL");
    }
  });

  test("parses optional PROACTIVE_TRIGGER_TIMEOUT_MS and rejects invalid values", () => {
    const blank = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      PROACTIVE_TRIGGER_TIMEOUT_MS: "   ",
    });
    expect("proactiveTriggerTimeoutMs" in blank).toBe(false);

    const custom = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      PROACTIVE_TRIGGER_TIMEOUT_MS: " 15000 ",
    });
    expect(custom.proactiveTriggerTimeoutMs).toBe(15_000);

    for (const invalid of ["0", "-100", "2.5", "abc"]) {
      expect(() =>
        loadConfig({
          TELEGRAM_BOT_TOKEN: "123:abc",
          OPENROUTER_API_KEY: "sk-or-test",
          PROACTIVE_TRIGGER_TIMEOUT_MS: invalid,
        }),
      ).toThrow("PROACTIVE_TRIGGER_TIMEOUT_MS");
    }
  });

  test("parses karma sidecar URL, mode, gate threshold, and timeout", () => {
    const defaults = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
    });
    expect("karmaSidecarUrl" in defaults).toBe(false);
    expect("karmaSidecarTimeoutMs" in defaults).toBe(false);
    expect(defaults.karmaEvaluatorMode).toBe("remote");
    expect(defaults.karmaGateThreshold).toBe(25);

    const withSidecar = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      KARMA_SIDECAR_URL: "  http://chat-karma:8789/  ",
      KARMA_SIDECAR_TIMEOUT_MS: " 3000 ",
      KARMA_GATE_THRESHOLD: " 35 ",
    });
    expect(withSidecar.karmaSidecarUrl).toBe("http://chat-karma:8789/");
    expect(withSidecar.karmaSidecarTimeoutMs).toBe(3_000);
    expect(withSidecar.karmaEvaluatorMode).toBe("hybrid");
    expect(withSidecar.karmaGateThreshold).toBe(35);

    const localMode = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OPENROUTER_API_KEY: "sk-or-test",
      KARMA_SIDECAR_URL: "https://karma.example.com/api/",
      KARMA_EVALUATOR_MODE: "LOCAL",
    });
    expect(localMode.karmaSidecarUrl).toBe("https://karma.example.com/api");
    expect(localMode.karmaEvaluatorMode).toBe("local");

    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        KARMA_EVALUATOR_MODE: "local",
      }),
    ).toThrow("KARMA_SIDECAR_URL");

    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        OPENROUTER_API_KEY: "sk-or-test",
        KARMA_EVALUATOR_MODE: "invalid",
      }),
    ).toThrow("KARMA_EVALUATOR_MODE");

    for (const badGate of ["0", "100", "-5", "abc"]) {
      expect(() =>
        loadConfig({
          TELEGRAM_BOT_TOKEN: "123:abc",
          OPENROUTER_API_KEY: "sk-or-test",
          KARMA_GATE_THRESHOLD: badGate,
        }),
      ).toThrow("KARMA_GATE_THRESHOLD");
    }

    for (const badUrl of [
      "not-a-url",
      "ftp://chat-karma:8789",
      "http://user:pass@chat-karma:8789",
    ]) {
      expect(() =>
        loadConfig({
          TELEGRAM_BOT_TOKEN: "123:abc",
          OPENROUTER_API_KEY: "sk-or-test",
          KARMA_SIDECAR_URL: badUrl,
        }),
      ).toThrow("KARMA_SIDECAR_URL");
    }
  });
});
