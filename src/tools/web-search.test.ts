import { describe, expect, test } from "bun:test";
import { isServerTool } from "@openrouter/agent";
import { createWebSearchTool } from "./web-search.ts";

describe("createWebSearchTool", () => {
  test("returns OpenRouter server tool with defaults when called with no options", () => {
    const tool = createWebSearchTool();

    expect(isServerTool(tool)).toBe(true);
    if (!isServerTool(tool)) {
      throw new Error("Expected server tool");
    }
    expect(tool.config).toEqual({
      type: "openrouter:web_search",
      parameters: {
        engine: "auto",
        maxResults: 5,
        maxCharacters: 1_600,
      },
    });
  });

  test("forwards custom maxResults, maxOutputChars, and maxUses", () => {
    const tool = createWebSearchTool({
      maxResults: 6,
      maxOutputChars: 6_000,
      maxUses: 4,
    });

    expect(isServerTool(tool)).toBe(true);
    if (!isServerTool(tool)) {
      throw new Error("Expected server tool");
    }
    expect(tool.config).toEqual({
      type: "openrouter:web_search",
      parameters: {
        engine: "auto",
        maxResults: 6,
        maxCharacters: 1_000,
        maxUses: 4,
      },
    });
  });

  test("clamps maxResults to 1..10, maxCharacters to 300..2000, and maxUses to >= 1", () => {
    const low = createWebSearchTool({
      maxResults: 0,
      maxOutputChars: 100,
      maxUses: 0,
    });
    if (!isServerTool(low)) {
      throw new Error("Expected server tool");
    }
    expect(low.config).toEqual({
      type: "openrouter:web_search",
      parameters: {
        engine: "auto",
        maxResults: 1,
        maxCharacters: 300,
        maxUses: 1,
      },
    });

    const high = createWebSearchTool({
      maxResults: 25,
      maxOutputChars: 50_000,
      maxUses: 3.8,
    });
    if (!isServerTool(high)) {
      throw new Error("Expected server tool");
    }
    expect(high.config).toEqual({
      type: "openrouter:web_search",
      parameters: {
        engine: "auto",
        maxResults: 10,
        maxCharacters: 2_000,
        maxUses: 3,
      },
    });
  });
});
