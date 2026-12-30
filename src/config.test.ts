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

const BASE_ENV = {
  TELEGRAM_BOT_TOKEN: "123:abc",
  OPENROUTER_API_KEY: "sk-or-test",
};

const load = (extra: Record<string, string | undefined> = {}) =>
  loadConfig({ ...BASE_ENV, ...extra });

const expectThrows = (
  extra: Record<string, string | undefined>,
  pattern: string,
) => expect(() => load(extra)).toThrow(pattern);

describe("loadConfig", () => {
  test("returns trimmed required values and defaults", () => {
    expect(
      loadConfig({
        TELEGRAM_BOT_TOKEN: "  123:abc  ",
        OPENROUTER_API_KEY: "  sk-or-test  ",
      }),
    ).toEqual({
      telegramBotToken: "123:abc",
      openRouterApiKey: "sk-or-test",
      openRouterModel: DEFAULT_MODEL,
      openRouterCompactionModel: DEFAULT_MODEL,
      databasePath: DEFAULT_DATABASE_PATH,
      maxContextChars: DEFAULT_MAX_CONTEXT_CHARS,
      toolsEnabled: true,
      logFormat: "pretty",
      http: { host: DEFAULT_ADMIN_HOST, port: DEFAULT_ADMIN_PORT },
      karmaEvaluatorMode: "remote",
      karmaGateThreshold: 25,
      asrMode: "remote",
    });
  });

  test("resolves HTTP bind settings from HOST/PORT fallbacks and LOG_FORMAT from NODE_ENV", () => {
    const prod = load({
      NODE_ENV: "production",
      HOST: "0.0.0.0",
      PORT: "8080",
    });
    expect(prod.logFormat).toBe("json");
    expect(prod.http).toEqual({ host: "0.0.0.0", port: 8080 });

    const override = load({
      HOST: "0.0.0.0",
      PORT: "8080",
      ADMIN_HOST: "127.0.0.1",
      ADMIN_PORT: "9090",
      LOG_FORMAT: "json",
    });
    expect(override.logFormat).toBe("json");
    expect(override.http).toEqual({ host: "127.0.0.1", port: 9090 });

    expectThrows({ PORT: "70000" }, "PORT");
    expectThrows({ LOG_FORMAT: "yaml" }, "LOG_FORMAT");
  });

  test("uses trimmed DATABASE_PATH when provided and falls back when blank", () => {
    expect(load({ DATABASE_PATH: "  /tmp/custom.sqlite  " }).databasePath).toBe(
      "/tmp/custom.sqlite",
    );
    expect(load({ DATABASE_PATH: "   " }).databasePath).toBe(
      DEFAULT_DATABASE_PATH,
    );
  });

  test("uses trimmed OPENROUTER_MODEL when provided and propagates default to compactionModel", () => {
    const config = load({
      OPENROUTER_MODEL: "  deepseek/deepseek-v4-pro-0813  ",
    });
    expect(config.openRouterModel).toBe("deepseek/deepseek-v4-pro-0813");
    expect(config.openRouterCompactionModel).toBe(
      "deepseek/deepseek-v4-pro-0813",
    );
  });

  test("falls back to default model when OPENROUTER_MODEL is blank", () => {
    const config = load({ OPENROUTER_MODEL: "   " });
    expect(config.openRouterModel).toBe(DEFAULT_MODEL);
    expect(config.openRouterCompactionModel).toBe(DEFAULT_MODEL);
  });

  test("uses trimmed OPENROUTER_COMPACTION_MODEL when provided and falls back when blank", () => {
    expect(
      load({
        OPENROUTER_MODEL: "main/model",
        OPENROUTER_COMPACTION_MODEL: "  cheap/compact-model  ",
      }).openRouterCompactionModel,
    ).toBe("cheap/compact-model");

    expect(
      load({
        OPENROUTER_MODEL: "main/model",
        OPENROUTER_COMPACTION_MODEL: "   ",
      }).openRouterCompactionModel,
    ).toBe("main/model");
  });

  test("parses optional OPENROUTER_PROVIDER and OPENROUTER_COMPACTION_PROVIDER", () => {
    const configured = load({
      OPENROUTER_PROVIDER: "  modelrun/fp8  ",
      OPENROUTER_COMPACTION_PROVIDER: "  google-ai-studio  ",
    });
    expect(configured.openRouterProvider).toBe("modelrun/fp8");
    expect(configured.openRouterCompactionProvider).toBe("google-ai-studio");

    const blank = load({
      OPENROUTER_PROVIDER: "   ",
      OPENROUTER_COMPACTION_PROVIDER: "",
    });
    expect(blank.openRouterProvider).toBeUndefined();
    expect(blank.openRouterCompactionProvider).toBeUndefined();
  });

  test("parses MAX_CONTEXT_CHARS when valid, falls back when blank, and rejects invalid values", () => {
    expect(load({ MAX_CONTEXT_CHARS: "  64000  " }).maxContextChars).toBe(
      64_000,
    );
    expect(load({ MAX_CONTEXT_CHARS: "   " }).maxContextChars).toBe(
      DEFAULT_MAX_CONTEXT_CHARS,
    );
    for (const invalid of ["0", "-10", "12.5", "abc", "100px"]) {
      expectThrows({ MAX_CONTEXT_CHARS: invalid }, "MAX_CONTEXT_CHARS");
    }
  });

  test("throws when TELEGRAM_BOT_TOKEN is missing", () => {
    expect(() => loadConfig({ OPENROUTER_API_KEY: "sk-or-test" })).toThrow(
      "TELEGRAM_BOT_TOKEN",
    );
  });

  test("throws when TELEGRAM_BOT_TOKEN is blank", () => {
    expectThrows({ TELEGRAM_BOT_TOKEN: "   " }, "TELEGRAM_BOT_TOKEN");
  });

  test("throws when OPENROUTER_API_KEY is missing", () => {
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: "123:abc" })).toThrow(
      "OPENROUTER_API_KEY",
    );
  });

  test("throws when OPENROUTER_API_KEY is blank", () => {
    expectThrows({ OPENROUTER_API_KEY: "   " }, "OPENROUTER_API_KEY");
  });

  test("parses optional admin panel config and fails fast on partial or invalid admin env vars", () => {
    expect(
      load({
        ADMIN_OWNER_ID: "  424242  ",
        ADMIN_WEBAPP_URL: "  https://bot.example.com/admin/  ",
      }).admin,
    ).toEqual({
      ownerId: 424242,
      webAppUrl: "https://bot.example.com/admin",
      host: DEFAULT_ADMIN_HOST,
      port: DEFAULT_ADMIN_PORT,
    });

    expect(
      load({
        ADMIN_OWNER_ID: "424242",
        ADMIN_WEBAPP_URL: "https://bot.example.com/",
        ADMIN_HOST: "0.0.0.0",
        ADMIN_PORT: "9090",
      }).admin,
    ).toEqual({
      ownerId: 424242,
      webAppUrl: "https://bot.example.com/",
      host: "0.0.0.0",
      port: 9090,
    });

    for (const [env, expected] of [
      [{ ADMIN_OWNER_ID: "424242" }, "ADMIN_WEBAPP_URL"],
      [{ ADMIN_WEBAPP_URL: "https://bot.example.com" }, "ADMIN_OWNER_ID"],
      [
        {
          ADMIN_OWNER_ID: "424242",
          ADMIN_WEBAPP_URL: "http://bot.example.com",
        },
        "https://",
      ],
      [
        {
          ADMIN_OWNER_ID: "424242",
          ADMIN_WEBAPP_URL: "https://user:pass@bot.example.com",
        },
        "credentials",
      ],
      [
        { ADMIN_OWNER_ID: "-5", ADMIN_WEBAPP_URL: "https://bot.example.com" },
        "ADMIN_OWNER_ID",
      ],
      [
        {
          ADMIN_OWNER_ID: "424242",
          ADMIN_WEBAPP_URL: "https://bot.example.com",
          ADMIN_PORT: "70000",
        },
        "ADMIN_PORT",
      ],
    ] as const) {
      expectThrows(env, expected);
    }
  });

  test("parses TOOLS_ENABLED with strict validation", () => {
    expect(load({ TOOLS_ENABLED: "   " }).toolsEnabled).toBe(true);
    for (const truthy of ["true", "TRUE", " 1 "]) {
      expect(load({ TOOLS_ENABLED: truthy }).toolsEnabled).toBe(true);
    }
    for (const falsy of ["false", "FALSE", " 0 "]) {
      expect(load({ TOOLS_ENABLED: falsy }).toolsEnabled).toBe(false);
    }
    for (const invalid of ["yes", "no", "on", "off", "2", "abc"]) {
      expectThrows({ TOOLS_ENABLED: invalid }, "TOOLS_ENABLED");
    }
  });

  test("parses optional PROACTIVE_TRIGGER_URL and rejects invalid values", () => {
    expect(
      "proactiveTriggerUrl" in load({ PROACTIVE_TRIGGER_URL: "   " }),
    ).toBe(false);
    expect(
      load({ PROACTIVE_TRIGGER_URL: "  http://trigger-sidecar:8090/  " })
        .proactiveTriggerUrl,
    ).toBe("http://trigger-sidecar:8090/");
    expect(
      load({ PROACTIVE_TRIGGER_URL: "https://trigger.example.com/v1/" })
        .proactiveTriggerUrl,
    ).toBe("https://trigger.example.com/v1");

    for (const invalid of [
      "not-a-url",
      "ftp://trigger.example.com",
      "ws://trigger.example.com",
      "http://user:pass@trigger.example.com",
      "https://secret@trigger.example.com",
    ]) {
      expectThrows({ PROACTIVE_TRIGGER_URL: invalid }, "PROACTIVE_TRIGGER_URL");
    }
  });

  test("parses optional PROACTIVE_TRIGGER_TIMEOUT_MS and rejects invalid values", () => {
    expect(
      "proactiveTriggerTimeoutMs" in
        load({ PROACTIVE_TRIGGER_TIMEOUT_MS: "   " }),
    ).toBe(false);
    expect(
      load({ PROACTIVE_TRIGGER_TIMEOUT_MS: " 15000 " })
        .proactiveTriggerTimeoutMs,
    ).toBe(15_000);
    for (const invalid of ["0", "-100", "2.5", "abc"]) {
      expectThrows(
        { PROACTIVE_TRIGGER_TIMEOUT_MS: invalid },
        "PROACTIVE_TRIGGER_TIMEOUT_MS",
      );
    }
  });

  test("parses karma sidecar URL, mode, gate threshold, and timeout", () => {
    const defaults = load();
    expect("karmaSidecarUrl" in defaults).toBe(false);
    expect("karmaSidecarTimeoutMs" in defaults).toBe(false);
    expect(defaults.karmaEvaluatorMode).toBe("remote");
    expect(defaults.karmaGateThreshold).toBe(25);

    const withSidecar = load({
      KARMA_SIDECAR_URL: "  http://chat-karma:8789/  ",
      KARMA_SIDECAR_TIMEOUT_MS: " 3000 ",
      KARMA_GATE_THRESHOLD: " 35 ",
    });
    expect(withSidecar.karmaSidecarUrl).toBe("http://chat-karma:8789/");
    expect(withSidecar.karmaSidecarTimeoutMs).toBe(3_000);
    expect(withSidecar.karmaEvaluatorMode).toBe("hybrid");
    expect(withSidecar.karmaGateThreshold).toBe(35);

    const localMode = load({
      KARMA_SIDECAR_URL: "https://karma.example.com/api/",
      KARMA_EVALUATOR_MODE: "LOCAL",
    });
    expect(localMode.karmaSidecarUrl).toBe("https://karma.example.com/api");
    expect(localMode.karmaEvaluatorMode).toBe("local");

    expectThrows({ KARMA_EVALUATOR_MODE: "local" }, "KARMA_SIDECAR_URL");
    expectThrows({ KARMA_EVALUATOR_MODE: "invalid" }, "KARMA_EVALUATOR_MODE");
    for (const badGate of ["0", "100", "-5", "abc"]) {
      expectThrows({ KARMA_GATE_THRESHOLD: badGate }, "KARMA_GATE_THRESHOLD");
    }
    for (const badUrl of [
      "not-a-url",
      "ftp://chat-karma:8789",
      "http://user:pass@chat-karma:8789",
    ]) {
      expectThrows({ KARMA_SIDECAR_URL: badUrl }, "KARMA_SIDECAR_URL");
    }
  });

  test("parses ASR sidecar URL, mode, and timeout", () => {
    const defaults = load();
    expect("asrSidecarUrl" in defaults).toBe(false);
    expect("asrSidecarTimeoutMs" in defaults).toBe(false);
    expect(defaults.asrMode).toBe("remote");

    const withSidecar = load({
      ASR_SIDECAR_URL: "  http://voice-asr:8790/  ",
      ASR_SIDECAR_TIMEOUT_MS: " 45000 ",
    });
    expect(withSidecar.asrSidecarUrl).toBe("http://voice-asr:8790/");
    expect(withSidecar.asrSidecarTimeoutMs).toBe(45_000);
    expect(withSidecar.asrMode).toBe("local");

    const localMode = load({
      ASR_SIDECAR_URL: "https://asr.example.com/v1/",
      ASR_MODE: "LOCAL",
    });
    expect(localMode.asrSidecarUrl).toBe("https://asr.example.com/v1");
    expect(localMode.asrMode).toBe("local");

    const remoteOverride = load({
      ASR_SIDECAR_URL: "http://voice-asr:8790",
      ASR_MODE: "REMOTE",
    });
    expect(remoteOverride.asrMode).toBe("remote");

    expectThrows(
      { ASR_MODE: "local" },
      'Invalid ASR_MODE: "local" requires ASR_SIDECAR_URL to be set.',
    );
    expectThrows(
      { ASR_MODE: "fallback" },
      'Invalid ASR_MODE: expected "remote" or "local", got "fallback".',
    );
    expectThrows(
      { ASR_MODE: "invalid" },
      'Invalid ASR_MODE: expected "remote" or "local", got "invalid".',
    );
    for (const badTimeout of ["0", "-10", "1.5", "abc"]) {
      expectThrows(
        { ASR_SIDECAR_TIMEOUT_MS: badTimeout },
        "ASR_SIDECAR_TIMEOUT_MS",
      );
    }
    for (const badUrl of [
      "not-a-url",
      "ftp://voice-asr:8790",
      "http://user:pass@voice-asr:8790",
    ]) {
      expectThrows({ ASR_SIDECAR_URL: badUrl }, "ASR_SIDECAR_URL");
    }
  });
});
