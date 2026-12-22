import { describe, expect, spyOn, test } from "bun:test";
import {
  type EasyInputMessage,
  markMcp,
  serverTool,
  type Tool,
  tool,
} from "@openrouter/agent";
import { z } from "zod";
import {
  createAgent,
  DEFAULT_MODEL,
  type ModelCallRequest,
  type ModelClient,
} from "./agent.ts";
import type { LogFields, Logger } from "./log.ts";
import {
  PromptPrefixGuard,
  PromptPrefixMutationError,
  type PromptPrefixViolation,
  type PromptPrefixViolationSection,
  parsePromptScope,
  serializeInputMessageForHash,
  serializeToolsForHash,
} from "./prompt-prefix-guard.ts";

function makeUserMessage(text: string): EasyInputMessage {
  return { type: "message", role: "user", content: text };
}

function makeAssistantMessage(text: string): EasyInputMessage {
  return { type: "message", role: "assistant", content: text };
}

function createCapturingLogger(): {
  logger: Logger;
  warnings: Array<{ msg: string; fields: LogFields | undefined }>;
} {
  const warnings: Array<{ msg: string; fields: LogFields | undefined }> = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (msg, fields) => {
      warnings.push({ msg, fields });
    },
    error: () => {},
  };
  return { logger, warnings };
}

describe("parsePromptScope", () => {
  test("parses group and forum topic Telegram cache keys with epoch", () => {
    expect(parsePromptScope("tg:-1001", "tg:-1001:e1")).toEqual({
      threadKey: "-1001",
      epoch: 1,
      scopeKey: "tg:-1001:e1",
    });

    expect(parsePromptScope("tg:-1001:42", "tg:-1001:42:e3")).toEqual({
      threadKey: "-1001:42",
      epoch: 3,
      scopeKey: "tg:-1001:42:e3",
    });
  });

  test("falls back cleanly when promptCacheKey does not match Telegram epoch format", () => {
    expect(parsePromptScope("tg:-1001", "custom:scope")).toEqual({
      threadKey: "-1001",
      epoch: undefined,
      scopeKey: "custom:scope",
    });

    expect(parsePromptScope("", "custom:scope")).toEqual({
      threadKey: "custom:scope",
      epoch: undefined,
      scopeKey: "custom:scope",
    });
  });
});

describe("serializeToolsForHash and serializeInputMessageForHash", () => {
  test("serializes undefined/empty tools as [] and detects tool order, schema, and key-order drift", () => {
    expect(serializeToolsForHash(undefined)).toBe("[]");
    expect(serializeToolsForHash([])).toBe("[]");

    const search = serverTool({
      type: "openrouter:web_search",
      parameters: { engine: "auto", maxResults: 5 },
    });
    const clientA = tool({
      name: "alpha",
      description: "Alpha tool",
      inputSchema: z.object({ query: z.string() }),
      execute: () => "a",
    });
    const clientASameWireDiffExecute = tool({
      name: "alpha",
      description: "Alpha tool",
      inputSchema: z.object({ query: z.string() }),
      execute: () => "different-fn",
    });
    const mcpKeyOrder1 = markMcp(
      tool({
        name: "mcp__srv__lookup",
        description: "Lookup",
        inputSchema: z.object({}).catchall(z.unknown()),
        execute: () => "ok",
      }),
      {
        wireInputSchema: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "number" } },
        },
      },
    );
    const mcpKeyOrder2 = markMcp(
      tool({
        name: "mcp__srv__lookup",
        description: "Lookup",
        inputSchema: z.object({}).catchall(z.unknown()),
        execute: () => "ok",
      }),
      {
        wireInputSchema: {
          type: "object",
          properties: { b: { type: "number" }, a: { type: "string" } },
        },
      },
    );

    expect(serializeToolsForHash([search, clientA])).toBe(
      serializeToolsForHash([search, clientASameWireDiffExecute]),
    );
    expect(serializeToolsForHash([search, clientA])).not.toBe(
      serializeToolsForHash([clientA, search]),
    );
    expect(serializeToolsForHash([mcpKeyOrder1])).not.toBe(
      serializeToolsForHash([mcpKeyOrder2]),
    );

    const strictClientA = {
      ...clientA,
      function: {
        ...clientA.function,
        strict: true,
      },
    } as Tool;
    expect(serializeToolsForHash([clientA])).not.toBe(
      serializeToolsForHash([strictClientA]),
    );
  });

  test("serializes EasyInputMessage preserving exact content parts and key order", () => {
    const textMsg = makeUserMessage("Alice: hello");
    const imageMsg: EasyInputMessage = {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "Alice: look" },
        {
          type: "input_image",
          imageUrl: "data:image/jpeg;base64,AAA",
          detail: "auto",
        },
      ],
    };
    expect(serializeInputMessageForHash(textMsg)).toBe(JSON.stringify(textMsg));
    expect(serializeInputMessageForHash(imageMsg)).toBe(
      JSON.stringify(imageMsg),
    );
  });
});

describe("PromptPrefixGuard", () => {
  test("passes consecutive append-only turns and allows ephemeral tail mutation on prev[prevLen - 1]", () => {
    const guard = new PromptPrefixGuard({ mode: "throw" });
    const baseScope = parsePromptScope("tg:-1001", "tg:-1001:e1");

    const turn1 = guard.checkAndStage({
      ...baseScope,
      instructions: "System prompt",
      input: [makeUserMessage("Alice: turn 1\n\n[Internal guidance]")],
    });
    expect(turn1.violations).toEqual([]);
    turn1.commit();

    // Turn 2 removes the ephemeral guidance from Turn 1's tail (index 0 was prev[prevLen - 1])
    // and appends assistant reply + Turn 2 user message (with its own ephemeral tail guidance).
    const turn2 = guard.checkAndStage({
      ...baseScope,
      instructions: "System prompt",
      input: [
        makeUserMessage("Alice: turn 1"),
        makeAssistantMessage("Reply 1"),
        makeUserMessage("Alice: turn 2\n\n[Internal guidance]"),
      ],
    });
    expect(turn2.violations).toEqual([]);
    turn2.commit();

    // Turn 3 keeps indices 0..1 identical; index 2 was Turn 2's tail so ephemeral suffix removal is allowed.
    const turn3 = guard.checkAndStage({
      ...baseScope,
      instructions: "System prompt",
      input: [
        makeUserMessage("Alice: turn 1"),
        makeAssistantMessage("Reply 1"),
        makeUserMessage("Alice: turn 2"),
        makeAssistantMessage("Reply 2"),
        makeUserMessage("Alice: turn 3"),
      ],
    });
    expect(turn3.violations).toEqual([]);
    turn3.commit();
  });

  test("throws PromptPrefixMutationError in strict mode for instructions, tools, message index, and input_length mutations", () => {
    const observed: Array<readonly PromptPrefixViolation[]> = [];
    const guard = new PromptPrefixGuard({
      mode: "throw",
      onViolation: (v) => observed.push(v),
    });
    const scope = parsePromptScope("tg:-1001", "tg:-1001:e1");
    const toolA = tool({
      name: "tool_a",
      description: "Tool A",
      inputSchema: z.object({ a: z.string() }),
      execute: () => "a",
    });
    const toolB = tool({
      name: "tool_b",
      description: "Tool B",
      inputSchema: z.object({ b: z.string() }),
      execute: () => "b",
    });

    guard
      .checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolA, toolB],
        input: [
          makeUserMessage("u0"),
          makeAssistantMessage("a0"),
          makeUserMessage("u1"),
        ],
      })
      .commit();

    // 1. Instructions mutation
    try {
      guard.checkAndStage({
        ...scope,
        instructions: "System v2",
        tools: [toolA, toolB],
        input: [
          makeUserMessage("u0"),
          makeAssistantMessage("a0"),
          makeUserMessage("u1"),
          makeAssistantMessage("a1"),
          makeUserMessage("u2"),
        ],
      });
      throw new Error("Expected PromptPrefixMutationError");
    } catch (error) {
      expect(error).toBeInstanceOf(PromptPrefixMutationError);
      const err = error as PromptPrefixMutationError;
      expect(err.threadKey).toBe("-1001");
      expect(err.epoch).toBe(1);
      expect(err.message).toContain("thread -1001 (epoch 1): instructions");
      const expectedSections: PromptPrefixViolationSection[] = ["instructions"];
      expect(err.violations.map((v) => v.section)).toEqual(expectedSections);
    }

    // 2. Tools mutation (reordered)
    try {
      guard.checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolB, toolA],
        input: [
          makeUserMessage("u0"),
          makeAssistantMessage("a0"),
          makeUserMessage("u1"),
          makeAssistantMessage("a1"),
          makeUserMessage("u2"),
        ],
      });
      throw new Error("Expected PromptPrefixMutationError");
    } catch (error) {
      expect(error).toBeInstanceOf(PromptPrefixMutationError);
      const err = error as PromptPrefixMutationError;
      expect(err.violations.map((v) => v.section)).toEqual(["tools"]);
    }

    // 3. Prior message mutation in messages[0..prevLen-2]
    try {
      guard.checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolA, toolB],
        input: [
          makeUserMessage("u0-mutated"),
          makeAssistantMessage("a0"),
          makeUserMessage("u1"),
          makeAssistantMessage("a1"),
          makeUserMessage("u2"),
        ],
      });
      throw new Error("Expected PromptPrefixMutationError");
    } catch (error) {
      expect(error).toBeInstanceOf(PromptPrefixMutationError);
      const err = error as PromptPrefixMutationError;
      expect(err.message).toContain("input_message[0]");
      expect(err.violations).toHaveLength(1);
      expect(err.violations[0]?.section).toBe("input_message");
      expect(err.violations[0]?.messageIndex).toBe(0);
    }

    // 4. Input shrinkage below prevLen - 1
    try {
      guard.checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolA, toolB],
        input: [makeUserMessage("u0")],
      });
      throw new Error("Expected PromptPrefixMutationError");
    } catch (error) {
      expect(error).toBeInstanceOf(PromptPrefixMutationError);
      const err = error as PromptPrefixMutationError;
      expect(err.violations.map((v) => v.section)).toEqual(["input_length"]);
      expect(err.violations[0]?.previousMessageCount).toBe(3);
      expect(err.violations[0]?.currentMessageCount).toBe(1);
    }

    expect(observed).toHaveLength(4);
  });

  test("emits structured warning in warn mode and resets cleanly on epoch bump, snapshot/restore, clearThread, and LRU eviction", () => {
    const { logger, warnings } = createCapturingLogger();
    const guard = new PromptPrefixGuard({
      mode: "warn",
      logger,
      maxThreads: 2,
    });
    const scopeE1 = parsePromptScope("tg:-1001:7", "tg:-1001:7:e1");
    const scopeE2 = parsePromptScope("tg:-1001:7", "tg:-1001:7:e2");

    const beforeFirst = guard.snapshotThread(scopeE1.threadKey);
    expect(beforeFirst).toBeUndefined();

    guard
      .checkAndStage({
        ...scopeE1,
        instructions: "Prompt v1",
        input: [
          makeUserMessage("u0"),
          makeAssistantMessage("a0"),
          makeUserMessage("u1"),
        ],
      })
      .commit();

    const snap = guard.snapshotThread(scopeE1.threadKey);
    expect(snap).toBeDefined();

    // Mutate in warn mode -> logs warning instead of throwing
    const warnResult = guard.checkAndStage({
      ...scopeE1,
      instructions: "Prompt v2",
      input: [
        makeUserMessage("u0-changed"),
        makeAssistantMessage("a0"),
        makeUserMessage("u1"),
      ],
    });
    expect(warnResult.violations).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("prompt_prefix_mutated");
    expect(warnings[0]?.fields?.sections).toEqual([
      "instructions",
      "input_message",
    ]);
    expect(warnings[0]?.fields?.messageIndices).toEqual([0]);

    // Roll back to pre-turn snapshot -> clean baseline restored
    guard.restoreThread(scopeE1.threadKey, snap);
    const cleanAfterRestore = guard.checkAndStage({
      ...scopeE1,
      instructions: "Prompt v1",
      input: [
        makeUserMessage("u0"),
        makeAssistantMessage("a0"),
        makeUserMessage("u1"),
        makeAssistantMessage("a1"),
        makeUserMessage("u2"),
      ],
    });
    expect(cleanAfterRestore.violations).toEqual([]);
    cleanAfterRestore.commit();

    // Epoch bump resets baseline with zero warnings
    const e2Result = guard.checkAndStage({
      ...scopeE2,
      instructions: "Completely new instructions",
      input: [makeUserMessage("Compacted memory + new turn")],
    });
    expect(e2Result.violations).toEqual([]);
    e2Result.commit();
    expect(warnings).toHaveLength(1);

    // LRU eviction with maxThreads = 2
    guard
      .checkAndStage({
        ...parsePromptScope("tg:-2002", "tg:-2002:e1"),
        instructions: "A",
        input: [makeUserMessage("m")],
      })
      .commit();
    guard
      .checkAndStage({
        ...parsePromptScope("tg:-3003", "tg:-3003:e1"),
        instructions: "B",
        input: [makeUserMessage("m")],
      })
      .commit();
    expect(guard.snapshotThread(scopeE2.threadKey)).toBeUndefined();
    expect(guard.snapshotThread("-2002")).toBeDefined();
    expect(guard.snapshotThread("-3003")).toBeDefined();

    guard.clearThread("-2002");
    expect(guard.snapshotThread("-2002")).toBeUndefined();
    guard.restoreThread("-3003", undefined);
    expect(guard.snapshotThread("-3003")).toBeUndefined();
  });

  test("falls back to console.warn when warn mode has no logger", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const guard = new PromptPrefixGuard({ mode: "warn" });
      const scope = parsePromptScope("tg:-555", "tg:-555:e1");
      guard
        .checkAndStage({
          ...scope,
          instructions: "v1",
          input: [makeUserMessage("a")],
        })
        .commit();
      guard.checkAndStage({
        ...scope,
        instructions: "v2",
        input: [makeUserMessage("a")],
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toBe("prompt_prefix_mutated");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("createAgent PromptPrefixGuard integration", () => {
  test("throws before invoking callModel in strict mode, logs and continues in warn mode", async () => {
    let callCount = 0;
    const client: ModelClient = {
      callModel: () => {
        callCount += 1;
        return { getText: async () => `reply-${callCount}` };
      },
    };

    const strictGuard = new PromptPrefixGuard({ mode: "throw" });
    const strictAgent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        prefixGuard: strictGuard,
      },
      client,
    );

    await strictAgent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      messages: [
        { role: "user", content: "u0" },
        { role: "assistant", content: "a0" },
        { role: "user", content: "u1" },
      ],
    });
    expect(callCount).toBe(1);

    await expect(
      strictAgent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [
          { role: "user", content: "u0-mutated" },
          { role: "assistant", content: "a0" },
          { role: "user", content: "u1" },
          { role: "assistant", content: "a1" },
          { role: "user", content: "u2" },
        ],
      }),
    ).rejects.toBeInstanceOf(PromptPrefixMutationError);
    // Must not dispatch to OpenRouter when strict guard rejects the mutated prefix
    expect(callCount).toBe(1);

    // Warn mode logs warning and still dispatches reply
    const { logger, warnings } = createCapturingLogger();
    const warnGuard = new PromptPrefixGuard({ mode: "warn", logger });
    const warnAgent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        prefixGuard: warnGuard,
        logger,
      },
      client,
    );

    await warnAgent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: [
        { role: "user", content: "u0" },
        { role: "assistant", content: "a0" },
        { role: "user", content: "u1" },
      ],
    });
    const reply = await warnAgent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: [
        { role: "user", content: "u0-mutated" },
        { role: "assistant", content: "a0" },
        { role: "user", content: "u1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "u2" },
      ],
    });
    expect(reply).toBe("reply-3");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("prompt_prefix_mutated");
  });

  test("does not commit baseline on thrown error or empty response, and handles 429 retries and degraded fallbacks cleanly", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const captured: ModelCallRequest[] = [];
      let mode:
        | "throw"
        | "empty"
        | "rate_limit_once"
        | "vision_reject_once"
        | "tools_reject_once"
        | "ok" = "throw";
      let callsInAttempt = 0;

      const client: ModelClient = {
        callModel: (request) => {
          captured.push(request);
          callsInAttempt += 1;
          if (mode === "throw") {
            return {
              getText: async () => {
                throw new Error("upstream 500");
              },
            };
          }
          if (mode === "empty") {
            return { getText: async () => "   " };
          }
          if (mode === "rate_limit_once" && callsInAttempt === 1) {
            return {
              getText: async () => {
                const err = new Error("rate limited") as Error & {
                  statusCode: number;
                };
                err.statusCode = 429;
                throw err;
              },
            };
          }
          if (mode === "vision_reject_once" && callsInAttempt === 1) {
            return {
              getText: async () => {
                const err = new Error("vision unsupported") as Error & {
                  statusCode: number;
                };
                err.statusCode = 400;
                throw err;
              },
            };
          }
          if (mode === "tools_reject_once" && callsInAttempt === 1) {
            return {
              getText: async () => {
                const err = new Error("tools unsupported") as Error & {
                  statusCode: number;
                };
                err.statusCode = 422;
                throw err;
              },
            };
          }
          return { getText: async () => "ok" };
        },
      };

      const dummyTool: Tool = tool({
        name: "ping",
        description: "Ping",
        inputSchema: z.object({}),
        execute: () => "pong",
      });
      const guard = new PromptPrefixGuard({ mode: "throw" });
      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          prefixGuard: guard,
          sleep: async () => {},
          toolRegistry: {
            resolveForReply: async () => ({
              tools: [dummyTool],
              maxSteps: 2,
              timeoutMs: 5_000,
              builtinCount: 1,
              mcpToolCount: 0,
              capabilities: {
                webSearch: false,
                urlFetch: false,
                reminders: false,
                mcp: false,
              },
            }),
            testMcpServer: async () => null,
          },
        },
        client,
      );

      // 1. Thrown error must not commit baseline
      mode = "throw";
      callsInAttempt = 0;
      await expect(
        agent.reply({
          sessionId: "tg:-1001",
          cacheKey: "tg:-1001:e1",
          messages: [{ role: "user", content: "initial-failed" }],
        }),
      ).rejects.toThrow("upstream 500");
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 2. Empty response must not commit baseline
      mode = "empty";
      callsInAttempt = 0;
      const emptyAnswer = await agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [{ role: "user", content: "initial-empty" }],
      });
      expect(emptyAnswer).toBe("");
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 3. Degraded vision fallback must not commit degraded baseline or false-positive
      mode = "vision_reject_once";
      callsInAttempt = 0;
      const visionFallback = await agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: photo" },
              {
                type: "image",
                imageUrl: "data:image/jpeg;base64,AAA",
                detail: "auto",
              },
            ],
          },
        ],
      });
      expect(visionFallback).toBe("ok");
      expect(callsInAttempt).toBe(2);
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 4. Degraded tools fallback must not commit degraded baseline or false-positive
      mode = "tools_reject_once";
      callsInAttempt = 0;
      const toolsFallback = await agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [{ role: "user", content: "Alice: with tools" }],
        toolContext: {
          threadKey: "-1001",
          chatId: -1001,
          topicId: null,
        },
      });
      expect(toolsFallback).toBe("ok");
      expect(callsInAttempt).toBe(2);
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 5. 429 retry does NOT false-positive and DOES commit baseline when succeeding cleanly
      mode = "rate_limit_once";
      callsInAttempt = 0;
      const retried = await agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [{ role: "user", content: "Alice: clean turn 1" }],
      });
      expect(retried).toBe("ok");
      expect(callsInAttempt).toBe(2);
      expect(guard.snapshotThread("-1001")).toBeDefined();

      // 6. Epoch reset clears baseline cleanly
      mode = "ok";
      callsInAttempt = 0;
      const nextEpoch = await agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e2",
        messages: [{ role: "user", content: "Compacted epoch 2" }],
      });
      expect(nextEpoch).toBe("ok");
      expect(guard.snapshotThread("-1001")?.epoch).toBe(2);
      expect(captured.length).toBeGreaterThanOrEqual(8);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
