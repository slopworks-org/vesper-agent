import { describe, expect, test } from "bun:test";
import { isServerTool } from "@openrouter/agent";
import { createUrlFetchTool, truncateToolOutput } from "./web-fetch.ts";

describe("truncateToolOutput", () => {
  test("returns text unchanged when within limit and strictly caps when exceeding limit", () => {
    expect(truncateToolOutput("short", 10)).toBe("short");
    expect(truncateToolOutput("short", 0)).toBe("");

    const capped = truncateToolOutput("a".repeat(200), 50);
    expect(capped.length).toBeLessThanOrEqual(50);
    expect(capped.endsWith("[truncated]")).toBe(true);

    const tiny = truncateToolOutput("abcdef", 4);
    expect(tiny).toBe("abcd");
  });
});

describe("createUrlFetchTool", () => {
  test("returns OpenRouter web_fetch server tool with defaults and omits empty domain arrays", () => {
    const tool = createUrlFetchTool();

    expect(isServerTool(tool)).toBe(true);
    if (!isServerTool(tool)) {
      throw new Error("Expected server tool");
    }
    expect(tool.config).toEqual({
      type: "openrouter:web_fetch",
      parameters: {
        engine: "auto",
        maxContentTokens: 2_000,
      },
    });

    const withBlankDomains = createUrlFetchTool({
      allowedDomains: ["", "   "],
      blockedDomains: [],
    });
    if (!isServerTool(withBlankDomains)) {
      throw new Error("Expected server tool");
    }
    expect(withBlankDomains.config).toEqual({
      type: "openrouter:web_fetch",
      parameters: {
        engine: "auto",
        maxContentTokens: 2_000,
      },
    });
  });

  test("forwards normalized allowedDomains, blockedDomains, maxContentTokens, and maxUses", () => {
    const tool = createUrlFetchTool({
      allowedDomains: [
        "  Docs.Example.com ",
        "example.org",
        "docs.example.com",
        "  ",
      ],
      blockedDomains: [" Private.Example.com", ""],
      maxOutputChars: 12_000,
      maxUses: 5,
    });

    expect(isServerTool(tool)).toBe(true);
    if (!isServerTool(tool)) {
      throw new Error("Expected server tool");
    }
    expect(tool.config).toEqual({
      type: "openrouter:web_fetch",
      parameters: {
        engine: "auto",
        maxContentTokens: 3_000,
        allowedDomains: ["docs.example.com", "example.org"],
        blockedDomains: ["private.example.com"],
        maxUses: 5,
      },
    });
  });

  test("clamps maxContentTokens to at least 250 and maxUses to at least 1", () => {
    const tool = createUrlFetchTool({
      maxOutputChars: 200,
      maxUses: 0,
    });

    expect(isServerTool(tool)).toBe(true);
    if (!isServerTool(tool)) {
      throw new Error("Expected server tool");
    }
    expect(tool.config).toEqual({
      type: "openrouter:web_fetch",
      parameters: {
        engine: "auto",
        maxContentTokens: 250,
        maxUses: 1,
      },
    });
  });
});
