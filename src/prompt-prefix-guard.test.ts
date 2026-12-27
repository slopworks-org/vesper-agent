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
  parsePromptScope,
  serializeInputMessageForHash,
  serializeToolsForHash,
} from "./prompt-prefix-guard.ts";

const userMsg = (text: string): EasyInputMessage => ({
  type: "message",
  role: "user",
  content: text,
});

const asstMsg = (text: string): EasyInputMessage => ({
  type: "message",
  role: "assistant",
  content: text,
});

const makeSimpleTool = (name: string, field: string, ret = field) =>
  tool({
    name,
    description: `Tool ${name}`,
    inputSchema: z.object({ [field]: z.string() }),
    execute: () => ret,
  });

const makeMcp = (properties: Record<string, unknown>) =>
  markMcp(
    tool({
      name: "mcp__srv__lookup",
      description: "Lookup",
      inputSchema: z.object({}).catchall(z.unknown()),
      execute: () => "ok",
    }),
    { wireInputSchema: { type: "object", properties } },
  );

function createCapturingLogger() {
  const warnings: Array<{ msg: string; fields: LogFields | undefined }> = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (msg, fields) => warnings.push({ msg, fields }),
    error: () => {},
  };
  return { logger, warnings };
}

function catchMutationError(fn: () => void): PromptPrefixMutationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PromptPrefixMutationError);
    return error as PromptPrefixMutationError;
  }
  throw new Error("Expected PromptPrefixMutationError");
}

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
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
    const clientA = makeSimpleTool("alpha", "query", "a");
    const clientASameWire = makeSimpleTool("alpha", "query", "different-fn");

    const mcpKeyOrder1 = makeMcp({
      a: { type: "string" },
      b: { type: "number" },
    });
    const mcpKeyOrder2 = makeMcp({
      b: { type: "number" },
      a: { type: "string" },
    });

    expect(serializeToolsForHash([search, clientA])).toBe(
      serializeToolsForHash([search, clientASameWire]),
    );
    expect(serializeToolsForHash([search, clientA])).not.toBe(
      serializeToolsForHash([clientA, search]),
    );
    expect(serializeToolsForHash([mcpKeyOrder1])).not.toBe(
      serializeToolsForHash([mcpKeyOrder2]),
    );

    const strictClientA = {
      ...clientA,
      function: { ...clientA.function, strict: true },
    } as Tool;
    expect(serializeToolsForHash([clientA])).not.toBe(
      serializeToolsForHash([strictClientA]),
    );
  });

  test("serializes EasyInputMessage preserving exact content parts and key order", () => {
    const textMsg = userMsg("Alice: hello");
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
    const scope = parsePromptScope("tg:-1001", "tg:-1001:e1");

    const turns: EasyInputMessage[][] = [
      [userMsg("Alice: turn 1\n\n[Internal guidance]")],
      [
        userMsg("Alice: turn 1"),
        asstMsg("Reply 1"),
        userMsg("Alice: turn 2\n\n[Internal guidance]"),
      ],
      [
        userMsg("Alice: turn 1"),
        asstMsg("Reply 1"),
        userMsg("Alice: turn 2"),
        asstMsg("Reply 2"),
        userMsg("Alice: turn 3"),
      ],
    ];

    for (const input of turns) {
      const staged = guard.checkAndStage({
        ...scope,
        instructions: "System prompt",
        input,
      });
      expect(staged.violations).toEqual([]);
      staged.commit();
    }
  });

  test("throws PromptPrefixMutationError in strict mode for instructions, tools, message index, and input_length mutations", () => {
    const observed: Array<readonly PromptPrefixViolation[]> = [];
    const guard = new PromptPrefixGuard({
      mode: "throw",
      onViolation: (v) => observed.push(v),
    });
    const scope = parsePromptScope("tg:-1001", "tg:-1001:e1");
    const toolA = makeSimpleTool("tool_a", "a");
    const toolB = makeSimpleTool("tool_b", "b");
    const baseInput = [userMsg("u0"), asstMsg("a0"), userMsg("u1")];
    const extendedInput = [...baseInput, asstMsg("a1"), userMsg("u2")];

    guard
      .checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolA, toolB],
        input: baseInput,
      })
      .commit();

    const instErr = catchMutationError(() =>
      guard.checkAndStage({
        ...scope,
        instructions: "System v2",
        tools: [toolA, toolB],
        input: extendedInput,
      }),
    );
    expect(instErr.threadKey).toBe("-1001");
    expect(instErr.epoch).toBe(1);
    expect(instErr.message).toContain("thread -1001 (epoch 1): instructions");
    expect(instErr.violations.map((v) => v.section)).toEqual(["instructions"]);

    const toolsErr = catchMutationError(() =>
      guard.checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolB, toolA],
        input: extendedInput,
      }),
    );
    expect(toolsErr.violations.map((v) => v.section)).toEqual(["tools"]);

    const msgErr = catchMutationError(() =>
      guard.checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolA, toolB],
        input: [
          userMsg("u0-mutated"),
          asstMsg("a0"),
          userMsg("u1"),
          asstMsg("a1"),
          userMsg("u2"),
        ],
      }),
    );
    expect(msgErr.message).toContain("input_message[0]");
    expect(msgErr.violations).toHaveLength(1);
    expect(msgErr.violations[0]?.section).toBe("input_message");
    expect(msgErr.violations[0]?.messageIndex).toBe(0);

    const lenErr = catchMutationError(() =>
      guard.checkAndStage({
        ...scope,
        instructions: "System v1",
        tools: [toolA, toolB],
        input: [userMsg("u0")],
      }),
    );
    expect(lenErr.violations.map((v) => v.section)).toEqual(["input_length"]);
    expect(lenErr.violations[0]?.previousMessageCount).toBe(3);
    expect(lenErr.violations[0]?.currentMessageCount).toBe(1);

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

    expect(guard.snapshotThread(scopeE1.threadKey)).toBeUndefined();

    guard
      .checkAndStage({
        ...scopeE1,
        instructions: "Prompt v1",
        input: [userMsg("u0"), asstMsg("a0"), userMsg("u1")],
      })
      .commit();

    const snap = guard.snapshotThread(scopeE1.threadKey);
    expect(snap).toBeDefined();

    // Mutate in warn mode -> logs warning instead of throwing
    const warnResult = guard.checkAndStage({
      ...scopeE1,
      instructions: "Prompt v2",
      input: [userMsg("u0-changed"), asstMsg("a0"), userMsg("u1")],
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
        userMsg("u0"),
        asstMsg("a0"),
        userMsg("u1"),
        asstMsg("a1"),
        userMsg("u2"),
      ],
    });
    expect(cleanAfterRestore.violations).toEqual([]);
    cleanAfterRestore.commit();

    // Epoch bump resets baseline with zero warnings
    const e2Result = guard.checkAndStage({
      ...scopeE2,
      instructions: "Completely new instructions",
      input: [userMsg("Compacted memory + new turn")],
    });
    expect(e2Result.violations).toEqual([]);
    e2Result.commit();
    expect(warnings).toHaveLength(1);

    // LRU eviction with maxThreads = 2
    for (const [id, instructions] of [
      ["-2002", "A"],
      ["-3003", "B"],
    ] as const) {
      guard
        .checkAndStage({
          ...parsePromptScope(`tg:${id}`, `tg:${id}:e1`),
          instructions,
          input: [userMsg("m")],
        })
        .commit();
    }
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
        .checkAndStage({ ...scope, instructions: "v1", input: [userMsg("a")] })
        .commit();
      guard.checkAndStage({
        ...scope,
        instructions: "v2",
        input: [userMsg("a")],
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

    const baseMessages = [
      { role: "user" as const, content: "u0" },
      { role: "assistant" as const, content: "a0" },
      { role: "user" as const, content: "u1" },
    ];
    const mutatedMessages = [
      { role: "user" as const, content: "u0-mutated" },
      { role: "assistant" as const, content: "a0" },
      { role: "user" as const, content: "u1" },
      { role: "assistant" as const, content: "a1" },
      { role: "user" as const, content: "u2" },
    ];

    const strictAgent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        prefixGuard: new PromptPrefixGuard({ mode: "throw" }),
      },
      client,
    );

    await strictAgent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      messages: baseMessages,
    });
    expect(callCount).toBe(1);

    await expect(
      strictAgent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: mutatedMessages,
      }),
    ).rejects.toBeInstanceOf(PromptPrefixMutationError);
    expect(callCount).toBe(1);

    const { logger, warnings } = createCapturingLogger();
    const warnAgent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        prefixGuard: new PromptPrefixGuard({ mode: "warn", logger }),
        logger,
      },
      client,
    );

    await warnAgent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: baseMessages,
    });
    const reply = await warnAgent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: mutatedMessages,
    });
    expect(reply).toBe("reply-3");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("prompt_prefix_mutated");
  });

  test("does not commit baseline on thrown error or empty response, and handles 429 retries and degraded fallbacks cleanly", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const captured: ModelCallRequest[] = [];
      type AttemptMode =
        | "throw"
        | "empty"
        | "rate_limit_once"
        | "vision_reject_once"
        | "tools_reject_once"
        | "ok";
      let mode: AttemptMode = "throw";
      let callsInAttempt = 0;

      const failOnceErrors: Partial<Record<AttemptMode, Error>> = {
        rate_limit_once: httpError("rate limited", 429),
        vision_reject_once: httpError("vision unsupported", 400),
        tools_reject_once: httpError("tools unsupported", 422),
      };

      const client: ModelClient = {
        callModel: (request) => {
          captured.push(request);
          callsInAttempt += 1;
          return {
            getText: async () => {
              if (mode === "throw") {
                throw new Error("upstream 500");
              }
              if (mode === "empty") {
                return "   ";
              }
              const err =
                callsInAttempt === 1 ? failOnceErrors[mode] : undefined;
              if (err) {
                throw err;
              }
              return "ok";
            },
          };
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

      const base = { sessionId: "tg:-1001", cacheKey: "tg:-1001:e1" };

      // 1. Thrown error must not commit baseline
      mode = "throw";
      callsInAttempt = 0;
      await expect(
        agent.reply({
          ...base,
          messages: [{ role: "user", content: "initial-failed" }],
        }),
      ).rejects.toThrow("upstream 500");
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 2. Empty response must not commit baseline
      mode = "empty";
      callsInAttempt = 0;
      expect(
        await agent.reply({
          ...base,
          messages: [{ role: "user", content: "initial-empty" }],
        }),
      ).toBe("");
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 3. Degraded vision fallback must not commit degraded baseline
      mode = "vision_reject_once";
      callsInAttempt = 0;
      expect(
        await agent.reply({
          ...base,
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
        }),
      ).toBe("ok");
      expect(callsInAttempt).toBe(2);
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 4. Degraded tools fallback must not commit degraded baseline
      mode = "tools_reject_once";
      callsInAttempt = 0;
      expect(
        await agent.reply({
          ...base,
          messages: [{ role: "user", content: "Alice: with tools" }],
          toolContext: { threadKey: "-1001", chatId: -1001, topicId: null },
        }),
      ).toBe("ok");
      expect(callsInAttempt).toBe(2);
      expect(guard.snapshotThread("-1001")).toBeUndefined();

      // 5. 429 retry does NOT false-positive and DOES commit baseline when succeeding cleanly
      mode = "rate_limit_once";
      callsInAttempt = 0;
      expect(
        await agent.reply({
          ...base,
          messages: [{ role: "user", content: "Alice: clean turn 1" }],
        }),
      ).toBe("ok");
      expect(callsInAttempt).toBe(2);
      expect(guard.snapshotThread("-1001")).toBeDefined();

      // 6. Epoch reset clears baseline cleanly
      mode = "ok";
      callsInAttempt = 0;
      expect(
        await agent.reply({
          sessionId: "tg:-1001",
          cacheKey: "tg:-1001:e2",
          messages: [{ role: "user", content: "Compacted epoch 2" }],
        }),
      ).toBe("ok");
      expect(guard.snapshotThread("-1001")?.epoch).toBe(2);
      expect(captured.length).toBeGreaterThanOrEqual(8);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
