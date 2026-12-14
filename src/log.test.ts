import { describe, expect, test } from "bun:test";
import {
  createLogger,
  formatLog,
  type LogRecord,
  resolveLogFormat,
  serializeError,
} from "./log.ts";

describe("resolveLogFormat", () => {
  test("defaults to json in production and pretty otherwise", () => {
    expect(resolveLogFormat({})).toBe("pretty");
    expect(resolveLogFormat({ NODE_ENV: "development" })).toBe("pretty");
    expect(resolveLogFormat({ NODE_ENV: "production" })).toBe("json");
    expect(
      resolveLogFormat({ NODE_ENV: "production", LOG_FORMAT: "   " }),
    ).toBe("json");
  });

  test("honors explicit LOG_FORMAT and rejects invalid values", () => {
    expect(
      resolveLogFormat({ NODE_ENV: "production", LOG_FORMAT: " pretty " }),
    ).toBe("pretty");
    expect(resolveLogFormat({ LOG_FORMAT: "json" })).toBe("json");
    expect(() => resolveLogFormat({ LOG_FORMAT: "xml" })).toThrow("LOG_FORMAT");
  });
});

describe("formatLog", () => {
  const now = new Date("2026-04-01T12:00:00.000Z");

  test("formats JSON lines and strips undefined fields", () => {
    const line = formatLog(
      {
        level: "info",
        msg: "bot_started",
        fields: { username: "@vesper", optional: undefined, port: 8787 },
        now,
      },
      "json",
    );
    expect(JSON.parse(line)).toEqual({
      ts: "2026-04-01T12:00:00.000Z",
      level: "info",
      msg: "bot_started",
      username: "@vesper",
      port: 8787,
    });
  });

  test("formats pretty lines with quoting and caps oversized values", () => {
    const huge = "a".repeat(3000);
    const line = formatLog(
      {
        level: "warn",
        msg: "slow_reply",
        fields: {
          note: "hello world",
          count: 3,
          empty: null,
          skipped: undefined,
          huge,
        },
        now,
      },
      "pretty",
    );
    expect(line).toContain("[2026-04-01T12:00:00.000Z] WARN slow_reply");
    expect(line).toContain('note="hello world"');
    expect(line).toContain("count=3");
    expect(line).toContain("empty=null");
    expect(line).not.toContain("skipped=");
    expect(line).toContain("…");
    expect(line.length).toBeLessThan(2500);
  });
});

describe("createLogger and serializeError", () => {
  test("forwards structured records to sink and serializes errors", () => {
    const records: LogRecord[] = [];
    const logger = createLogger("json", (record) => {
      records.push(record);
    });

    logger.info("startup", { port: 8787 });
    logger.error("boom", serializeError(new TypeError("bad input")));
    logger.warn("non_error", serializeError("plain string"));

    expect(records).toEqual([
      { level: "info", msg: "startup", fields: { port: 8787 } },
      {
        level: "error",
        msg: "boom",
        fields: { error: "bad input", errorName: "TypeError" },
      },
      {
        level: "warn",
        msg: "non_error",
        fields: { error: "plain string" },
      },
    ]);
  });
});
