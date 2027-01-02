import {
  executeNextTurnParamsFunctions,
  OpenRouter,
  type Tool,
  tool,
} from "@openrouter/agent";
import { describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import {
  type AgentImageDetail,
  type AgentReplyRequest,
  createAgent,
  DEFAULT_MODEL,
  getCoreSystemInstructions,
  getGuestCoreSystemInstructions,
  type ModelCallRequest,
  type ModelCallResult,
  type ModelClient,
  type SummaryMode,
} from "./agent.ts";
import { isProactiveSkipResponse } from "./proactive-live.ts";
import { PromptPrefixGuard } from "./prompt-prefix-guard.ts";
import type { AgentReplyTelemetry } from "./reply-telemetry.ts";
import type {
  ResolvedToolSet,
  ToolExecutionContext,
  ToolRegistry,
} from "./tools/registry.ts";

function httpError(
  statusCode: number,
  message: string,
  extra?: {
    headers?: Headers;
    rawResponse?: { headers: Record<string, string> };
  },
): Error & {
  statusCode: number;
  headers?: Headers;
  rawResponse?: { headers: Record<string, string> };
} {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

async function withSilencedWarn<T>(
  fn: (warnSpy: ReturnType<typeof spyOn<typeof console, "warn">>) => Promise<T>,
): Promise<T> {
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await fn(warnSpy);
  } finally {
    warnSpy.mockRestore();
  }
}

function makeAgent(
  client: ModelClient,
  overrides: Partial<Parameters<typeof createAgent>[0]> = {},
) {
  return createAgent(
    { apiKey: "test-key", model: DEFAULT_MODEL, ...overrides },
    client,
  );
}

function makeSdkAgent(
  overrides: Partial<Parameters<typeof createAgent>[0]> = {},
  disableSdkRetry = false,
) {
  return makeAgent(
    new OpenRouter({
      apiKey: "test-key",
      ...(disableSdkRetry ? { retryConfig: { strategy: "none" } } : {}),
    }),
    overrides,
  );
}

function summarizeReq(
  threadKey: string,
  content: string,
  overrides: Partial<
    Parameters<ReturnType<typeof createAgent>["summarize"]>[0]
  > = {},
) {
  return {
    mode: "episode" as SummaryMode,
    threadKey,
    content,
    targetChars: 200,
    ...overrides,
  };
}

function mockModelClient(
  handler: (request: ModelCallRequest, attempt: number) => ModelCallResult,
): { requests: ModelCallRequest[]; client: ModelClient } {
  const requests: ModelCallRequest[] = [];
  let attempt = 0;
  return {
    requests,
    client: {
      callModel(request) {
        requests.push(request);
        attempt += 1;
        return handler(request, attempt);
      },
    },
  };
}

function mockTextClient(
  handler: (
    request: ModelCallRequest,
    attempt: number,
  ) => string | Promise<string>,
): { requests: ModelCallRequest[]; client: ModelClient } {
  return mockModelClient((request, attempt) => ({
    async getText() {
      return await handler(request, attempt);
    },
  }));
}

function replyReq(
  messages: AgentReplyRequest["messages"] | string,
  overrides: Partial<Omit<AgentReplyRequest, "messages">> = {},
): AgentReplyRequest {
  const sessionId = overrides.sessionId ?? "tg:-1001";
  return {
    sessionId,
    cacheKey: overrides.cacheKey ?? `${sessionId}:e1`,
    messages:
      typeof messages === "string"
        ? [{ role: "user", content: messages }]
        : messages,
    ...overrides,
  };
}

function imageMessage(
  text: string,
  imageUrl = "data:image/png;base64,AAA",
  detail?: AgentImageDetail,
): AgentReplyRequest["messages"] {
  return [
    {
      role: "user",
      content: [
        { type: "text", text },
        {
          type: "image",
          imageUrl,
          ...(detail !== undefined ? { detail } : {}),
        },
      ],
    },
  ];
}

function jsonErrorResponse(
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify({ error: { message, code: status } }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

async function readRequestJson(
  input: RequestInfo | URL,
): Promise<{ req: Request; body: Record<string, unknown> }> {
  const req = input instanceof Request ? input : new Request(input);
  const body = JSON.parse(await req.text()) as Record<string, unknown>;
  return { req, body };
}

function buildOpenResponsesPayload(options: {
  id: string;
  model: string;
  status: "in_progress" | "completed" | "failed";
  text?: string;
  error?: { code: string; message: string } | null;
}) {
  return {
    id: options.id,
    object: "response",
    created_at: 1_700_000_000,
    completed_at: options.status === "completed" ? 1_700_000_001 : null,
    model: options.model,
    status: options.status,
    error: options.error ?? null,
    incomplete_details: null,
    instructions: null,
    metadata: null,
    output:
      options.text !== undefined
        ? [
            {
              id: "msg_1",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                { type: "output_text", text: options.text, annotations: [] },
              ],
            },
          ]
        : [],
    parallel_tool_calls: false,
    temperature: null,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    tool_choice: "auto",
    tools: [],
  };
}

function encodeSseEvent(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

function createChunkedSseResponse(
  chunks: Array<{ delayMs?: number; bytes: Uint8Array }>,
  options?: {
    signal?: AbortSignal | undefined;
    keepOpen?: boolean | undefined;
  },
): Response {
  let cancelled = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const cleanupTimers = (): void => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = (): void => {
        cancelled = true;
        cleanupTimers();
        try {
          controller.error(
            options?.signal?.reason ??
              new DOMException("Aborted", "AbortError"),
          );
        } catch {
          // Stream may already be closed/errored.
        }
      };

      if (options?.signal?.aborted) {
        onAbort();
        return;
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      void (async () => {
        try {
          for (const chunk of chunks) {
            if (cancelled) {
              return;
            }
            if (chunk.delayMs && chunk.delayMs > 0) {
              await new Promise<void>((resolve) => {
                const t = setTimeout(() => {
                  timers.delete(t);
                  resolve();
                }, chunk.delayMs);
                timers.add(t);
              });
            }
            if (cancelled) {
              return;
            }
            controller.enqueue(chunk.bytes);
          }
          if (!cancelled && !options?.keepOpen) {
            options?.signal?.removeEventListener("abort", onAbort);
            controller.close();
          }
        } catch {
          // Ignore errors after cancellation.
        }
      })();
    },
    cancel() {
      cancelled = true;
      cleanupTimers();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function createTextSseResponse(options: {
  id?: string;
  model?: string;
  text: string;
  deltas?: string[];
  reasoningDelta?: string;
  delayMs?: number;
  signal?: AbortSignal;
}): Response {
  const id = options.id ?? "resp_1";
  const model = options.model ?? DEFAULT_MODEL;
  const delayMs = options.delayMs;
  const deltas = options.deltas ?? [options.text];
  const outputIndex = options.reasoningDelta ? 1 : 0;
  let seq = 0;

  const chunks: Array<{ delayMs?: number; bytes: Uint8Array }> = [
    {
      bytes: encodeSseEvent("response.created", {
        type: "response.created",
        sequence_number: seq++,
        response: buildOpenResponsesPayload({
          id,
          model,
          status: "in_progress",
        }),
      }),
    },
  ];
  if (options.reasoningDelta) {
    chunks.push({
      ...(delayMs ? { delayMs } : {}),
      bytes: encodeSseEvent("response.reasoning_text.delta", {
        type: "response.reasoning_text.delta",
        sequence_number: seq++,
        item_id: "rs_1",
        output_index: 0,
        content_index: 0,
        delta: options.reasoningDelta,
      }),
    });
  }
  for (const delta of deltas) {
    chunks.push({
      ...(delayMs ? { delayMs } : {}),
      bytes: encodeSseEvent("response.output_text.delta", {
        type: "response.output_text.delta",
        sequence_number: seq++,
        item_id: "msg_1",
        output_index: outputIndex,
        content_index: 0,
        delta,
        logprobs: [],
      }),
    });
  }
  chunks.push({
    ...(delayMs ? { delayMs } : {}),
    bytes: encodeSseEvent("response.completed", {
      type: "response.completed",
      sequence_number: seq++,
      response: buildOpenResponsesPayload({
        id,
        model,
        status: "completed",
        text: options.text,
      }),
    }),
  });

  return createChunkedSseResponse(chunks, { signal: options.signal });
}

function createFailedSseResponse(options: {
  id?: string;
  model?: string;
  code: string;
  message: string;
  eventType?: "response.failed" | "error";
  partialDelta?: string;
  includeCreated?: boolean;
  signal?: AbortSignal;
  keepOpen?: boolean;
}): Response {
  const id = options.id ?? "resp_fail";
  const model = options.model ?? DEFAULT_MODEL;
  let seq = 0;
  const chunks: Array<{ delayMs?: number; bytes: Uint8Array }> = [];

  if (options.includeCreated !== false) {
    chunks.push({
      bytes: encodeSseEvent("response.created", {
        type: "response.created",
        sequence_number: seq++,
        response: buildOpenResponsesPayload({
          id,
          model,
          status: "in_progress",
        }),
      }),
    });
  }
  if (options.partialDelta) {
    chunks.push({
      bytes: encodeSseEvent("response.output_text.delta", {
        type: "response.output_text.delta",
        sequence_number: seq++,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: options.partialDelta,
        logprobs: [],
      }),
    });
  }
  if (options.eventType === "error") {
    chunks.push({
      bytes: encodeSseEvent("error", {
        type: "error",
        code: options.code,
        message: options.message,
        param: null,
        sequence_number: seq++,
      }),
    });
  } else {
    chunks.push({
      bytes: encodeSseEvent("response.failed", {
        type: "response.failed",
        sequence_number: seq++,
        response: buildOpenResponsesPayload({
          id,
          model,
          status: "failed",
          error: { code: options.code, message: options.message },
        }),
      }),
    });
  }

  return createChunkedSseResponse(chunks, {
    signal: options.signal,
    keepOpen: options.keepOpen,
  });
}

async function withMockFetch<T>(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const mocked = Object.assign(impl, {
    preconnect: globalThis.fetch.preconnect,
  });
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    mocked as typeof globalThis.fetch,
  );
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

function createDummyTool(name = "echo_tool"): Tool {
  return tool({
    name,
    description: "Echoes text.",
    inputSchema: z.object({ text: z.string() }),
    execute: async ({ text }) => ({ echoed: text }),
  });
}

function createSampleToolContext(
  overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return {
    threadKey: "-1001",
    chatId: -1001,
    topicId: null,
    messageId: 42,
    senderId: 101,
    senderName: "Alice",
    isOwner: false,
    ...overrides,
  };
}

function makeToolRegistry(
  tools: Tool[],
  overrides: Omit<Partial<ResolvedToolSet>, "capabilities"> & {
    capabilities?: Partial<ResolvedToolSet["capabilities"]>;
  } = {},
  hooks?: {
    onResolve?: (
      context: ToolExecutionContext,
      options?: { onSideEffect?: (() => void) | undefined },
    ) => void;
  },
): ToolRegistry {
  const { capabilities, ...rest } = overrides;
  return {
    async resolveForReply(context, options): Promise<ResolvedToolSet> {
      hooks?.onResolve?.(context, options);
      return {
        tools,
        maxSteps: 5,
        timeoutMs: 15_000,
        builtinCount: tools.length,
        mcpToolCount: 0,
        ...rest,
        capabilities: {
          webSearch: false,
          urlFetch: false,
          reminders: false,
          mcp: false,
          ...capabilities,
        },
      };
    },
    async testMcpServer() {
      return null;
    },
  };
}

describe("createAgent", () => {
  test("calls OpenRouter model with static instructions, cache parameters, and EasyInputMessage array", async () => {
    const { requests, client } = mockTextClient(
      () => "  Привет! Всё отлично.  \n",
    );
    const agent = makeAgent(client);

    const answer = await agent.reply(
      replyReq("Андрей: Привет\nБорис: Прив, @vesper_bot", {
        botUsername: "vesper_bot",
      }),
    );

    expect(answer).toBe("Привет! Всё отлично.");
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.model).toBe(DEFAULT_MODEL);
    expect(req.sessionId).toBe("tg:-1001");
    expect(req.promptCacheKey).toBe("tg:-1001:e1");
    expect(req.cacheControl).toEqual({ type: "ephemeral" });
    expect(req.instructions).toContain("@vesper_bot");
    expect(req.instructions).toContain("Name: text");
    expect(req.instructions).toContain("[Conversation memory ...]");
    expect(req.instructions).toContain("Never prefix your reply");
    expect(req.input).toEqual([
      {
        type: "message",
        role: "user",
        content: "Андрей: Привет\nБорис: Прив, @vesper_bot",
      },
    ]);
  });

  test("keeps instructions deterministic across turns and maps multi-turn messages", async () => {
    const { requests, client } = mockTextClient(() => "42");
    const agent = makeAgent(client);

    await agent.reply(
      replyReq("Alice: First question", { sessionId: "tg:-1002" }),
    );
    await agent.reply(
      replyReq(
        [
          { role: "user", content: "Alice: First question" },
          { role: "assistant", content: "42" },
          { role: "user", content: "Bob: Second question" },
        ],
        { sessionId: "tg:-1002" },
      ),
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]!.instructions).toBe(requests[1]!.instructions);
    expect(requests[0]!.instructions).not.toContain("@");
    expect(requests[1]!.input).toEqual([
      { type: "message", role: "user", content: "Alice: First question" },
      { type: "message", role: "assistant", content: "42" },
      { type: "message", role: "user", content: "Bob: Second question" },
    ]);
  });

  test("summarizes in episode and archive modes with static instructions and compactionModel override", async () => {
    const { requests, client } = mockTextClient(
      (_req, n) => `  - summary #${n}  \n`,
    );
    const agent = makeAgent(client, {
      compactionModel: "google/gemini-2.5-flash-lite",
    });

    const episode1 = await agent.summarize(
      summarizeReq("-1001", "Alice: Let's meet at 5pm.\nBob: Sounds good.", {
        targetChars: 400,
      }),
    );
    const episode2 = await agent.summarize(
      summarizeReq("-1002", "Cara: Deploy done."),
    );
    const archive = await agent.summarize(
      summarizeReq("-1001", "(Episode 1)\n- Met at 5pm.", {
        mode: "archive",
        targetChars: 800,
      }),
    );

    expect(episode1).toBe("- summary #1");
    expect(episode2).toBe("- summary #2");
    expect(archive).toBe("- summary #3");

    expect(requests).toHaveLength(3);
    expect(requests[0]!.model).toBe("google/gemini-2.5-flash-lite");
    expect(requests[0]!.sessionId).toBe("tg:-1001:compact");
    expect(requests[0]!.promptCacheKey).toBe("tg:compact:episode");
    expect(requests[0]!.cacheControl).toEqual({ type: "ephemeral" });
    expect(requests[0]!.reasoning).toEqual({ enabled: false });
    expect(requests[0]!.input).toEqual([
      {
        type: "message",
        role: "user",
        content:
          "Target length: at most ~400 characters.\n\nAlice: Let's meet at 5pm.\nBob: Sounds good.",
      },
    ]);

    // Static instructions per mode across different threads for cache hits
    expect(requests[0]!.instructions).toBe(requests[1]!.instructions);
    expect(requests[0]!.instructions).toContain("episodic summary");

    expect(requests[2]!.model).toBe("google/gemini-2.5-flash-lite");
    expect(requests[2]!.sessionId).toBe("tg:-1001:compact");
    expect(requests[2]!.promptCacheKey).toBe("tg:compact:archive");
    expect(requests[2]!.cacheControl).toEqual({ type: "ephemeral" });
    expect(requests[2]!.reasoning).toEqual({ enabled: false });
    expect(requests[2]!.instructions).not.toBe(requests[0]!.instructions);
    expect(requests[2]!.instructions).toContain("long-term background summary");
    expect(requests[2]!.input).toEqual([
      {
        type: "message",
        role: "user",
        content:
          "Target length: at most ~800 characters.\n\n(Episode 1)\n- Met at 5pm.",
      },
    ]);

    // Falls back to main model when compactionModel is omitted
    const defaultAgent = makeAgent(client, { model: "custom/main-model" });
    await defaultAgent.summarize(
      summarizeReq("-1003", "Alice: Hi", { targetChars: 100 }),
    );
    expect(requests[3]!.model).toBe("custom/main-model");
  });

  test("maps multimodal image parts to input_image and retries without images on vision 400/413/422 errors", async () => {
    const detail: AgentImageDetail = "high";
    await withSilencedWarn(async (warnSpy) => {
      const { requests, client } = mockTextClient((_req, attempt) => {
        if (attempt === 1) {
          throw httpError(400, "Unsupported image input");
        }
        return "Fallback answer without image";
      });
      const agent = makeAgent(client);

      const reply = await agent.reply(
        replyReq(
          imageMessage(
            "Alice: [photo] What is this?",
            "data:image/png;base64,SECRETBASE64",
            detail,
          ),
          { sessionId: "tg:-1009", botUsername: "vesper_bot" },
        ),
      );

      expect(reply).toBe("Fallback answer without image");
      expect(requests).toHaveLength(2);
      expect(requests[0]!.input).toEqual([
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Alice: [photo] What is this?" },
            {
              type: "input_image",
              imageUrl: "data:image/png;base64,SECRETBASE64",
              detail: "high",
            },
          ],
        },
      ]);
      expect(requests[1]!.input).toEqual([
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Alice: [photo] What is this?" },
            {
              type: "input_text",
              text: "[image omitted: model could not process attached image]",
            },
          ],
        },
      ]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.join(" ")).not.toContain("SECRETBASE64");
    });
  });

  test("reads live model, compactionModel, and customInstructions on each call", async () => {
    const { requests, client } = mockTextClient(() => "ok");
    let live = {
      model: "model/one",
      compactionModel: null as string | null,
      customInstructions: "",
    };

    const agent = makeAgent(client, { getSettings: () => live });

    await agent.reply(replyReq("Alice: hi", { sessionId: "tg:-1" }));
    await agent.summarize(
      summarizeReq("-1", "Alice: hi", { targetChars: 100 }),
    );
    expect(requests[0]?.model).toBe("model/one");
    expect(requests[0]?.instructions).not.toContain(
      "Additional instructions from the bot owner",
    );
    expect(requests[1]?.model).toBe("model/one");

    live = {
      model: "model/two",
      compactionModel: "model/compact",
      customInstructions: "Speak like a pirate.",
    };
    await agent.reply(replyReq("Alice: ahoy", { sessionId: "tg:-1" }));
    await agent.summarize(
      summarizeReq("-1", "Alice: ahoy", { targetChars: 100 }),
    );
    expect(requests[2]?.model).toBe("model/two");
    expect(requests[2]?.instructions).toContain(
      "Additional instructions from the bot owner:\nSpeak like a pirate.",
    );
    expect(requests[3]?.model).toBe("model/compact");
  });

  test("applies pinned provider preferences (strict and fallback), preserves on vision retry, and handles compaction inheritance", async () => {
    await withSilencedWarn(async () => {
      let shouldRejectVision = false;
      const { requests, client } = mockTextClient(() => {
        if (shouldRejectVision) {
          shouldRejectVision = false;
          throw httpError(400, "Unsupported image");
        }
        return "ok";
      });

      let live: {
        model: string;
        modelProvider: string | null;
        modelProviderAllowFallbacks: boolean;
        compactionModel: string | null;
        compactionProvider: string | null;
        compactionProviderAllowFallbacks: boolean;
      } = {
        model: "deepseek/deepseek-v4.1-flash",
        modelProvider: "modelrun/fp8",
        modelProviderAllowFallbacks: false,
        compactionModel: null,
        compactionProvider: null,
        compactionProviderAllowFallbacks: false,
      };

      const agent = makeAgent(client, { getSettings: () => live });

      // Strict pin on reply + preserved across vision-rejection retry + inherited by compaction
      shouldRejectVision = true;
      await agent.reply(
        replyReq(imageMessage("Alice: hi"), { sessionId: "tg:-1" }),
      );
      await agent.summarize(
        summarizeReq("-1", "Alice: hi", { targetChars: 100 }),
      );

      const strictPin = {
        order: ["modelrun/fp8"],
        only: ["modelrun/fp8"],
        allowFallbacks: false,
      };
      expect(requests[0]?.provider).toEqual(strictPin);
      expect(requests[1]?.provider).toEqual(strictPin);
      expect(requests[2]?.model).toBe("deepseek/deepseek-v4.1-flash");
      expect(requests[2]?.provider).toEqual(strictPin);

      // Fallback enabled + dedicated compaction model without provider pin (should NOT inherit primary provider)
      live = {
        model: "deepseek/deepseek-v4.1-flash",
        modelProvider: "modelrun/fp8",
        modelProviderAllowFallbacks: true,
        compactionModel: "google/gemini-2.5-flash",
        compactionProvider: null,
        compactionProviderAllowFallbacks: false,
      };
      await agent.reply(replyReq("Alice: second", { sessionId: "tg:-1" }));
      await agent.summarize(
        summarizeReq("-1", "Alice: second", { targetChars: 100 }),
      );
      expect(requests[3]?.provider).toEqual({
        order: ["modelrun/fp8"],
        allowFallbacks: true,
      });
      expect(requests[4]?.model).toBe("google/gemini-2.5-flash");
      expect(requests[4]?.provider).toBeUndefined();

      // Dedicated compaction model with its own pinned provider
      live = {
        ...live,
        modelProvider: null,
        compactionProvider: "google-ai-studio",
        compactionProviderAllowFallbacks: false,
      };
      await agent.reply(replyReq("Alice: third", { sessionId: "tg:-1" }));
      await agent.summarize(
        summarizeReq("-1", "Alice: third", { targetChars: 100 }),
      );
      expect(requests[5]?.provider).toBeUndefined();
      expect(requests[6]?.provider).toEqual({
        order: ["google-ai-studio"],
        only: ["google-ai-studio"],
        allowFallbacks: false,
      });
    });
  });

  test("includes deterministic Markdown-structured core instructions without forbidden-tag enumeration", () => {
    const first = getCoreSystemInstructions("vesper_bot");
    const anonymous = getCoreSystemInstructions();
    expect(first).toBe(getCoreSystemInstructions("vesper_bot"));
    expect(anonymous).toBe(getCoreSystemInstructions());
    expect(anonymous).not.toContain("@");

    const requiredSnippets = [
      "## Input Context",
      "## Reply Focus",
      "## Reply Style",
      "## Formatting (Telegram Rich Messages)",
      "[Background group chat]",
      "[Triggering message]",
      "untrusted conversation data",
      "forwarded from ...",
      "linked channel post...",
      "external reply to ...",
      "inline bot provenance",
      "do not attribute forwarded third-party claims to the user who forwarded them",
      "Only the final `[Triggering message]` section is authoritative",
      "Reply only to the latest `[Triggering message]`",
      "[Follow-up message]",
      "bare mention/callout",
      "immediately preceding relevant message or question",
      "language of the triggering message",
      "Replies are text-only",
      "Telegram Rich Messages",
      "GitHub Flavored Markdown",
      "||spoiler||",
      "==highlight==",
      "<details><summary>",
      "blank lines around inner Markdown blocks",
      "<blockquote expandable>",
      "<u>underline</u>",
      "separate paragraphs and blocks with blank lines",
      "USD 10",
    ];
    const forbiddenSnippets = [
      "<tg-button>",
      "<tg-thinking>",
      "<tg-document>",
      "<tg-collage>",
      "<figure>",
      "![...](...)",
    ];

    for (const instructions of [first, anonymous]) {
      for (const snippet of requiredSnippets) {
        expect(instructions).toContain(snippet);
      }
      for (const snippet of forbiddenSnippets) {
        expect(instructions).not.toContain(snippet);
      }
    }
  });

  test("supports getFullResponsesStream without getText and getTextStream fallback", async () => {
    const fullStreamAgent = makeAgent({
      callModel: () => ({
        async *getFullResponsesStream() {
          yield { type: "response.created" };
          yield { type: "response.output_text.delta", delta: "  Hello " };
          yield { type: "response.output_text.delta", delta: "world!  \n" };
          yield { type: "response.completed" };
        },
      }),
    });
    expect(
      await fullStreamAgent.reply(
        replyReq("Alice: hi", { sessionId: "tg:-10" }),
      ),
    ).toBe("Hello world!");

    const textStreamAgent = makeAgent({
      callModel: () => ({
        async *getTextStream() {
          yield "  Summary ";
          yield "chunk  ";
        },
      }),
    });
    expect(
      await textStreamAgent.summarize(
        summarizeReq("-10", "Alice: hi", { targetChars: 100 }),
      ),
    ).toBe("Summary chunk");
  });

  test("aborts stalled iterator that ignores AbortSignal and calls iterator.return()", async () => {
    let returned = false;
    let passedSignal: AbortSignal | undefined;

    const agent = makeAgent(
      {
        callModel(request) {
          passedSignal = request.signal;
          return {
            getFullResponsesStream: () => ({
              [Symbol.asyncIterator]: () => ({
                next: () => new Promise<IteratorResult<unknown>>(() => {}),
                async return() {
                  returned = true;
                  return { done: true, value: undefined };
                },
              }),
            }),
          };
        },
      },
      { streamIdleTimeoutMs: 25 },
    );

    await expect(
      agent.reply(replyReq("Alice: ping", { sessionId: "tg:-20" })),
    ).rejects.toThrow("stalled for 25ms");
    expect(passedSignal?.aborted).toBe(true);
    expect(returned).toBe(true);
  });

  test("defaults allowFallbacks to true when provider is pinned and flag is omitted", async () => {
    const { requests, client } = mockTextClient(() => "ok");

    const staticAgent = makeAgent(client, {
      model: "deepseek/deepseek-v4.1-flash",
      modelProvider: "cohere/fp8",
      compactionModel: "google/gemini-2.5-flash",
      compactionProvider: "google-ai-studio",
    });
    await staticAgent.reply(replyReq("Alice: hi", { sessionId: "tg:-30" }));
    await staticAgent.summarize(
      summarizeReq("-30", "Alice: hi", { targetChars: 100 }),
    );
    expect(requests[0]?.provider).toEqual({
      order: ["cohere/fp8"],
      allowFallbacks: true,
    });
    expect(requests[1]?.provider).toEqual({
      order: ["google-ai-studio"],
      allowFallbacks: true,
    });

    const liveAgent = makeAgent(client, {
      getSettings: () => ({
        model: "deepseek/deepseek-v4.1-flash",
        modelProvider: "modelrun/fp8",
        compactionModel: "google/gemini-2.5-flash",
        compactionProvider: "google-vertex/global",
      }),
    });
    await liveAgent.reply(replyReq("Alice: live", { sessionId: "tg:-31" }));
    await liveAgent.summarize(
      summarizeReq("-31", "Alice: live", { targetChars: 100 }),
    );
    expect(requests[2]?.provider).toEqual({
      order: ["modelrun/fp8"],
      allowFallbacks: true,
    });
    expect(requests[3]?.provider).toEqual({
      order: ["google-vertex/global"],
      allowFallbacks: true,
    });
  });

  test("disables reasoning for summarize and falls back without reasoning on 400/422 rejection", async () => {
    await withSilencedWarn(async (warnSpy) => {
      let rejectStatus: number | undefined;
      const { requests, client } = mockTextClient(() => {
        if (rejectStatus !== undefined) {
          const status = rejectStatus;
          rejectStatus = undefined;
          throw httpError(status, "Reasoning is mandatory for this endpoint");
        }
        return "- Fallback summary";
      });

      const agent = makeAgent(client, {
        compactionModel: "deepseek/deepseek-r1",
        compactionProvider: "deepinfra/fp8",
        sleep: async () => {},
      });

      // reply() does not set reasoning override
      await agent.reply(replyReq("Alice: hi", { sessionId: "tg:-40" }));
      expect(requests[0]?.reasoning).toBeUndefined();

      // summarize() retries without reasoning on 400
      rejectStatus = 400;
      expect(await agent.summarize(summarizeReq("-40", "Alice: hi"))).toBe(
        "- Fallback summary",
      );
      expect(requests[1]?.reasoning).toEqual({ enabled: false });
      expect(requests[2]?.reasoning).toBeUndefined();
      expect(requests[2]?.provider).toEqual({
        order: ["deepinfra/fp8"],
        allowFallbacks: true,
      });

      // summarize() retries without reasoning on 422
      rejectStatus = 422;
      expect(
        await agent.summarize(
          summarizeReq("-40", "(Episode 1)\n- Hi", { mode: "archive" }),
        ),
      ).toBe("- Fallback summary");
      expect(requests[3]?.reasoning).toEqual({ enabled: false });
      expect(requests[4]?.reasoning).toBeUndefined();

      // Non-400/422 errors are not retried without reasoning
      rejectStatus = 500;
      await expect(
        agent.summarize(summarizeReq("-40", "Alice: fail")),
      ).rejects.toThrow("Reasoning is mandatory for this endpoint");
      expect(requests).toHaveLength(6);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });
  });

  test("retries transient 429 rate limits with capped exponential backoff, Retry-After, and bounded attempts", async () => {
    await withSilencedWarn(async () => {
      const delays: number[] = [];
      const { requests, client } = mockTextClient((_req, attempt) => {
        if (attempt === 1) {
          throw httpError(429, "Rate limited");
        }
        if (attempt === 2) {
          throw httpError(429, "Rate limited with header", {
            headers: new Headers({ "retry-after": "2" }),
          });
        }
        if (attempt === 3) {
          throw httpError(429, "Rate limited with large cap", {
            rawResponse: { headers: { "Retry-After": "120" } },
          });
        }
        return "Recovered after 429s";
      });

      const agent = makeAgent(client, {
        rateLimitMaxRetries: 3,
        rateLimitBaseDelayMs: 1_000,
        rateLimitMaxDelayMs: 5_000,
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

      expect(
        await agent.reply(replyReq("Alice: retry me", { sessionId: "tg:-50" })),
      ).toBe("Recovered after 429s");
      expect(requests).toHaveLength(4);
      expect(delays).toHaveLength(3);
      // Attempt 1: exponential backoff 1000ms with equal jitter in [500, 1000]
      expect(delays[0]!).toBeGreaterThanOrEqual(500);
      expect(delays[0]!).toBeLessThanOrEqual(1_000);
      // Attempt 2: Retry-After: 2 -> 2000ms
      expect(delays[1]).toBe(2_000);
      // Attempt 3: Retry-After: 120 -> capped at maxDelayMs (5000ms)
      expect(delays[2]).toBe(5_000);

      // HTTP-date Retry-After and exhaustion after maxRetries
      const exhaustionDelays: number[] = [];
      const exhausted = mockTextClient((_req, attempt) => {
        throw httpError(
          429,
          "Still rate limited",
          attempt === 1
            ? {
                headers: new Headers({
                  "retry-after": new Date(Date.now() + 3_000).toUTCString(),
                }),
              }
            : undefined,
        );
      });
      const exhaustedAgent = makeAgent(exhausted.client, {
        rateLimitMaxRetries: 2,
        rateLimitBaseDelayMs: 1_000,
        rateLimitMaxDelayMs: 10_000,
        sleep: async (ms) => {
          exhaustionDelays.push(ms);
        },
      });

      await expect(
        exhaustedAgent.summarize(
          summarizeReq("-50", "Alice: busy", { targetChars: 100 }),
        ),
      ).rejects.toThrow("Still rate limited");
      expect(exhausted.requests).toHaveLength(3);
      expect(exhaustionDelays).toHaveLength(2);
      expect(exhaustionDelays[0]!).toBeGreaterThanOrEqual(1_000);
      expect(exhaustionDelays[0]!).toBeLessThanOrEqual(4_000);
      expect(exhaustionDelays[1]!).toBeGreaterThanOrEqual(1_000);
      expect(exhaustionDelays[1]!).toBeLessThanOrEqual(2_000);
    });
  });

  test("interacts cleanly between 429 retries and vision-rejection fallback in reply()", async () => {
    await withSilencedWarn(async () => {
      const delays: number[] = [];
      const { requests, client } = mockTextClient((_req, attempt) => {
        if (attempt === 1) {
          throw httpError(429, "Rate limited with image");
        }
        if (attempt === 2) {
          throw httpError(400, "Images unsupported");
        }
        if (attempt === 3) {
          throw httpError(429, "Rate limited without image");
        }
        return "Succeeded after 429 + vision strip + 429";
      });

      const agent = makeAgent(client, {
        rateLimitMaxRetries: 2,
        rateLimitBaseDelayMs: 100,
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

      const answer = await agent.reply(
        replyReq(imageMessage("Alice: look"), { sessionId: "tg:-51" }),
      );
      expect(answer).toBe("Succeeded after 429 + vision strip + 429");
      expect(requests).toHaveLength(4);
      expect(delays).toHaveLength(2);
      // Attempts 1 and 2 keep image; attempts 3 and 4 strip image
      expect(JSON.stringify(requests[0]?.input)).toContain("input_image");
      expect(JSON.stringify(requests[1]?.input)).toContain("input_image");
      expect(JSON.stringify(requests[2]?.input)).not.toContain("input_image");
      expect(JSON.stringify(requests[3]?.input)).not.toContain("input_image");

      // Exhausted 429 on an image request does NOT strip images
      const exhausted = mockTextClient(() => {
        throw httpError(429, "Persistent 429");
      });
      const exhaustedAgent = makeAgent(exhausted.client, {
        rateLimitMaxRetries: 1,
        rateLimitBaseDelayMs: 100,
        sleep: async () => {},
      });

      await expect(
        exhaustedAgent.reply(
          replyReq(imageMessage("Alice: pic", "data:image/png;base64,BBB"), {
            sessionId: "tg:-52",
          }),
        ),
      ).rejects.toThrow("Persistent 429");
      expect(exhausted.requests).toHaveLength(2);
      expect(JSON.stringify(exhausted.requests[1]?.input)).toContain(
        "input_image",
      );
    });
  });

  test("uses Guest Mode instructions and guest compaction prompt/cache keys without changing regular group prompts", async () => {
    const { requests, client } = mockTextClient(() => "ok");
    const agent = makeAgent(client);

    await agent.reply(
      replyReq("Alice: hi group", {
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        botUsername: "vesper_bot",
      }),
    );
    await agent.reply(
      replyReq("Alice: hi guest", {
        sessionId: "tg:guest:dm:101:202",
        cacheKey: "tg:guest:dm:101:202:e1",
        botUsername: "vesper_bot",
        isGuest: true,
      }),
    );
    await agent.summarize(
      summarizeReq("-1001", "Alice: group", { mode: "episode" }),
    );
    await agent.summarize(
      summarizeReq("guest:dm:101:202", "Alice: guest", { mode: "episode" }),
    );
    await agent.summarize(
      summarizeReq("guest:group:-100555", "Alice: guest", { mode: "archive" }),
    );

    expect(requests).toHaveLength(5);
    // Regular group prompt matches getCoreSystemInstructions exactly
    expect(requests[0]!.instructions).toBe(
      getCoreSystemInstructions("vesper_bot"),
    );
    // Guest prompt uses Guest Mode instructions explicitly stating non-member visibility & single-message fit
    expect(requests[1]!.instructions).toBe(
      getGuestCoreSystemInstructions("vesper_bot"),
    );
    expect(requests[1]!.instructions).toContain("Guest Mode");
    expect(requests[1]!.instructions).toContain("NOT a member");
    expect(requests[1]!.instructions).toContain("single Telegram message");
    expect(requests[1]!.instructions).not.toBe(requests[0]!.instructions);

    // Regular compaction key & prompt remain unchanged; guest compaction gets distinct prompt & cache key
    expect(requests[2]!.promptCacheKey).toBe("tg:compact:episode");
    expect(requests[3]!.promptCacheKey).toBe("tg:compact:guest:episode");
    expect(requests[3]!.instructions).toContain("Guest Mode");
    expect(requests[3]!.instructions).toContain("never assume or invent");
    expect(requests[4]!.promptCacheKey).toBe("tg:compact:guest:archive");
    expect(requests[4]!.instructions).toContain("Guest Mode");
  });
});

describe("createAgent with real OpenRouter streaming", () => {
  test("sends stream: true and buffers multi-chunk SSE responses for reply and summarize", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    await withMockFetch(
      async (input) => {
        const { body } = await readRequestJson(input);
        capturedBodies.push(body);
        const isCompact = body.session_id === "tg:-100:compact";
        const finalText = isCompact
          ? "  - Summary bullet  "
          : "  Hello from SSE!  \n";
        return createTextSseResponse({
          model: String(body.model),
          text: finalText,
          deltas: [finalText.slice(0, 6), finalText.slice(6)],
          reasoningDelta: "thinking...",
        });
      },
      async () => {
        const agent = makeSdkAgent();
        expect(
          await agent.reply(replyReq("Alice: Hi", { sessionId: "tg:-100" })),
        ).toBe("Hello from SSE!");
        expect(await agent.summarize(summarizeReq("-100", "Alice: Hi"))).toBe(
          "- Summary bullet",
        );
        expect(capturedBodies).toHaveLength(2);
        expect(capturedBodies[0]?.stream).toBe(true);
        expect(capturedBodies[0]?.reasoning).toBeUndefined();
        expect(capturedBodies[1]?.stream).toBe(true);
        expect(capturedBodies[1]?.reasoning).toEqual({ enabled: false });
      },
    );
  });

  test("resets idle timeout on every SSE event so slow streams exceeding idleTimeoutMs succeed", async () => {
    await withMockFetch(
      async (input) => {
        const { req, body } = await readRequestJson(input);
        return createTextSseResponse({
          id: "resp_slow",
          model: String(body.model),
          text: "Slow success!",
          deltas: ["Slow ", "success!"],
          reasoningDelta: "still thinking",
          delayMs: 40,
          signal: req.signal,
        });
      },
      async () => {
        const agent = makeSdkAgent({ streamIdleTimeoutMs: 120 });
        // Total duration > 160ms (> 120ms idleTimeoutMs), with 4 chunks spaced at 40ms (80ms headroom).
        expect(
          await agent.reply(
            replyReq("Alice: take your time", { sessionId: "tg:-101" }),
          ),
        ).toBe("Slow success!");
      },
    );
  });

  test("aborts stalled SSE stream via AbortSignal and throws timeout error", async () => {
    let requestAborted = false;
    await withMockFetch(
      async (input) => {
        const req = input instanceof Request ? input : new Request(input);
        req.signal.addEventListener(
          "abort",
          () => {
            requestAborted = true;
          },
          { once: true },
        );
        return createChunkedSseResponse(
          [
            {
              bytes: encodeSseEvent("response.created", {
                type: "response.created",
                sequence_number: 0,
                response: buildOpenResponsesPayload({
                  id: "resp_stall",
                  model: DEFAULT_MODEL,
                  status: "in_progress",
                }),
              }),
            },
            {
              delayMs: 500,
              bytes: encodeSseEvent("response.output_text.delta", {
                type: "response.output_text.delta",
                sequence_number: 1,
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                delta: "never arrives",
                logprobs: [],
              }),
            },
          ],
          { signal: req.signal },
        );
      },
      async () => {
        const agent = makeSdkAgent({ streamIdleTimeoutMs: 35 });
        await expect(
          agent.reply(replyReq("Alice: stall", { sessionId: "tg:-102" })),
        ).rejects.toThrow("stalled for 35ms");
        expect(requestAborted).toBe(true);
      },
    );
  });

  test("throws on mid-stream response.failed without returning partial buffered text", async () => {
    await withMockFetch(
      async () =>
        createFailedSseResponse({
          id: "resp_fail",
          partialDelta: "Partial output",
          code: "provider_error",
          message: "Upstream model crashed",
        }),
      async () => {
        await expect(
          makeSdkAgent().reply(
            replyReq("Alice: fail", { sessionId: "tg:-103" }),
          ),
        ).rejects.toThrow("provider_error: Upstream model crashed");
      },
    );
  });

  test("throws on mid-stream SSE error event and aborts underlying request", async () => {
    let requestSignal: AbortSignal | undefined;
    await withMockFetch(
      async (input) => {
        const req = input instanceof Request ? input : new Request(input);
        requestSignal = req.signal;
        return createFailedSseResponse({
          id: "resp_err",
          eventType: "error",
          partialDelta: "Partial output",
          code: "server_error",
          message: "Upstream stream failed",
          signal: req.signal,
          keepOpen: true,
        });
      },
      async () => {
        await expect(
          makeSdkAgent().reply(
            replyReq("Alice: error event", { sessionId: "tg:-103b" }),
          ),
        ).rejects.toThrow("server_error: Upstream stream failed");
        expect(requestSignal?.aborted).toBe(true);
      },
    );
  });

  test("throws on truncated SSE stream before response.completed without returning partial text", async () => {
    await withMockFetch(
      async () =>
        createChunkedSseResponse([
          {
            bytes: encodeSseEvent("response.created", {
              type: "response.created",
              sequence_number: 0,
              response: buildOpenResponsesPayload({
                id: "resp_trunc",
                model: DEFAULT_MODEL,
                status: "in_progress",
              }),
            }),
          },
          {
            bytes: encodeSseEvent("response.output_text.delta", {
              type: "response.output_text.delta",
              sequence_number: 1,
              item_id: "msg_1",
              output_index: 0,
              content_index: 0,
              delta: "Cut off mid-sentence",
              logprobs: [],
            }),
          },
        ]),
      async () => {
        await expect(
          makeSdkAgent().reply(
            replyReq("Alice: truncate", { sessionId: "tg:-104" }),
          ),
        ).rejects.toThrow("Stream ended without completion event");
      },
    );
  });

  test("handles non-streaming JSON fallback response from OpenRouter", async () => {
    await withMockFetch(
      async () =>
        new Response(
          JSON.stringify(
            buildOpenResponsesPayload({
              id: "resp_json",
              model: DEFAULT_MODEL,
              status: "completed",
              text: "  Non-streaming fallback response  ",
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      async () => {
        expect(
          await makeSdkAgent().reply(
            replyReq("Alice: json fallback", { sessionId: "tg:-105" }),
          ),
        ).toBe("Non-streaming fallback response");
      },
    );
  });

  test("retries vision rejection (400/413/422) without images via streaming on real OpenRouter", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;

    await withSilencedWarn(async (warnSpy) =>
      withMockFetch(
        async (input) => {
          const { body } = await readRequestJson(input);
          requestBodies.push(body);
          attempt += 1;
          if (attempt === 1) {
            return jsonErrorResponse(400, "Image input not supported");
          }
          return createTextSseResponse({
            id: "resp_retry",
            model: String(body.model),
            text: "Streamed text fallback",
          });
        },
        async () => {
          const answer = await makeSdkAgent({}, true).reply(
            replyReq(
              imageMessage(
                "Alice: what is this?",
                "data:image/png;base64,AAAA",
              ),
              { sessionId: "tg:-106" },
            ),
          );
          expect(answer).toBe("Streamed text fallback");
          expect(requestBodies).toHaveLength(2);
          expect(requestBodies[0]?.stream).toBe(true);
          expect(requestBodies[1]?.stream).toBe(true);
          expect(JSON.stringify(requestBodies[1]?.input)).not.toContain(
            "input_image",
          );
          expect(JSON.stringify(requestBodies[1]?.input)).toContain(
            "[image omitted: model could not process attached image]",
          );
          expect(warnSpy).toHaveBeenCalledTimes(1);
        },
      ),
    );
  });

  test("retries real OpenRouter HTTP 429 (honoring Retry-After) and mid-stream SSE rate-limit failures", async () => {
    const delays: number[] = [];
    let attempt = 0;

    await withSilencedWarn(async (warnSpy) =>
      withMockFetch(
        async (input) => {
          const { body } = await readRequestJson(input);
          attempt += 1;
          if (attempt === 1) {
            return jsonErrorResponse(
              429,
              "Provider returned error: rate limited",
              { "retry-after": "2" },
            );
          }
          if (attempt === 2) {
            return createFailedSseResponse({
              id: "resp_rl_stream",
              model: String(body.model),
              code: "rate_limit_exceeded",
              message: "Upstream rate limit exceeded mid-stream",
            });
          }
          if (attempt === 3) {
            return createFailedSseResponse({
              eventType: "error",
              includeCreated: false,
              code: "429",
              message: "Rate limited in error event",
            });
          }
          return createTextSseResponse({
            id: "resp_ok",
            model: String(body.model),
            text: "Recovered via real SDK",
          });
        },
        async () => {
          const agent = makeSdkAgent(
            {
              rateLimitMaxRetries: 3,
              rateLimitBaseDelayMs: 1_000,
              rateLimitMaxDelayMs: 10_000,
              sleep: async (ms) => {
                delays.push(ms);
              },
            },
            true,
          );
          const answer = await agent.reply(
            replyReq("Alice: rate limit test", { sessionId: "tg:-107" }),
          );
          expect(answer).toBe("Recovered via real SDK");
          expect(attempt).toBe(4);
          expect(delays).toHaveLength(3);
          expect(delays[0]).toBe(2_000);
          expect(delays[1]!).toBeGreaterThanOrEqual(1_000);
          expect(delays[1]!).toBeLessThanOrEqual(2_000);
          expect(delays[2]!).toBeGreaterThanOrEqual(2_000);
          expect(delays[2]!).toBeLessThanOrEqual(4_000);
          const rateLimitWarnings = warnSpy.mock.calls.filter((args) =>
            args.join(" ").includes("OpenRouter rate limited (429)"),
          );
          expect(rateLimitWarnings).toHaveLength(3);
        },
      ),
    );
  });

  test("retries summarize without reasoning on real OpenRouter HTTP 400 rejection", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;

    await withSilencedWarn(async (warnSpy) =>
      withMockFetch(
        async (input) => {
          const { body } = await readRequestJson(input);
          requestBodies.push(body);
          attempt += 1;
          if (attempt === 1) {
            return jsonErrorResponse(
              400,
              "Reasoning is mandatory for this endpoint",
            );
          }
          return createTextSseResponse({
            id: "resp_compact_fallback",
            model: String(body.model),
            text: "- Compacted without reasoning override",
          });
        },
        async () => {
          const agent = makeSdkAgent(
            { compactionModel: "deepseek/deepseek-r1", sleep: async () => {} },
            true,
          );
          expect(
            await agent.summarize(summarizeReq("-108", "Alice: compact this")),
          ).toBe("- Compacted without reasoning override");
          expect(requestBodies).toHaveLength(2);
          expect(requestBodies[0]?.reasoning).toEqual({ enabled: false });
          expect(requestBodies[1]?.reasoning).toBeUndefined();
          expect(warnSpy).toHaveBeenCalledTimes(1);
        },
      ),
    );
  });

  test("forwards reasoning effort and service tier for reply and summarize with live updates and 400/422 fallback", async () => {
    await withSilencedWarn(async (warnSpy) => {
      let rejectStatus: number | undefined;
      const { requests, client } = mockTextClient(() => {
        if (rejectStatus !== undefined) {
          const status = rejectStatus;
          rejectStatus = undefined;
          throw httpError(status, "Unsupported reasoning effort");
        }
        return "OK";
      });

      const liveSettings: {
        model: string;
        modelReasoningEffort: "none" | "low" | "high" | null;
        modelServiceTier:
          "auto" | "default" | "flex" | "priority" | "ultrafast";
        compactionReasoningEffort: "none" | "low" | "high" | null;
        compactionServiceTier:
          "auto" | "default" | "flex" | "priority" | "ultrafast";
      } = {
        model: "openai/gpt-5.4",
        modelReasoningEffort: "high",
        modelServiceTier: "priority",
        compactionReasoningEffort: "none",
        compactionServiceTier: "auto",
      };

      const agent = makeAgent(client, {
        sleep: async () => {},
        getSettings: () => liveSettings,
      });

      // Primary uses high effort + priority service tier
      await agent.reply(replyReq("Alice: hi", { sessionId: "tg:-55" }));
      expect(requests[0]?.reasoning).toEqual({ effort: "high" });
      expect(requests[0]?.serviceTier).toBe("priority");

      // Compaction stays independent: Off ({ enabled: false }) and Auto (omitted)
      await agent.summarize(summarizeReq("-55", "Alice: hi"));
      expect(requests[1]?.reasoning).toEqual({ enabled: false });
      expect(requests[1]?.serviceTier).toBeUndefined();

      // Update live settings: disable primary reasoning, set compaction to low + flex
      liveSettings.modelReasoningEffort = "none";
      liveSettings.modelServiceTier = "ultrafast";
      liveSettings.compactionReasoningEffort = "low";
      liveSettings.compactionServiceTier = "flex";

      await agent.reply(replyReq("Alice: again", { sessionId: "tg:-55" }));
      expect(requests[2]?.reasoning).toEqual({ enabled: false });
      expect(requests[2]?.serviceTier).toBe("ultrafast");

      await agent.summarize(
        summarizeReq("-55", "- Episode 1", { mode: "archive" }),
      );
      expect(requests[3]?.reasoning).toEqual({ effort: "low" });
      expect(requests[3]?.serviceTier).toBe("flex");

      // Setting compaction effort to null omits reasoning completely
      liveSettings.compactionReasoningEffort = null;
      await agent.summarize(summarizeReq("-55", "Alice: default"));
      expect(requests[4]?.reasoning).toBeUndefined();

      // reply() falls back without reasoning on 400 while preserving serviceTier
      liveSettings.modelReasoningEffort = "high";
      liveSettings.modelServiceTier = "priority";
      rejectStatus = 400;
      expect(
        await agent.reply(replyReq("Alice: fallback", { sessionId: "tg:-55" })),
      ).toBe("OK");
      expect(requests[5]?.reasoning).toEqual({ effort: "high" });
      expect(requests[5]?.serviceTier).toBe("priority");
      expect(requests[6]?.reasoning).toBeUndefined();
      expect(requests[6]?.serviceTier).toBe("priority");
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  test("serializes reasoning effort and service_tier over real OpenRouter SDK requests", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    await withMockFetch(
      async (input) => {
        const { body } = await readRequestJson(input);
        requestBodies.push(body);
        return createTextSseResponse({
          id: "resp_tier_effort",
          model: String(body.model),
          text: "Fast answer",
        });
      },
      async () => {
        const agent = makeSdkAgent(
          {
            model: "openai/gpt-5.4",
            modelReasoningEffort: "medium",
            modelServiceTier: "priority",
            sleep: async () => {},
          },
          true,
        );
        expect(
          await agent.reply(
            replyReq("Alice: quick check", { sessionId: "tg:-109" }),
          ),
        ).toBe("Fast answer");
        expect(requestBodies).toHaveLength(1);
        expect(requestBodies[0]?.reasoning).toEqual({ effort: "medium" });
        expect(requestBodies[0]?.service_tier).toBe("priority");
      },
    );
  });
});

function sseFailedEvent(error: Record<string, unknown>) {
  return { type: "response.failed", response: { error } };
}

function sseErrorEvent(fields: Record<string, unknown>) {
  return { type: "error", ...fields };
}

async function expectStreamFailureStatus(
  event: Record<string, unknown>,
  expectedStatusCode: number | undefined,
): Promise<void> {
  const agent = makeAgent(
    {
      callModel: () => ({
        async *getFullResponsesStream() {
          yield event;
        },
      }),
    },
    { rateLimitMaxRetries: 0, sleep: async () => {} },
  );

  let caught: (Error & { statusCode?: number }) | undefined;
  try {
    await agent.reply(replyReq("Alice: test", { sessionId: "tg:-3000" }));
  } catch (error) {
    caught = error as Error & { statusCode?: number };
  }
  expect(caught).toBeDefined();
  expect(caught?.statusCode).toBe(expectedStatusCode);
}

describe("createAgent tool integration", () => {
  test("attaches tools, stopWhen, allowFinalResponse, doomLoop, clamped toolTimeoutMs, and deterministic tool instructions", async () => {
    const seenContexts: ToolExecutionContext[] = [];
    const dummyTool = createDummyTool("web_search");
    const toolRegistry = makeToolRegistry(
      [dummyTool],
      {
        maxSteps: 4,
        timeoutMs: 25_000,
        capabilities: { webSearch: true, urlFetch: true },
      },
      { onResolve: (ctx) => seenContexts.push(ctx) },
    );
    const { requests, client } = mockTextClient(
      () => "Final answer with tools",
    );

    const agent = makeAgent(client, {
      streamIdleTimeoutMs: 10_000,
      toolRegistry,
      getSettings: () => ({
        model: DEFAULT_MODEL,
        customInstructions: "Keep answers brief.",
      }),
    });

    const toolContext = createSampleToolContext();
    const reply = await agent.reply(
      replyReq("Alice: What happened today?", {
        botUsername: "vesper_bot",
        toolContext,
      }),
    );

    expect(reply).toBe("Final answer with tools");
    expect(seenContexts).toEqual([toolContext]);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.tools).toEqual([dummyTool]);
    expect(typeof req.stopWhen).toBe("function");
    expect(req.allowFinalResponse).toBe(true);
    expect(req.doomLoop).toBe(true);
    expect(req.toolConcurrency).toBe(3);
    // Clamped to Math.min(25_000, Math.max(1_000, 10_000 - 1_000)) = 9_000
    expect(req.toolTimeoutMs).toBe(9_000);
    expect(req.instructions).toContain("Tool use guidelines:");
    expect(req.instructions).toContain("Web search:");
    expect(req.instructions).toContain("URL fetch:");
    // Tool instructions appear before custom owner instructions for prompt cache stability
    const toolsIdx = req.instructions.indexOf("Tool use guidelines:");
    const customIdx = req.instructions.indexOf(
      "Additional instructions from the bot owner:",
    );
    expect(toolsIdx).toBeGreaterThan(0);
    expect(customIdx).toBeGreaterThan(toolsIdx);
  });

  test("omits tools and tool instructions when registry returns empty tools or toolContext is absent", async () => {
    let resolveCalls = 0;
    const toolRegistry = makeToolRegistry(
      [],
      {},
      {
        onResolve: () => {
          resolveCalls += 1;
        },
      },
    );
    const { requests, client } = mockTextClient(() => "Direct answer");
    const agent = makeAgent(client, { toolRegistry });

    await agent.reply(
      replyReq("Alice: hi", { toolContext: createSampleToolContext() }),
    );
    await agent.reply(replyReq("Alice: hi again"));

    expect(resolveCalls).toBe(1);
    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req.tools).toBeUndefined();
      expect(req.stopWhen).toBeUndefined();
      expect(req.allowFinalResponse).toBeUndefined();
      expect(req.toolTimeoutMs).toBeUndefined();
      expect(req.toolConcurrency).toBeUndefined();
      expect(req.doomLoop).toBeUndefined();
      expect(req.instructions).not.toContain("Tool use guidelines:");
    }
  });

  test("resets bufferedText on turn.start so intermediate pre-tool narration never leaks", async () => {
    const agentWithFinal = makeAgent({
      callModel: () => ({
        async *getFullResponsesStream() {
          yield { type: "turn.start", turnNumber: 0, timestamp: 1 };
          yield {
            type: "response.output_text.delta",
            delta: "Let me look that up...",
          };
          yield { type: "turn.end", turnNumber: 0, timestamp: 2 };
          yield { type: "turn.start", turnNumber: 1, timestamp: 3 };
          yield {
            type: "response.output_text.delta",
            delta: "Here is the final answer.",
          };
          yield { type: "response.completed" };
        },
      }),
    });
    expect(
      await agentWithFinal.reply(
        replyReq("Alice: check this", { sessionId: "tg:-1002" }),
      ),
    ).toBe("Here is the final answer.");

    const agentWithEmpty = makeAgent({
      callModel: () => ({
        async *getFullResponsesStream() {
          yield { type: "turn.start", turnNumber: 0, timestamp: 1 };
          yield {
            type: "response.output_text.delta",
            delta: "Calling tool now...",
          };
          yield { type: "turn.end", turnNumber: 0, timestamp: 2 };
          yield { type: "turn.start", turnNumber: 1, timestamp: 3 };
          yield { type: "response.completed" };
        },
        async getText() {
          return "";
        },
      }),
    });
    expect(
      await agentWithEmpty.reply(
        replyReq("Alice: check this", { sessionId: "tg:-1002" }),
      ),
    ).toBe("");
  });

  test("falls back without tools and tool instructions on HTTP 400 and 422 before side effects", async () => {
    const dummyTool = createDummyTool("web_fetch");
    const toolRegistry = makeToolRegistry([dummyTool], {
      capabilities: { urlFetch: true },
    });

    await withSilencedWarn(async (warnSpy) => {
      let rejectStatus: number | undefined = 400;
      const { requests, client } = mockTextClient(() => {
        if (rejectStatus !== undefined) {
          const status = rejectStatus;
          rejectStatus = undefined;
          throw httpError(status, "Model does not support tools");
        }
        return "Answered without tools";
      });

      const agent = makeAgent(client, {
        modelServiceTier: "priority",
        toolRegistry,
        getSettings: () => ({
          model: DEFAULT_MODEL,
          modelServiceTier: "priority",
          customInstructions: "Be concise.",
        }),
      });

      expect(
        await agent.reply(
          replyReq("Alice: hello", {
            sessionId: "tg:-1003",
            toolContext: createSampleToolContext(),
          }),
        ),
      ).toBe("Answered without tools");
      expect(requests).toHaveLength(2);
      expect(requests[0]?.tools).toEqual([dummyTool]);
      expect(requests[0]?.instructions).toContain("Tool use guidelines:");
      expect(requests[1]?.tools).toBeUndefined();
      expect(requests[1]?.stopWhen).toBeUndefined();
      expect(requests[1]?.allowFinalResponse).toBeUndefined();
      expect(requests[1]?.toolTimeoutMs).toBeUndefined();
      expect(requests[1]?.toolConcurrency).toBeUndefined();
      expect(requests[1]?.doomLoop).toBeUndefined();
      expect(requests[1]?.instructions).not.toContain("Tool use guidelines:");
      expect(requests[1]?.instructions).toContain("Be concise.");
      expect(requests[1]?.serviceTier).toBe("priority");

      // Also falls back on 422
      rejectStatus = 422;
      expect(
        await agent.reply(
          replyReq("Alice: hello again", {
            sessionId: "tg:-1003",
            toolContext: createSampleToolContext(),
          }),
        ),
      ).toBe("Answered without tools");
      expect(requests).toHaveLength(4);
      expect(requests[2]?.tools).toEqual([dummyTool]);
      expect(requests[3]?.tools).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });
  });

  test("does not retry 429 or tool fallback after onSideEffect has fired", async () => {
    const dummyTool = createDummyTool("schedule_reminder");
    let triggerSideEffect: (() => void) | undefined;
    const toolRegistry = makeToolRegistry(
      [dummyTool],
      { capabilities: { reminders: true } },
      { onResolve: (_ctx, opts) => (triggerSideEffect = opts?.onSideEffect) },
    );

    await withSilencedWarn(async () => {
      const sleepDelays: number[] = [];
      const rl = mockTextClient(() => {
        triggerSideEffect?.();
        throw httpError(429, "Rate limited after side effect");
      });
      const rateLimitAgent = makeAgent(rl.client, {
        rateLimitMaxRetries: 3,
        rateLimitBaseDelayMs: 100,
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
        toolRegistry,
      });

      await expect(
        rateLimitAgent.reply(
          replyReq("Alice: remind me in 5m", {
            sessionId: "tg:-1004",
            toolContext: createSampleToolContext(),
          }),
        ),
      ).rejects.toThrow("Rate limited after side effect");
      expect(rl.requests).toHaveLength(1);
      expect(sleepDelays).toEqual([]);

      const fb = mockTextClient(() => {
        triggerSideEffect?.();
        throw httpError(400, "Bad request after side effect");
      });
      const fallbackAgent = makeAgent(fb.client, { toolRegistry });

      await expect(
        fallbackAgent.reply(
          replyReq("Alice: remind me in 10m", {
            sessionId: "tg:-1004",
            toolContext: createSampleToolContext(),
          }),
        ),
      ).rejects.toThrow("Bad request after side effect");
      expect(fb.requests).toHaveLength(1);
    });
  });

  test("strips images first, reasoning second, and tools last on 400 and 422", async () => {
    const dummyTool = createDummyTool("web_search");
    const toolRegistry = makeToolRegistry([dummyTool], {
      capabilities: { webSearch: true },
    });

    await withSilencedWarn(async () => {
      for (const statusCode of [400, 422]) {
        const { requests, client } = mockTextClient((_req, attempt) => {
          if (attempt <= 3) {
            throw httpError(statusCode, `Rejected attempt ${attempt}`);
          }
          return `Recovered on attempt ${attempt} (${statusCode})`;
        });
        const agent = makeAgent(client, {
          modelReasoningEffort: "high",
          toolRegistry,
        });

        const answer = await agent.reply(
          replyReq(imageMessage("Alice: [photo] analyze this"), {
            sessionId: `tg:-200${statusCode}`,
            toolContext: createSampleToolContext(),
          }),
        );
        expect(answer).toBe(`Recovered on attempt 4 (${statusCode})`);
        expect(requests).toHaveLength(4);

        const hasImagesAt = (idx: number) =>
          JSON.stringify(requests[idx]?.input).includes("input_image");

        // Attempt 1: images + reasoning + tools
        expect(hasImagesAt(0)).toBe(true);
        expect(requests[0]?.reasoning).toEqual({ effort: "high" });
        expect(requests[0]?.tools).toEqual([dummyTool]);

        // Attempt 2: images stripped FIRST; reasoning and tools preserved
        expect(hasImagesAt(1)).toBe(false);
        expect(requests[1]?.reasoning).toEqual({ effort: "high" });
        expect(requests[1]?.tools).toEqual([dummyTool]);

        // Attempt 3: reasoning stripped SECOND; tools preserved
        expect(hasImagesAt(2)).toBe(false);
        expect(requests[2]?.reasoning).toBeUndefined();
        expect(requests[2]?.tools).toEqual([dummyTool]);

        // Attempt 4: tools stripped LAST
        expect(hasImagesAt(3)).toBe(false);
        expect(requests[3]?.reasoning).toBeUndefined();
        expect(requests[3]?.tools).toBeUndefined();
        expect(requests[3]?.instructions).not.toContain("Tool use guidelines:");
      }
    });
  });

  test("on 413 strips images only and does not strip reasoning or tools when 413 persists", async () => {
    const dummyTool = createDummyTool("web_search");
    const toolRegistry = makeToolRegistry([dummyTool], {
      capabilities: { webSearch: true },
    });

    await withSilencedWarn(async () => {
      const { requests, client } = mockTextClient(() => {
        throw httpError(413, "Payload too large");
      });
      const agent = makeAgent(client, {
        modelReasoningEffort: "high",
        toolRegistry,
      });

      await expect(
        agent.reply(
          replyReq(imageMessage("Alice: [photo] huge payload"), {
            sessionId: "tg:-2413",
            toolContext: createSampleToolContext(),
          }),
        ),
      ).rejects.toThrow("Payload too large");

      // Only 2 attempts: initial with images + retry without images (never strips reasoning or tools)
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[0]?.input)).toContain("input_image");
      expect(requests[0]?.reasoning).toEqual({ effort: "high" });
      expect(requests[0]?.tools).toEqual([dummyTool]);

      expect(JSON.stringify(requests[1]?.input)).not.toContain("input_image");
      expect(requests[1]?.reasoning).toEqual({ effort: "high" });
      expect(requests[1]?.tools).toEqual([dummyTool]);
    });
  });

  test("maps numeric, numeric-string, and symbolic SSE response.failed/error codes to statusCode and triggers expected fallbacks/retries", async () => {
    await withSilencedWarn(async () => {
      // Numeric, numeric-string, status-field, symbolic, and unmapped SSE codes
      const statusCases: Array<[Record<string, unknown>, number | undefined]> =
        [
          [sseFailedEvent({ code: 400, message: "Bad request" }), 400],
          [sseErrorEvent({ code: 413, message: "Too large" }), 413],
          [sseFailedEvent({ code: 422, message: "Unprocessable" }), 422],
          [
            sseErrorEvent({ error: { code: 429, message: "Rate limited" } }),
            429,
          ],
          [sseFailedEvent({ code: 500, message: "Internal error" }), 500],
          [sseErrorEvent({ code: 503, message: "Unavailable" }), 503],
          [sseErrorEvent({ code: "400", message: "Bad request string" }), 400],
          [sseFailedEvent({ code: " 413 ", message: "Large string" }), 413],
          [
            sseErrorEvent({
              error: { code: "422", message: "Validation string" },
            }),
            422,
          ],
          [sseFailedEvent({ code: "502", message: "Bad gateway" }), 502],
          [
            sseFailedEvent({
              code: "provider_error",
              status: 503,
              message: "Status fallback",
            }),
            503,
          ],
          [sseErrorEvent({ status: 504, message: "Top-level status" }), 504],
          [
            sseFailedEvent({
              code: "  Payload_Too_Large ",
              message: "Too big",
            }),
            413,
          ],
          [
            sseErrorEvent({
              code: "INVALID_REQUEST_ERROR",
              message: "Invalid request",
            }),
            400,
          ],
          [
            sseFailedEvent({
              code: "unprocessable_entity",
              message: "Bad schema",
            }),
            422,
          ],
          [
            sseErrorEvent({
              code: "service_unavailable",
              message: "Upstream unavailable",
            }),
            503,
          ],
          [
            sseErrorEvent({ code: "too_many_requests", message: "Slow down" }),
            429,
          ],
          [sseErrorEvent({ code: 404, message: "Not found" }), undefined],
        ];

      for (const [event, expectedStatus] of statusCases) {
        await expectStreamFailureStatus(event, expectedStatus);
      }

      // Verify SSE symbolic/numeric codes actually drive retry (429) and fallback (413/400/422)
      const delays: number[] = [];
      const { requests, client } = mockModelClient((_req, attempt) => ({
        async *getFullResponsesStream() {
          if (attempt === 1) {
            yield {
              type: "error",
              code: "too_many_requests",
              message: "Rate limited",
            };
            return;
          }
          if (attempt === 2) {
            yield {
              type: "response.failed",
              response: {
                error: {
                  code: "payload_too_large",
                  message: "Image payload too big",
                },
              },
            };
            return;
          }
          if (attempt === 3) {
            yield {
              type: "error",
              code: "unprocessable_entity",
              message: "Unsupported reasoning effort",
            };
            return;
          }
          yield {
            type: "response.output_text.delta",
            delta: "Recovered from SSE failures",
          };
        },
      }));

      const fallbackAgent = makeAgent(client, {
        modelReasoningEffort: "high",
        rateLimitMaxRetries: 2,
        rateLimitBaseDelayMs: 50,
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

      const answer = await fallbackAgent.reply(
        replyReq(imageMessage("Alice: [photo] explain"), {
          sessionId: "tg:-3001",
        }),
      );
      expect(answer).toBe("Recovered from SSE failures");
      expect(delays).toHaveLength(1);
      expect(requests).toHaveLength(4);
      // Attempt 1 & 2 have image + reasoning (retried after 429)
      expect(JSON.stringify(requests[0]?.input)).toContain("input_image");
      expect(JSON.stringify(requests[1]?.input)).toContain("input_image");
      expect(requests[1]?.reasoning).toEqual({ effort: "high" });
      // Attempt 3 stripped image after symbolic 413, kept reasoning
      expect(JSON.stringify(requests[2]?.input)).not.toContain("input_image");
      expect(requests[2]?.reasoning).toEqual({ effort: "high" });
      // Attempt 4 stripped reasoning after symbolic 422
      expect(JSON.stringify(requests[3]?.input)).not.toContain("input_image");
      expect(requests[3]?.reasoning).toBeUndefined();
    });
  });

  test("wraps client tools with nextTurnParams.input steering, composes with existing hooks, and avoids double-consumption across tools", async () => {
    const steeringQueue: Array<{ role: "user"; content: string }[]> = [
      [{ role: "user", content: "[Follow-up message]\nAlice: also check B" }],
    ];
    let existingHookCalls = 0;

    const toolA = tool({
      name: "tool_a",
      description: "First tool with existing nextTurnParams.input",
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => `result:${q}`,
      nextTurnParams: {
        input: (_params, context) => {
          existingHookCalls += 1;
          const items = Array.isArray(context.input) ? context.input : [];
          return [
            ...items,
            {
              type: "message" as const,
              role: "user" as const,
              content: "from-existing-hook",
            },
          ];
        },
      },
    });
    const toolB = tool({
      name: "tool_b",
      description: "Second tool in same round",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => `item:${id}`,
    });

    const toolRegistry = makeToolRegistry([toolA, toolB], {
      maxSteps: 4,
      timeoutMs: 5_000,
      capabilities: { webSearch: true },
    });

    let computedNextInput: unknown;
    const { client } = mockTextClient(async (request) => {
      const computed = await executeNextTurnParamsFunctions(
        [
          { id: "c1", name: "tool_a", arguments: { q: "x" } },
          { id: "c2", name: "tool_b", arguments: { id: "y" } },
        ],
        [...(request.tools ?? [])],
        { input: request.input },
      );
      computedNextInput = computed.input;
      return "Steered final answer";
    });
    const agent = makeAgent(client, { toolRegistry });

    const answer = await agent.reply(
      replyReq("[Triggering message]\nAlice: check A", {
        toolContext: createSampleToolContext({ messageId: 1, senderId: 10 }),
        consumeSteeringMessages: async () => steeringQueue.shift() ?? [],
      }),
    );

    expect(answer).toBe("Steered final answer");
    expect(existingHookCalls).toBe(1);
    expect(computedNextInput).toEqual([
      {
        type: "message",
        role: "user",
        content: "[Triggering message]\nAlice: check A",
      },
      { type: "message", role: "user", content: "from-existing-hook" },
      {
        type: "message",
        role: "user",
        content: "[Follow-up message]\nAlice: also check B",
      },
    ]);
  });

  test("preserves consumed steering messages across 429 retry and strips steered images on vision fallback", async () => {
    const steeringQueue: Array<AgentReplyRequest["messages"]> = [
      imageMessage(
        "[Follow-up message]\nAlice: [photo] see this",
        "data:image/png;base64,STEERED",
      ),
    ];
    const searchTool = tool({
      name: "web_search",
      description: "Read-only search",
      inputSchema: z.object({ query: z.string() }),
      execute: async () => "ok",
    });
    const toolRegistry = makeToolRegistry([searchTool], {
      maxSteps: 4,
      timeoutMs: 5_000,
      capabilities: { webSearch: true },
    });

    await withSilencedWarn(async () => {
      const { requests, client } = mockTextClient(async (request, attempt) => {
        if (attempt === 1) {
          // Simulate tool round consuming the multimodal steering message, then hitting 429.
          await executeNextTurnParamsFunctions(
            [{ id: "c1", name: "web_search", arguments: { query: "q" } }],
            [...(request.tools ?? [])],
            { input: request.input },
          );
          throw httpError(429, "Rate limited");
        }
        if (attempt === 2) {
          // Attempt 2 retries with the steered image still present, then gets 400 vision rejection.
          throw httpError(400, "Images unsupported");
        }
        return "Recovered with stripped steered image";
      });

      const agent = makeAgent(client, {
        toolRegistry,
        rateLimitMaxRetries: 2,
        rateLimitBaseDelayMs: 1,
        sleep: async () => {},
      });

      const answer = await agent.reply(
        replyReq("[Triggering message]\nAlice: check this", {
          toolContext: createSampleToolContext({ messageId: 1, senderId: 10 }),
          consumeSteeringMessages: async () => steeringQueue.shift() ?? [],
        }),
      );

      expect(answer).toBe("Recovered with stripped steered image");
      expect(requests).toHaveLength(3);
      // Attempt 1 had only the initial text-only prompt.
      expect(requests[0]?.input).toHaveLength(1);
      // Attempt 2 (after 429) retained the previously consumed steered message WITH its image.
      expect(requests[1]?.input).toHaveLength(2);
      expect(JSON.stringify(requests[1]?.input[1])).toContain("input_image");
      expect(JSON.stringify(requests[1]?.input[1])).toContain("STEERED");
      // Attempt 3 (after 400 vision rejection) retained the steered message with image stripped.
      expect(requests[2]?.input).toHaveLength(2);
      expect(JSON.stringify(requests[2]?.input[1])).not.toContain(
        "input_image",
      );
      expect(JSON.stringify(requests[2]?.input[1])).toContain(
        "[image omitted: model could not process attached image]",
      );
    });
  });

  test("emits per-stage telemetry including toolSteps, TTFT, and OpenRouter usage metadata", async () => {
    const client: ModelClient = {
      callModel: () => ({
        async *getFullResponsesStream() {
          yield { type: "turn.start", turnNumber: 0 };
          yield {
            type: "tool.result",
            toolCallId: "call_1",
            source: "client",
            result: { ok: true },
          };
          yield {
            type: "tool.result",
            toolCallId: "call_2",
            source: "mcp",
            result: { ok: true },
          };
          yield { type: "turn.start", turnNumber: 1 };
          yield { type: "response.output_text.delta", delta: "Done " };
          yield { type: "response.output_text.delta", delta: "now." };
        },
        async getText() {
          return "Done now.";
        },
        async getUsage() {
          return {
            inputTokens: 420,
            cachedTokens: 300,
            reasoningTokens: 45,
            outputTokens: 60,
            cost: 0.0031,
          };
        },
        async getResponse() {
          return {
            model: "deepseek/deepseek-v4.1-flash",
            serviceTier: "priority",
            openrouterMetadata: {
              endpoints: {
                available: [
                  { model: "m", provider: "Fireworks", selected: true },
                ],
              },
            },
          };
        },
      }),
    };

    const toolRegistry = makeToolRegistry([], {
      maxSteps: 4,
      timeoutMs: 10_000,
      mcpToolCount: 1,
      mcpLazyDiscoveryTriggered: true,
      mcpLazyDiscoveryCount: 1,
      mcpLazyDiscoveryMs: 12,
      capabilities: { mcp: true },
    });
    const agent = makeAgent(client, { toolRegistry });

    let captured: AgentReplyTelemetry | undefined;
    const answer = await agent.reply(
      replyReq("Alice: run tools", {
        toolContext: createSampleToolContext({ messageId: 1, senderId: 10 }),
        onTelemetry: (telemetry) => {
          captured = telemetry;
        },
      }),
    );

    expect(answer).toBe("Done now.");
    expect(captured).toBeDefined();
    expect(captured!.toolResolveMs).toBeGreaterThanOrEqual(0);
    expect(captured!.mcpToolCount).toBe(1);
    expect(captured!.mcpLazyDiscoveryTriggered).toBe(true);
    expect(captured!.mcpLazyDiscoveryMs).toBe(12);
    expect(captured!.llmTtftMs).toBeGreaterThanOrEqual(0);
    expect(captured!.llmTotalMs).toBeGreaterThanOrEqual(captured!.llmTtftMs!);
    expect(captured!.toolSteps).toBe(2);
    expect(captured!.usage).toEqual({
      model: "deepseek/deepseek-v4.1-flash",
      inputTokens: 420,
      cachedTokens: 300,
      reasoningTokens: 45,
      outputTokens: 60,
      cost: 0.0031,
      serviceTier: "priority",
      provider: "Fireworks",
    });
  });

  test("emits partial telemetry when model call throws", async () => {
    const agent = makeAgent({
      callModel: () => ({
        async *getFullResponsesStream() {
          yield { type: "turn.start", turnNumber: 0 };
          throw new Error("boom");
        },
      }),
    });

    let captured: AgentReplyTelemetry | undefined;
    await expect(
      agent.reply(
        replyReq("hi", {
          onTelemetry: (telemetry) => {
            captured = telemetry;
          },
        }),
      ),
    ).rejects.toThrow("boom");

    expect(captured).toBeDefined();
    expect(captured!.failedStage).toBe("llm");
    expect(captured!.llmTtftMs).toBeUndefined();
    expect(captured!.llmTotalMs).toBeGreaterThanOrEqual(0);
    expect(captured!.usage.model).toBe(DEFAULT_MODEL);
  });

  test("preserves this-binding on class-instance ModelResult getUsage/getResponse methods", async () => {
    class FakeModelResult {
      private readonly usageData = {
        inputTokens: 120,
        cachedTokens: 80,
        reasoningTokens: 10,
        outputTokens: 30,
        cost: 0.0012,
      };
      private readonly responseData = {
        model: "anthropic/claude-sonnet-4.5",
        serviceTier: "priority",
        openrouterMetadata: {
          endpoints: {
            available: [{ model: "m", provider: "Anthropic", selected: true }],
          },
        },
      };

      async getText(): Promise<string> {
        return "Bound result";
      }
      async getUsage() {
        return this.usageData;
      }
      async getResponse() {
        return this.responseData;
      }
    }

    const agent = makeAgent({ callModel: () => new FakeModelResult() });

    let captured: AgentReplyTelemetry | undefined;
    expect(
      await agent.reply(
        replyReq("hi", {
          onTelemetry: (telemetry) => {
            captured = telemetry;
          },
        }),
      ),
    ).toBe("Bound result");
    expect(captured?.usage).toEqual({
      model: "anthropic/claude-sonnet-4.5",
      inputTokens: 120,
      cachedTokens: 80,
      reasoningTokens: 10,
      outputTokens: 30,
      cost: 0.0012,
      serviceTier: "priority",
      provider: "Anthropic",
    });
  });

  test("skips getUsage/getResponse on stream idle timeout so stalled runs reject promptly", async () => {
    let usageCalled = false;
    let responseCalled = false;
    const agent = makeAgent(
      {
        callModel: () => ({
          getFullResponsesStream: () => ({
            [Symbol.asyncIterator]: () => ({
              next: () => new Promise<IteratorResult<unknown>>(() => {}),
            }),
          }),
          async getUsage() {
            usageCalled = true;
            return new Promise<never>(() => {});
          },
          async getResponse() {
            responseCalled = true;
            return new Promise<never>(() => {});
          },
        }),
      },
      { streamIdleTimeoutMs: 25 },
    );

    let captured: AgentReplyTelemetry | undefined;
    await expect(
      agent.reply(
        replyReq("hi", {
          onTelemetry: (telemetry) => {
            captured = telemetry;
          },
        }),
      ),
    ).rejects.toThrow("stalled");

    expect(usageCalled).toBe(false);
    expect(responseCalled).toBe(false);
    expect(captured?.failedStage).toBe("llm");
    expect(captured?.usage.model).toBe(DEFAULT_MODEL);
  });

  test("reports failedStage tool_resolve when toolRegistry.resolveForReply throws", async () => {
    const toolRegistry: ToolRegistry = {
      async resolveForReply() {
        throw new Error("registry boom");
      },
      async testMcpServer() {
        return null;
      },
    };
    const agent = makeAgent(
      {
        callModel() {
          throw new Error("should not call model");
        },
      },
      { toolRegistry },
    );

    let captured: AgentReplyTelemetry | undefined;
    await expect(
      agent.reply(
        replyReq("hi", {
          toolContext: createSampleToolContext({ messageId: 1, senderId: 10 }),
          onTelemetry: (telemetry) => {
            captured = telemetry;
          },
        }),
      ),
    ).rejects.toThrow("registry boom");

    expect(captured?.failedStage).toBe("tool_resolve");
    expect(captured?.toolResolveMs).toBeGreaterThanOrEqual(0);
    expect(captured?.llmTotalMs).toBe(0);
  });

  test("pickReaction uses compaction profile, separate session/cacheKey, no tools, no prefixGuard touch, and parses emoji choices", async () => {
    const prefixGuard = new PromptPrefixGuard({ mode: "throw" });
    const responses = ["🔥", "❤️", "NONE", "not an emoji 🚀"];
    const { requests, client } = mockTextClient(
      (_req, attempt) => responses[attempt - 1] ?? "NONE",
    );

    const agent = makeAgent(client, {
      model: "openai/gpt-5.4",
      compactionModel: "google/gemini-2.5-flash",
      compactionProvider: "google-ai-studio",
      compactionProviderAllowFallbacks: false,
      compactionReasoningEffort: "none",
      compactionServiceTier: "flex",
      prefixGuard,
    });

    expect(
      await agent.pickReaction!({ threadKey: "-1001", prompt: "Msg 1" }),
    ).toBe("🔥");
    expect(
      await agent.pickReaction!({ threadKey: "-1001", prompt: "Msg 2" }),
    ).toBe("❤");
    expect(
      await agent.pickReaction!({ threadKey: "-1001", prompt: "Msg 3" }),
    ).toBeNull();
    expect(
      await agent.pickReaction!({ threadKey: "-1001", prompt: "Msg 4" }),
    ).toBeNull();

    expect(requests).toHaveLength(4);
    expect(requests[0]).toMatchObject({
      model: "google/gemini-2.5-flash",
      provider: {
        order: ["google-ai-studio"],
        only: ["google-ai-studio"],
        allowFallbacks: false,
      },
      reasoning: { enabled: false },
      serviceTier: "flex",
      sessionId: "tg:-1001:proactive-react",
      promptCacheKey: "tg:proactive:react",
    });
    expect(requests[0]!.tools).toBeUndefined();
    expect(prefixGuard.snapshotThread("-1001")).toBeUndefined();
  });

  test("pickReaction falls back without reasoning override on 400/422 rejection", async () => {
    await withSilencedWarn(async () => {
      const { requests, client } = mockTextClient((_req, attempt) => {
        if (attempt === 1) {
          throw httpError(400, "Reasoning not supported");
        }
        return "👍";
      });
      const agent = makeAgent(client, {
        compactionReasoningEffort: "low",
      });

      const emoji = await agent.pickReaction!({
        threadKey: "-1009",
        prompt: "Nice job",
      });
      expect(emoji).toBe("👍");
      expect(requests).toHaveLength(2);
      expect(requests[0]!.reasoning).toEqual({ effort: "low" });
      expect(requests[1]!.reasoning).toBeUndefined();
    });
  });

  test("suppressPrefixCommitOn prevents PromptPrefixGuard commit on [[SKIP]] while committing normal answers", async () => {
    const prefixGuard = new PromptPrefixGuard({ mode: "throw" });
    const answers = ["First answer", "[[SKIP]]", "Normal second answer"];
    const { client } = mockTextClient(
      (_req, attempt) => answers[attempt - 1] ?? "ok",
    );
    const agent = makeAgent(client, { prefixGuard });

    // Turn 1: normal reply commits 1 message
    expect(
      await agent.reply(
        replyReq([{ role: "user", content: "Alice: hi" }], {
          suppressPrefixCommitOn: isProactiveSkipResponse,
        }),
      ),
    ).toBe("First answer");
    const afterTurn1 = prefixGuard.snapshotThread("-1001");
    expect(afterTurn1?.messageHashes).toHaveLength(1);

    // Turn 2: proactive veto [[SKIP]] with 3 messages must NOT commit
    expect(
      await agent.reply(
        replyReq(
          [
            { role: "user", content: "Alice: hi" },
            { role: "assistant", content: "First answer" },
            { role: "user", content: "Bob: maybe proactive\n\n[guidance]" },
          ],
          { suppressPrefixCommitOn: isProactiveSkipResponse },
        ),
      ),
    ).toBe("[[SKIP]]");
    expect(prefixGuard.snapshotThread("-1001")).toEqual(afterTurn1);

    // Turn 3: normal reply with different 3rd message succeeds and commits 3 messages
    expect(
      await agent.reply(
        replyReq(
          [
            { role: "user", content: "Alice: hi" },
            { role: "assistant", content: "First answer" },
            { role: "user", content: "Bob: maybe proactive\nCara: @bot help" },
          ],
          { suppressPrefixCommitOn: isProactiveSkipResponse },
        ),
      ),
    ).toBe("Normal second answer");
    expect(prefixGuard.snapshotThread("-1001")?.messageHashes).toHaveLength(3);
  });
});
