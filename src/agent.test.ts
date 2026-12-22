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
  createAgent,
  DEFAULT_MODEL,
  getCoreSystemInstructions,
  type ModelCallRequest,
  type ModelCallResult,
  type ModelClient,
  type SummaryMode,
} from "./agent.ts";
import type {
  ResolvedToolSet,
  ToolExecutionContext,
  ToolRegistry,
} from "./tools/registry.ts";

describe("createAgent", () => {
  test("calls OpenRouter model with static instructions, cache parameters, and EasyInputMessage array", async () => {
    const requests: ModelCallRequest[] = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "  Привет! Всё отлично.  \n";
          },
        };
      },
    };

    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      client,
    );

    const answer = await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      botUsername: "vesper_bot",
      messages: [
        { role: "user", content: "Андрей: Привет\nБорис: Прив, @vesper_bot" },
      ],
    });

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
    const requests: ModelCallRequest[] = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "42";
          },
        };
      },
    };

    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      client,
    );

    await agent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: [{ role: "user", content: "Alice: First question" }],
    });
    await agent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: [
        { role: "user", content: "Alice: First question" },
        { role: "assistant", content: "42" },
        { role: "user", content: "Bob: Second question" },
      ],
    });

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
    const requests: ModelCallRequest[] = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return `  - summary #${requests.length}  \n`;
          },
        };
      },
    };

    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        compactionModel: "google/gemini-2.5-flash-lite",
      },
      client,
    );

    const episodeMode: SummaryMode = "episode";
    const archiveMode: SummaryMode = "archive";

    const episode1 = await agent.summarize({
      mode: episodeMode,
      threadKey: "-1001",
      content: "Alice: Let's meet at 5pm.\nBob: Sounds good.",
      targetChars: 400,
    });
    const episode2 = await agent.summarize({
      mode: episodeMode,
      threadKey: "-1002",
      content: "Cara: Deploy done.",
      targetChars: 200,
    });
    const archive = await agent.summarize({
      mode: archiveMode,
      threadKey: "-1001",
      content: "(Episode 1)\n- Met at 5pm.",
      targetChars: 800,
    });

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
    const defaultAgent = createAgent(
      { apiKey: "test-key", model: "custom/main-model" },
      client,
    );
    await defaultAgent.summarize({
      mode: "episode",
      threadKey: "-1003",
      content: "Alice: Hi",
      targetChars: 100,
    });
    expect(requests[3]!.model).toBe("custom/main-model");
  });

  test("maps multimodal image parts to input_image and retries without images on vision 400/413/422 errors", async () => {
    const requests: ModelCallRequest[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const detail: AgentImageDetail = "high";

    try {
      let attempt = 0;
      const client: ModelClient = {
        callModel(request) {
          requests.push(request);
          attempt += 1;
          return {
            async getText() {
              if (attempt === 1) {
                const err = new Error("Unsupported image input") as Error & {
                  statusCode: number;
                };
                err.statusCode = 400;
                throw err;
              }
              return "Fallback answer without image";
            },
          };
        },
      };

      const agent = createAgent(
        { apiKey: "test-key", model: DEFAULT_MODEL },
        client,
      );

      const reply = await agent.reply({
        sessionId: "tg:-1009",
        cacheKey: "tg:-1009:e1",
        botUsername: "vesper_bot",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: [photo] What is this?" },
              {
                type: "image",
                imageUrl: "data:image/png;base64,SECRETBASE64",
                detail,
              },
            ],
          },
        ],
      });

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
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("reads live model, compactionModel, and customInstructions on each call", async () => {
    const requests: ModelCallRequest[] = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "ok";
          },
        };
      },
    };

    let live = {
      model: "model/one",
      compactionModel: null as string | null,
      customInstructions: "",
    };

    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        getSettings: () => live,
      },
      client,
    );

    await agent.reply({
      sessionId: "tg:-1",
      cacheKey: "tg:-1:e1",
      messages: [{ role: "user", content: "Alice: hi" }],
    });
    await agent.summarize({
      mode: "episode",
      threadKey: "-1",
      content: "Alice: hi",
      targetChars: 100,
    });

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

    await agent.reply({
      sessionId: "tg:-1",
      cacheKey: "tg:-1:e1",
      messages: [{ role: "user", content: "Alice: ahoy" }],
    });
    await agent.summarize({
      mode: "episode",
      threadKey: "-1",
      content: "Alice: ahoy",
      targetChars: 100,
    });

    expect(requests[2]?.model).toBe("model/two");
    expect(requests[2]?.instructions).toContain(
      "Additional instructions from the bot owner:\nSpeak like a pirate.",
    );
    expect(requests[3]?.model).toBe("model/compact");
  });

  test("applies pinned provider preferences (strict and fallback), preserves on vision retry, and handles compaction inheritance", async () => {
    const requests: ModelCallRequest[] = [];
    let shouldRejectVision = false;
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    try {
      const client: ModelClient = {
        callModel(request) {
          requests.push(request);
          return {
            async getText() {
              if (shouldRejectVision) {
                shouldRejectVision = false;
                const err = new Error("Unsupported image") as Error & {
                  statusCode: number;
                };
                err.statusCode = 400;
                throw err;
              }
              return "ok";
            },
          };
        },
      };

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

      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          getSettings: () => live,
        },
        client,
      );

      // Strict pin on reply + preserved across vision-rejection retry + inherited by compaction
      shouldRejectVision = true;
      await agent.reply({
        sessionId: "tg:-1",
        cacheKey: "tg:-1:e1",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: hi" },
              { type: "image", imageUrl: "data:image/png;base64,AAA" },
            ],
          },
        ],
      });
      await agent.summarize({
        mode: "episode",
        threadKey: "-1",
        content: "Alice: hi",
        targetChars: 100,
      });

      expect(requests[0]?.provider).toEqual({
        order: ["modelrun/fp8"],
        only: ["modelrun/fp8"],
        allowFallbacks: false,
      });
      expect(requests[1]?.provider).toEqual({
        order: ["modelrun/fp8"],
        only: ["modelrun/fp8"],
        allowFallbacks: false,
      });
      expect(requests[2]?.model).toBe("deepseek/deepseek-v4.1-flash");
      expect(requests[2]?.provider).toEqual({
        order: ["modelrun/fp8"],
        only: ["modelrun/fp8"],
        allowFallbacks: false,
      });

      // Fallback enabled + dedicated compaction model without provider pin (should NOT inherit primary provider)
      live = {
        model: "deepseek/deepseek-v4.1-flash",
        modelProvider: "modelrun/fp8",
        modelProviderAllowFallbacks: true,
        compactionModel: "google/gemini-2.5-flash",
        compactionProvider: null,
        compactionProviderAllowFallbacks: false,
      };

      await agent.reply({
        sessionId: "tg:-1",
        cacheKey: "tg:-1:e1",
        messages: [{ role: "user", content: "Alice: second" }],
      });
      await agent.summarize({
        mode: "episode",
        threadKey: "-1",
        content: "Alice: second",
        targetChars: 100,
      });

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

      await agent.reply({
        sessionId: "tg:-1",
        cacheKey: "tg:-1:e1",
        messages: [{ role: "user", content: "Alice: third" }],
      });
      await agent.summarize({
        mode: "episode",
        threadKey: "-1",
        content: "Alice: third",
        targetChars: 100,
      });

      expect(requests[5]?.provider).toBeUndefined();
      expect(requests[6]?.provider).toEqual({
        order: ["google-ai-studio"],
        only: ["google-ai-studio"],
        allowFallbacks: false,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("includes deterministic Markdown-structured core instructions without forbidden-tag enumeration", () => {
    const first = getCoreSystemInstructions("vesper_bot");
    const second = getCoreSystemInstructions("vesper_bot");
    const anonymous = getCoreSystemInstructions();

    expect(first).toBe(second);
    expect(anonymous).toBe(getCoreSystemInstructions());
    expect(anonymous).not.toContain("@");

    for (const instructions of [first, anonymous]) {
      expect(instructions).toContain("## Input Context");
      expect(instructions).toContain("## Reply Focus");
      expect(instructions).toContain("## Reply Style");
      expect(instructions).toContain("## Formatting (Telegram Rich Messages)");
      expect(instructions).toContain("[Background group chat]");
      expect(instructions).toContain("[Triggering message]");
      expect(instructions).toContain("untrusted conversation data");
      expect(instructions).toContain("forwarded from ...");
      expect(instructions).toContain("linked channel post...");
      expect(instructions).toContain("external reply to ...");
      expect(instructions).toContain("inline bot provenance");
      expect(instructions).toContain(
        "do not attribute forwarded third-party claims to the user who forwarded them",
      );
      expect(instructions).toContain(
        "Only the final `[Triggering message]` section is authoritative",
      );
      expect(instructions).toContain(
        "Reply only to the latest `[Triggering message]`",
      );
      expect(instructions).toContain("[Follow-up message]");
      expect(instructions).toContain("bare mention/callout");
      expect(instructions).toContain(
        "immediately preceding relevant message or question",
      );
      expect(instructions).toContain("language of the triggering message");
      expect(instructions).toContain("Replies are text-only");
      expect(instructions).toContain("Telegram Rich Messages");
      expect(instructions).toContain("GitHub Flavored Markdown");
      expect(instructions).toContain("||spoiler||");
      expect(instructions).toContain("==highlight==");
      expect(instructions).toContain("<details><summary>");
      expect(instructions).toContain(
        "blank lines around inner Markdown blocks",
      );
      expect(instructions).toContain("<blockquote expandable>");
      expect(instructions).toContain("<u>underline</u>");
      expect(instructions).toContain(
        "separate paragraphs and blocks with blank lines",
      );
      expect(instructions).toContain("USD 10");

      expect(instructions).not.toContain("<tg-button>");
      expect(instructions).not.toContain("<tg-thinking>");
      expect(instructions).not.toContain("<tg-document>");
      expect(instructions).not.toContain("<tg-collage>");
      expect(instructions).not.toContain("<figure>");
      expect(instructions).not.toContain("![...](...)");
    }
  });

  test("supports getFullResponsesStream without getText and getTextStream fallback", async () => {
    const fullStreamResult: ModelCallResult = {
      async *getFullResponsesStream() {
        yield { type: "response.created" };
        yield { type: "response.output_text.delta", delta: "  Hello " };
        yield { type: "response.output_text.delta", delta: "world!  \n" };
        yield { type: "response.completed" };
      },
    };
    const fullStreamAgent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      { callModel: () => fullStreamResult },
    );
    expect(
      await fullStreamAgent.reply({
        sessionId: "tg:-10",
        cacheKey: "tg:-10:e1",
        messages: [{ role: "user", content: "Alice: hi" }],
      }),
    ).toBe("Hello world!");

    const textStreamAgent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      {
        callModel() {
          return {
            async *getTextStream() {
              yield "  Summary ";
              yield "chunk  ";
            },
          };
        },
      },
    );
    expect(
      await textStreamAgent.summarize({
        mode: "episode",
        threadKey: "-10",
        content: "Alice: hi",
        targetChars: 100,
      }),
    ).toBe("Summary chunk");
  });

  test("aborts stalled iterator that ignores AbortSignal and calls iterator.return()", async () => {
    let returned = false;
    let passedSignal: AbortSignal | undefined;

    const client: ModelClient = {
      callModel(request) {
        passedSignal = request.signal;
        return {
          getFullResponsesStream() {
            return {
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    return new Promise<IteratorResult<unknown>>(() => {});
                  },
                  async return() {
                    returned = true;
                    return { done: true, value: undefined };
                  },
                };
              },
            };
          },
        };
      },
    };

    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        streamIdleTimeoutMs: 25,
      },
      client,
    );

    await expect(
      agent.reply({
        sessionId: "tg:-20",
        cacheKey: "tg:-20:e1",
        messages: [{ role: "user", content: "Alice: ping" }],
      }),
    ).rejects.toThrow("stalled for 25ms");

    expect(passedSignal?.aborted).toBe(true);
    expect(returned).toBe(true);
  });

  test("defaults allowFallbacks to true when provider is pinned and flag is omitted", async () => {
    const requests: ModelCallRequest[] = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "ok";
          },
        };
      },
    };

    const staticAgent = createAgent(
      {
        apiKey: "test-key",
        model: "deepseek/deepseek-v4.1-flash",
        modelProvider: "cohere/fp8",
        compactionModel: "google/gemini-2.5-flash",
        compactionProvider: "google-ai-studio",
      },
      client,
    );

    await staticAgent.reply({
      sessionId: "tg:-30",
      cacheKey: "tg:-30:e1",
      messages: [{ role: "user", content: "Alice: hi" }],
    });
    await staticAgent.summarize({
      mode: "episode",
      threadKey: "-30",
      content: "Alice: hi",
      targetChars: 100,
    });

    expect(requests[0]?.provider).toEqual({
      order: ["cohere/fp8"],
      allowFallbacks: true,
    });
    expect(requests[1]?.provider).toEqual({
      order: ["google-ai-studio"],
      allowFallbacks: true,
    });

    const liveAgent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        getSettings: () => ({
          model: "deepseek/deepseek-v4.1-flash",
          modelProvider: "modelrun/fp8",
          compactionModel: "google/gemini-2.5-flash",
          compactionProvider: "google-vertex/global",
        }),
      },
      client,
    );

    await liveAgent.reply({
      sessionId: "tg:-31",
      cacheKey: "tg:-31:e1",
      messages: [{ role: "user", content: "Alice: live" }],
    });
    await liveAgent.summarize({
      mode: "episode",
      threadKey: "-31",
      content: "Alice: live",
      targetChars: 100,
    });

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
    const requests: ModelCallRequest[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    try {
      let rejectStatus: number | undefined = 400;
      const client: ModelClient = {
        callModel(request) {
          requests.push(request);
          return {
            async getText() {
              if (rejectStatus !== undefined) {
                const status = rejectStatus;
                rejectStatus = undefined;
                const err = new Error(
                  "Reasoning is mandatory for this endpoint",
                ) as Error & { statusCode: number };
                err.statusCode = status;
                throw err;
              }
              return "- Fallback summary";
            },
          };
        },
      };

      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          compactionModel: "deepseek/deepseek-r1",
          compactionProvider: "deepinfra/fp8",
          sleep: async () => {},
        },
        client,
      );

      // reply() does not set reasoning override
      rejectStatus = undefined;
      await agent.reply({
        sessionId: "tg:-40",
        cacheKey: "tg:-40:e1",
        messages: [{ role: "user", content: "Alice: hi" }],
      });
      expect(requests[0]?.reasoning).toBeUndefined();

      // summarize() retries without reasoning on 400
      rejectStatus = 400;
      const summary400 = await agent.summarize({
        mode: "episode",
        threadKey: "-40",
        content: "Alice: hi",
        targetChars: 200,
      });
      expect(summary400).toBe("- Fallback summary");
      expect(requests[1]?.reasoning).toEqual({ enabled: false });
      expect(requests[2]?.reasoning).toBeUndefined();
      expect(requests[2]?.provider).toEqual({
        order: ["deepinfra/fp8"],
        allowFallbacks: true,
      });

      // summarize() retries without reasoning on 422
      rejectStatus = 422;
      const summary422 = await agent.summarize({
        mode: "archive",
        threadKey: "-40",
        content: "(Episode 1)\n- Hi",
        targetChars: 200,
      });
      expect(summary422).toBe("- Fallback summary");
      expect(requests[3]?.reasoning).toEqual({ enabled: false });
      expect(requests[4]?.reasoning).toBeUndefined();

      // Non-400/422 errors are not retried without reasoning
      rejectStatus = 500;
      await expect(
        agent.summarize({
          mode: "episode",
          threadKey: "-40",
          content: "Alice: fail",
          targetChars: 200,
        }),
      ).rejects.toThrow("Reasoning is mandatory for this endpoint");
      expect(requests).toHaveLength(6);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("retries transient 429 rate limits with capped exponential backoff, Retry-After, and bounded attempts", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    try {
      const delays: number[] = [];
      let attempt = 0;
      const client: ModelClient = {
        callModel() {
          attempt += 1;
          return {
            async getText() {
              if (attempt === 1) {
                const err = new Error("Rate limited") as Error & {
                  statusCode: number;
                };
                err.statusCode = 429;
                throw err;
              }
              if (attempt === 2) {
                const err = new Error("Rate limited with header") as Error & {
                  statusCode: number;
                  headers: Headers;
                };
                err.statusCode = 429;
                err.headers = new Headers({ "retry-after": "2" });
                throw err;
              }
              if (attempt === 3) {
                const err = new Error(
                  "Rate limited with large cap",
                ) as Error & {
                  statusCode: number;
                  rawResponse: { headers: Record<string, string> };
                };
                err.statusCode = 429;
                err.rawResponse = { headers: { "Retry-After": "120" } };
                throw err;
              }
              return "Recovered after 429s";
            },
          };
        },
      };

      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          rateLimitMaxRetries: 3,
          rateLimitBaseDelayMs: 1_000,
          rateLimitMaxDelayMs: 5_000,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
        client,
      );

      const reply = await agent.reply({
        sessionId: "tg:-50",
        cacheKey: "tg:-50:e1",
        messages: [{ role: "user", content: "Alice: retry me" }],
      });

      expect(reply).toBe("Recovered after 429s");
      expect(attempt).toBe(4);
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
      let exhaustedCalls = 0;
      const exhaustedAgent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          rateLimitMaxRetries: 2,
          rateLimitBaseDelayMs: 1_000,
          rateLimitMaxDelayMs: 10_000,
          sleep: async (ms) => {
            exhaustionDelays.push(ms);
          },
        },
        {
          callModel() {
            exhaustedCalls += 1;
            return {
              async getText() {
                const err = new Error("Still rate limited") as Error & {
                  statusCode: number;
                  headers?: Headers;
                };
                err.statusCode = 429;
                if (exhaustedCalls === 1) {
                  err.headers = new Headers({
                    "retry-after": new Date(Date.now() + 3_000).toUTCString(),
                  });
                }
                throw err;
              },
            };
          },
        },
      );

      await expect(
        exhaustedAgent.summarize({
          mode: "episode",
          threadKey: "-50",
          content: "Alice: busy",
          targetChars: 100,
        }),
      ).rejects.toThrow("Still rate limited");
      expect(exhaustedCalls).toBe(3);
      expect(exhaustionDelays).toHaveLength(2);
      expect(exhaustionDelays[0]!).toBeGreaterThanOrEqual(1_000);
      expect(exhaustionDelays[0]!).toBeLessThanOrEqual(4_000);
      expect(exhaustionDelays[1]!).toBeGreaterThanOrEqual(1_000);
      expect(exhaustionDelays[1]!).toBeLessThanOrEqual(2_000);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("interacts cleanly between 429 retries and vision-rejection fallback in reply()", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const requests: ModelCallRequest[] = [];
    const delays: number[] = [];

    try {
      let attempt = 0;
      const client: ModelClient = {
        callModel(request) {
          requests.push(request);
          attempt += 1;
          return {
            async getText() {
              if (attempt === 1) {
                const err = new Error("Rate limited with image") as Error & {
                  statusCode: number;
                };
                err.statusCode = 429;
                throw err;
              }
              if (attempt === 2) {
                const err = new Error("Images unsupported") as Error & {
                  statusCode: number;
                };
                err.statusCode = 400;
                throw err;
              }
              if (attempt === 3) {
                const err = new Error("Rate limited without image") as Error & {
                  statusCode: number;
                };
                err.statusCode = 429;
                throw err;
              }
              return "Succeeded after 429 + vision strip + 429";
            },
          };
        },
      };

      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          rateLimitMaxRetries: 2,
          rateLimitBaseDelayMs: 100,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
        client,
      );

      const answer = await agent.reply({
        sessionId: "tg:-51",
        cacheKey: "tg:-51:e1",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: look" },
              { type: "image", imageUrl: "data:image/png;base64,AAA" },
            ],
          },
        ],
      });

      expect(answer).toBe("Succeeded after 429 + vision strip + 429");
      expect(requests).toHaveLength(4);
      expect(delays).toHaveLength(2);
      // Attempts 1 and 2 keep image; attempts 3 and 4 strip image
      expect(JSON.stringify(requests[0]?.input)).toContain("input_image");
      expect(JSON.stringify(requests[1]?.input)).toContain("input_image");
      expect(JSON.stringify(requests[2]?.input)).not.toContain("input_image");
      expect(JSON.stringify(requests[3]?.input)).not.toContain("input_image");

      // Exhausted 429 on an image request does NOT strip images
      const exhaustedRequests: ModelCallRequest[] = [];
      const exhaustedAgent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          rateLimitMaxRetries: 1,
          rateLimitBaseDelayMs: 100,
          sleep: async () => {},
        },
        {
          callModel(request) {
            exhaustedRequests.push(request);
            return {
              async getText() {
                const err = new Error("Persistent 429") as Error & {
                  statusCode: number;
                };
                err.statusCode = 429;
                throw err;
              },
            };
          },
        },
      );

      await expect(
        exhaustedAgent.reply({
          sessionId: "tg:-52",
          cacheKey: "tg:-52:e1",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Alice: pic" },
                { type: "image", imageUrl: "data:image/png;base64,BBB" },
              ],
            },
          ],
        }),
      ).rejects.toThrow("Persistent 429");
      expect(exhaustedRequests).toHaveLength(2);
      expect(JSON.stringify(exhaustedRequests[1]?.input)).toContain(
        "input_image",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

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
                {
                  type: "output_text",
                  text: options.text,
                  annotations: [],
                },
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

function mockGlobalFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  const mocked = Object.assign(impl, {
    preconnect: globalThis.fetch.preconnect,
  });
  return spyOn(globalThis, "fetch").mockImplementation(
    mocked as typeof globalThis.fetch,
  );
}

describe("createAgent with real OpenRouter streaming", () => {
  test("sends stream: true and buffers multi-chunk SSE responses for reply and summarize", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchSpy = mockGlobalFetch(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      capturedBodies.push(body);

      const isCompact = body.session_id === "tg:-100:compact";
      const finalText = isCompact
        ? "  - Summary bullet  "
        : "  Hello from SSE!  \n";

      return createChunkedSseResponse([
        {
          bytes: encodeSseEvent("response.created", {
            type: "response.created",
            sequence_number: 0,
            response: buildOpenResponsesPayload({
              id: "resp_1",
              model: String(body.model),
              status: "in_progress",
            }),
          }),
        },
        {
          bytes: encodeSseEvent("response.reasoning_text.delta", {
            type: "response.reasoning_text.delta",
            sequence_number: 1,
            item_id: "rs_1",
            output_index: 0,
            content_index: 0,
            delta: "thinking...",
          }),
        },
        {
          bytes: encodeSseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            sequence_number: 2,
            item_id: "msg_1",
            output_index: 1,
            content_index: 0,
            delta: finalText.slice(0, 6),
            logprobs: [],
          }),
        },
        {
          bytes: encodeSseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            sequence_number: 3,
            item_id: "msg_1",
            output_index: 1,
            content_index: 0,
            delta: finalText.slice(6),
            logprobs: [],
          }),
        },
        {
          bytes: encodeSseEvent("response.completed", {
            type: "response.completed",
            sequence_number: 4,
            response: buildOpenResponsesPayload({
              id: "resp_1",
              model: String(body.model),
              status: "completed",
              text: finalText,
            }),
          }),
        },
      ]);
    });

    try {
      const client = new OpenRouter({ apiKey: "test-key" });
      const agent = createAgent(
        { apiKey: "test-key", model: DEFAULT_MODEL },
        client,
      );

      const replyText = await agent.reply({
        sessionId: "tg:-100",
        cacheKey: "tg:-100:e1",
        messages: [{ role: "user", content: "Alice: Hi" }],
      });
      const summaryText = await agent.summarize({
        mode: "episode",
        threadKey: "-100",
        content: "Alice: Hi",
        targetChars: 200,
      });

      expect(replyText).toBe("Hello from SSE!");
      expect(summaryText).toBe("- Summary bullet");
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[0]?.stream).toBe(true);
      expect(capturedBodies[0]?.reasoning).toBeUndefined();
      expect(capturedBodies[1]?.stream).toBe(true);
      expect(capturedBodies[1]?.reasoning).toEqual({ enabled: false });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("resets idle timeout on every SSE event so slow streams exceeding idleTimeoutMs succeed", async () => {
    const fetchSpy = mockGlobalFetch(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      return createChunkedSseResponse(
        [
          {
            bytes: encodeSseEvent("response.created", {
              type: "response.created",
              sequence_number: 0,
              response: buildOpenResponsesPayload({
                id: "resp_slow",
                model: String(body.model),
                status: "in_progress",
              }),
            }),
          },
          {
            delayMs: 40,
            bytes: encodeSseEvent("response.reasoning_text.delta", {
              type: "response.reasoning_text.delta",
              sequence_number: 1,
              item_id: "rs_1",
              output_index: 0,
              content_index: 0,
              delta: "still thinking",
            }),
          },
          {
            delayMs: 40,
            bytes: encodeSseEvent("response.output_text.delta", {
              type: "response.output_text.delta",
              sequence_number: 2,
              item_id: "msg_1",
              output_index: 1,
              content_index: 0,
              delta: "Slow ",
              logprobs: [],
            }),
          },
          {
            delayMs: 40,
            bytes: encodeSseEvent("response.output_text.delta", {
              type: "response.output_text.delta",
              sequence_number: 3,
              item_id: "msg_1",
              output_index: 1,
              content_index: 0,
              delta: "success!",
              logprobs: [],
            }),
          },
          {
            delayMs: 40,
            bytes: encodeSseEvent("response.completed", {
              type: "response.completed",
              sequence_number: 4,
              response: buildOpenResponsesPayload({
                id: "resp_slow",
                model: String(body.model),
                status: "completed",
                text: "Slow success!",
              }),
            }),
          },
        ],
        { signal: req.signal },
      );
    });

    try {
      const client = new OpenRouter({ apiKey: "test-key" });
      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          streamIdleTimeoutMs: 120,
        },
        client,
      );

      // Total duration > 160ms (> 120ms idleTimeoutMs), with 4 chunks spaced at 40ms (80ms headroom).
      const answer = await agent.reply({
        sessionId: "tg:-101",
        cacheKey: "tg:-101:e1",
        messages: [{ role: "user", content: "Alice: take your time" }],
      });
      expect(answer).toBe("Slow success!");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("aborts stalled SSE stream via AbortSignal and throws timeout error", async () => {
    let requestAborted = false;
    const fetchSpy = mockGlobalFetch(async (input) => {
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
    });

    try {
      const client = new OpenRouter({ apiKey: "test-key" });
      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          streamIdleTimeoutMs: 35,
        },
        client,
      );

      await expect(
        agent.reply({
          sessionId: "tg:-102",
          cacheKey: "tg:-102:e1",
          messages: [{ role: "user", content: "Alice: stall" }],
        }),
      ).rejects.toThrow("stalled for 35ms");
      expect(requestAborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("throws on mid-stream response.failed without returning partial buffered text", async () => {
    const fetchSpy = mockGlobalFetch(async () =>
      createChunkedSseResponse([
        {
          bytes: encodeSseEvent("response.created", {
            type: "response.created",
            sequence_number: 0,
            response: buildOpenResponsesPayload({
              id: "resp_fail",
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
            delta: "Partial output",
            logprobs: [],
          }),
        },
        {
          bytes: encodeSseEvent("response.failed", {
            type: "response.failed",
            sequence_number: 2,
            response: buildOpenResponsesPayload({
              id: "resp_fail",
              model: DEFAULT_MODEL,
              status: "failed",
              error: {
                code: "provider_error",
                message: "Upstream model crashed",
              },
            }),
          }),
        },
      ]),
    );

    try {
      const client = new OpenRouter({ apiKey: "test-key" });
      const agent = createAgent(
        { apiKey: "test-key", model: DEFAULT_MODEL },
        client,
      );

      await expect(
        agent.reply({
          sessionId: "tg:-103",
          cacheKey: "tg:-103:e1",
          messages: [{ role: "user", content: "Alice: fail" }],
        }),
      ).rejects.toThrow("provider_error: Upstream model crashed");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("throws on mid-stream SSE error event and aborts underlying request", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetchSpy = mockGlobalFetch(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      requestSignal = req.signal;
      return createChunkedSseResponse(
        [
          {
            bytes: encodeSseEvent("response.created", {
              type: "response.created",
              sequence_number: 0,
              response: buildOpenResponsesPayload({
                id: "resp_err",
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
              delta: "Partial output",
              logprobs: [],
            }),
          },
          {
            bytes: encodeSseEvent("error", {
              type: "error",
              code: "server_error",
              message: "Upstream stream failed",
              param: null,
              sequence_number: 2,
            }),
          },
        ],
        { signal: req.signal, keepOpen: true },
      );
    });

    try {
      const client = new OpenRouter({ apiKey: "test-key" });
      const agent = createAgent(
        { apiKey: "test-key", model: DEFAULT_MODEL },
        client,
      );

      await expect(
        agent.reply({
          sessionId: "tg:-103b",
          cacheKey: "tg:-103b:e1",
          messages: [{ role: "user", content: "Alice: error event" }],
        }),
      ).rejects.toThrow("server_error: Upstream stream failed");
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("throws on truncated SSE stream before response.completed without returning partial text", async () => {
    const fetchSpy = mockGlobalFetch(async () =>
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
    );

    try {
      const client = new OpenRouter({ apiKey: "test-key" });
      const agent = createAgent(
        { apiKey: "test-key", model: DEFAULT_MODEL },
        client,
      );

      await expect(
        agent.reply({
          sessionId: "tg:-104",
          cacheKey: "tg:-104:e1",
          messages: [{ role: "user", content: "Alice: truncate" }],
        }),
      ).rejects.toThrow("Stream ended without completion event");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("handles non-streaming JSON fallback response from OpenRouter", async () => {
    const fetchSpy = mockGlobalFetch(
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
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    );

    try {
      const client = new OpenRouter({ apiKey: "test-key" });
      const agent = createAgent(
        { apiKey: "test-key", model: DEFAULT_MODEL },
        client,
      );

      const answer = await agent.reply({
        sessionId: "tg:-105",
        cacheKey: "tg:-105:e1",
        messages: [{ role: "user", content: "Alice: json fallback" }],
      });
      expect(answer).toBe("Non-streaming fallback response");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("retries vision rejection (400/413/422) without images via streaming on real OpenRouter", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const requestBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const fetchSpy = mockGlobalFetch(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      requestBodies.push(body);
      attempt += 1;

      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Image input not supported",
              code: 400,
            },
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        );
      }

      return createChunkedSseResponse([
        {
          bytes: encodeSseEvent("response.created", {
            type: "response.created",
            sequence_number: 0,
            response: buildOpenResponsesPayload({
              id: "resp_retry",
              model: String(body.model),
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
            delta: "Streamed text fallback",
            logprobs: [],
          }),
        },
        {
          bytes: encodeSseEvent("response.completed", {
            type: "response.completed",
            sequence_number: 2,
            response: buildOpenResponsesPayload({
              id: "resp_retry",
              model: String(body.model),
              status: "completed",
              text: "Streamed text fallback",
            }),
          }),
        },
      ]);
    });

    try {
      const client = new OpenRouter({
        apiKey: "test-key",
        retryConfig: { strategy: "none" },
      });
      const agent = createAgent(
        { apiKey: "test-key", model: DEFAULT_MODEL },
        client,
      );

      const answer = await agent.reply({
        sessionId: "tg:-106",
        cacheKey: "tg:-106:e1",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: what is this?" },
              {
                type: "image",
                imageUrl: "data:image/png;base64,AAAA",
              },
            ],
          },
        ],
      });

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
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("retries real OpenRouter HTTP 429 (honoring Retry-After) and mid-stream SSE rate-limit failures", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const delays: number[] = [];
    let attempt = 0;

    const fetchSpy = mockGlobalFetch(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      attempt += 1;

      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Provider returned error: rate limited",
              code: 429,
            },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "2",
            },
          },
        );
      }

      if (attempt === 2) {
        return createChunkedSseResponse([
          {
            bytes: encodeSseEvent("response.created", {
              type: "response.created",
              sequence_number: 0,
              response: buildOpenResponsesPayload({
                id: "resp_rl_stream",
                model: String(body.model),
                status: "in_progress",
              }),
            }),
          },
          {
            bytes: encodeSseEvent("response.failed", {
              type: "response.failed",
              sequence_number: 1,
              response: buildOpenResponsesPayload({
                id: "resp_rl_stream",
                model: String(body.model),
                status: "failed",
                error: {
                  code: "rate_limit_exceeded",
                  message: "Upstream rate limit exceeded mid-stream",
                },
              }),
            }),
          },
        ]);
      }

      if (attempt === 3) {
        return createChunkedSseResponse([
          {
            bytes: encodeSseEvent("error", {
              type: "error",
              code: "429",
              message: "Rate limited in error event",
              param: null,
              sequence_number: 0,
            }),
          },
        ]);
      }

      return createChunkedSseResponse([
        {
          bytes: encodeSseEvent("response.created", {
            type: "response.created",
            sequence_number: 0,
            response: buildOpenResponsesPayload({
              id: "resp_ok",
              model: String(body.model),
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
            delta: "Recovered via real SDK",
            logprobs: [],
          }),
        },
        {
          bytes: encodeSseEvent("response.completed", {
            type: "response.completed",
            sequence_number: 2,
            response: buildOpenResponsesPayload({
              id: "resp_ok",
              model: String(body.model),
              status: "completed",
              text: "Recovered via real SDK",
            }),
          }),
        },
      ]);
    });

    try {
      const client = new OpenRouter({
        apiKey: "test-key",
        retryConfig: { strategy: "none" },
      });
      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          rateLimitMaxRetries: 3,
          rateLimitBaseDelayMs: 1_000,
          rateLimitMaxDelayMs: 10_000,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
        client,
      );

      const answer = await agent.reply({
        sessionId: "tg:-107",
        cacheKey: "tg:-107:e1",
        messages: [{ role: "user", content: "Alice: rate limit test" }],
      });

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
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("retries summarize without reasoning on real OpenRouter HTTP 400 rejection", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const requestBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const fetchSpy = mockGlobalFetch(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      requestBodies.push(body);
      attempt += 1;

      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Reasoning is mandatory for this endpoint",
              code: 400,
            },
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        );
      }

      return createChunkedSseResponse([
        {
          bytes: encodeSseEvent("response.created", {
            type: "response.created",
            sequence_number: 0,
            response: buildOpenResponsesPayload({
              id: "resp_compact_fallback",
              model: String(body.model),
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
            delta: "- Compacted without reasoning override",
            logprobs: [],
          }),
        },
        {
          bytes: encodeSseEvent("response.completed", {
            type: "response.completed",
            sequence_number: 2,
            response: buildOpenResponsesPayload({
              id: "resp_compact_fallback",
              model: String(body.model),
              status: "completed",
              text: "- Compacted without reasoning override",
            }),
          }),
        },
      ]);
    });

    try {
      const client = new OpenRouter({
        apiKey: "test-key",
        retryConfig: { strategy: "none" },
      });
      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          compactionModel: "deepseek/deepseek-r1",
          sleep: async () => {},
        },
        client,
      );

      const summary = await agent.summarize({
        mode: "episode",
        threadKey: "-108",
        content: "Alice: compact this",
        targetChars: 200,
      });

      expect(summary).toBe("- Compacted without reasoning override");
      expect(requestBodies).toHaveLength(2);
      expect(requestBodies[0]?.reasoning).toEqual({ enabled: false });
      expect(requestBodies[1]?.reasoning).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("forwards reasoning effort and service tier for reply and summarize with live updates and 400/422 fallback", async () => {
    const requests: ModelCallRequest[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    try {
      let rejectStatus: number | undefined;
      const client: ModelClient = {
        callModel(request) {
          requests.push(request);
          return {
            async getText() {
              if (rejectStatus !== undefined) {
                const status = rejectStatus;
                rejectStatus = undefined;
                const err = new Error(
                  "Unsupported reasoning effort",
                ) as Error & {
                  statusCode: number;
                };
                err.statusCode = status;
                throw err;
              }
              return "OK";
            },
          };
        },
      };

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

      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          sleep: async () => {},
          getSettings: () => liveSettings,
        },
        client,
      );

      // Primary uses high effort + priority service tier
      await agent.reply({
        sessionId: "tg:-55",
        cacheKey: "tg:-55:e1",
        messages: [{ role: "user", content: "Alice: hi" }],
      });
      expect(requests[0]?.reasoning).toEqual({ effort: "high" });
      expect(requests[0]?.serviceTier).toBe("priority");

      // Compaction stays independent: Off ({ enabled: false }) and Auto (omitted)
      await agent.summarize({
        mode: "episode",
        threadKey: "-55",
        content: "Alice: hi",
        targetChars: 200,
      });
      expect(requests[1]?.reasoning).toEqual({ enabled: false });
      expect(requests[1]?.serviceTier).toBeUndefined();

      // Update live settings: disable primary reasoning, set compaction to low + flex
      liveSettings.modelReasoningEffort = "none";
      liveSettings.modelServiceTier = "ultrafast";
      liveSettings.compactionReasoningEffort = "low";
      liveSettings.compactionServiceTier = "flex";

      await agent.reply({
        sessionId: "tg:-55",
        cacheKey: "tg:-55:e1",
        messages: [{ role: "user", content: "Alice: again" }],
      });
      expect(requests[2]?.reasoning).toEqual({ enabled: false });
      expect(requests[2]?.serviceTier).toBe("ultrafast");

      await agent.summarize({
        mode: "archive",
        threadKey: "-55",
        content: "- Episode 1",
        targetChars: 200,
      });
      expect(requests[3]?.reasoning).toEqual({ effort: "low" });
      expect(requests[3]?.serviceTier).toBe("flex");

      // Setting compaction effort to null omits reasoning completely
      liveSettings.compactionReasoningEffort = null;
      await agent.summarize({
        mode: "episode",
        threadKey: "-55",
        content: "Alice: default",
        targetChars: 200,
      });
      expect(requests[4]?.reasoning).toBeUndefined();

      // reply() falls back without reasoning on 400 while preserving serviceTier
      liveSettings.modelReasoningEffort = "high";
      liveSettings.modelServiceTier = "priority";
      rejectStatus = 400;
      const fallbackReply = await agent.reply({
        sessionId: "tg:-55",
        cacheKey: "tg:-55:e1",
        messages: [{ role: "user", content: "Alice: fallback" }],
      });
      expect(fallbackReply).toBe("OK");
      expect(requests[5]?.reasoning).toEqual({ effort: "high" });
      expect(requests[5]?.serviceTier).toBe("priority");
      expect(requests[6]?.reasoning).toBeUndefined();
      expect(requests[6]?.serviceTier).toBe("priority");
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("serializes reasoning effort and service_tier over real OpenRouter SDK requests", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchSpy = mockGlobalFetch(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      requestBodies.push(body);
      return createChunkedSseResponse([
        {
          bytes: encodeSseEvent("response.created", {
            type: "response.created",
            sequence_number: 0,
            response: buildOpenResponsesPayload({
              id: "resp_tier_effort",
              model: String(body.model),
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
            delta: "Fast answer",
            logprobs: [],
          }),
        },
        {
          bytes: encodeSseEvent("response.completed", {
            type: "response.completed",
            sequence_number: 2,
            response: buildOpenResponsesPayload({
              id: "resp_tier_effort",
              model: String(body.model),
              status: "completed",
              text: "Fast answer",
            }),
          }),
        },
      ]);
    });

    try {
      const client = new OpenRouter({
        apiKey: "test-key",
        retryConfig: { strategy: "none" },
      });
      const agent = createAgent(
        {
          apiKey: "test-key",
          model: "openai/gpt-5.4",
          modelReasoningEffort: "medium",
          modelServiceTier: "priority",
          sleep: async () => {},
        },
        client,
      );

      const reply = await agent.reply({
        sessionId: "tg:-109",
        cacheKey: "tg:-109:e1",
        messages: [{ role: "user", content: "Alice: quick check" }],
      });

      expect(reply).toBe("Fast answer");
      expect(requestBodies).toHaveLength(1);
      expect(requestBodies[0]?.reasoning).toEqual({ effort: "medium" });
      expect(requestBodies[0]?.service_tier).toBe("priority");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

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

async function expectStreamFailureStatus(
  event: Record<string, unknown>,
  expectedStatusCode: number | undefined,
): Promise<void> {
  const agent = createAgent(
    {
      apiKey: "test-key",
      model: DEFAULT_MODEL,
      rateLimitMaxRetries: 0,
      sleep: async () => {},
    },
    {
      callModel() {
        return {
          async *getFullResponsesStream() {
            yield event;
          },
        };
      },
    },
  );

  let caught: (Error & { statusCode?: number }) | undefined;
  try {
    await agent.reply({
      sessionId: "tg:-3000",
      cacheKey: "tg:-3000:e1",
      messages: [{ role: "user", content: "Alice: test" }],
    });
  } catch (error) {
    caught = error as Error & { statusCode?: number };
  }
  expect(caught).toBeDefined();
  expect(caught?.statusCode).toBe(expectedStatusCode);
}

describe("createAgent tool integration", () => {
  test("attaches tools, stopWhen, allowFinalResponse, doomLoop, clamped toolTimeoutMs, and deterministic tool instructions", async () => {
    const requests: ModelCallRequest[] = [];
    const seenContexts: ToolExecutionContext[] = [];
    const dummyTool = createDummyTool("web_search");

    const toolRegistry: ToolRegistry = {
      async resolveForReply(context): Promise<ResolvedToolSet> {
        seenContexts.push(context);
        return {
          tools: [dummyTool],
          maxSteps: 4,
          timeoutMs: 25_000,
          builtinCount: 1,
          mcpToolCount: 0,
          capabilities: {
            webSearch: true,
            urlFetch: true,
            reminders: false,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "Final answer with tools";
          },
        };
      },
    };

    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        streamIdleTimeoutMs: 10_000,
        toolRegistry,
        getSettings: () => ({
          model: DEFAULT_MODEL,
          customInstructions: "Keep answers brief.",
        }),
      },
      client,
    );

    const toolContext = createSampleToolContext();
    const reply = await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      botUsername: "vesper_bot",
      messages: [{ role: "user", content: "Alice: What happened today?" }],
      toolContext,
    });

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
    const requests: ModelCallRequest[] = [];
    let resolveCalls = 0;

    const toolRegistry: ToolRegistry = {
      async resolveForReply(): Promise<ResolvedToolSet> {
        resolveCalls += 1;
        return {
          tools: [],
          maxSteps: 5,
          timeoutMs: 15_000,
          builtinCount: 0,
          mcpToolCount: 0,
          capabilities: {
            webSearch: false,
            urlFetch: false,
            reminders: false,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "Direct answer";
          },
        };
      },
    };

    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        toolRegistry,
      },
      client,
    );

    await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      messages: [{ role: "user", content: "Alice: hi" }],
      toolContext: createSampleToolContext(),
    });

    await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      messages: [{ role: "user", content: "Alice: hi again" }],
    });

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
    const clientWithFinalText: ModelClient = {
      callModel() {
        return {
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
        };
      },
    };

    const agentWithFinal = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      clientWithFinalText,
    );
    expect(
      await agentWithFinal.reply({
        sessionId: "tg:-1002",
        cacheKey: "tg:-1002:e1",
        messages: [{ role: "user", content: "Alice: check this" }],
      }),
    ).toBe("Here is the final answer.");

    const clientWithEmptyFinalTurn: ModelClient = {
      callModel() {
        return {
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
        };
      },
    };

    const agentWithEmpty = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      clientWithEmptyFinalTurn,
    );
    expect(
      await agentWithEmpty.reply({
        sessionId: "tg:-1002",
        cacheKey: "tg:-1002:e1",
        messages: [{ role: "user", content: "Alice: check this" }],
      }),
    ).toBe("");
  });

  test("falls back without tools and tool instructions on HTTP 400 and 422 before side effects", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const requests: ModelCallRequest[] = [];
    const dummyTool = createDummyTool("web_fetch");

    const toolRegistry: ToolRegistry = {
      async resolveForReply(): Promise<ResolvedToolSet> {
        return {
          tools: [dummyTool],
          maxSteps: 5,
          timeoutMs: 15_000,
          builtinCount: 1,
          mcpToolCount: 0,
          capabilities: {
            webSearch: false,
            urlFetch: true,
            reminders: false,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    try {
      let rejectStatus: number | undefined = 400;
      const client: ModelClient = {
        callModel(request) {
          requests.push(request);
          return {
            async getText() {
              if (rejectStatus !== undefined) {
                const status = rejectStatus;
                rejectStatus = undefined;
                const err = new Error(
                  "Model does not support tools",
                ) as Error & {
                  statusCode: number;
                };
                err.statusCode = status;
                throw err;
              }
              return "Answered without tools";
            },
          };
        },
      };

      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          modelServiceTier: "priority",
          toolRegistry,
          getSettings: () => ({
            model: DEFAULT_MODEL,
            modelServiceTier: "priority",
            customInstructions: "Be concise.",
          }),
        },
        client,
      );

      const reply400 = await agent.reply({
        sessionId: "tg:-1003",
        cacheKey: "tg:-1003:e1",
        messages: [{ role: "user", content: "Alice: hello" }],
        toolContext: createSampleToolContext(),
      });
      expect(reply400).toBe("Answered without tools");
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
      const reply422 = await agent.reply({
        sessionId: "tg:-1003",
        cacheKey: "tg:-1003:e1",
        messages: [{ role: "user", content: "Alice: hello again" }],
        toolContext: createSampleToolContext(),
      });
      expect(reply422).toBe("Answered without tools");
      expect(requests).toHaveLength(4);
      expect(requests[2]?.tools).toEqual([dummyTool]);
      expect(requests[3]?.tools).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("does not retry 429 or tool fallback after onSideEffect has fired", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const dummyTool = createDummyTool("schedule_reminder");
    let triggerSideEffect: (() => void) | undefined;

    const toolRegistry: ToolRegistry = {
      async resolveForReply(_context, options): Promise<ResolvedToolSet> {
        triggerSideEffect = options?.onSideEffect;
        return {
          tools: [dummyTool],
          maxSteps: 5,
          timeoutMs: 15_000,
          builtinCount: 1,
          mcpToolCount: 0,
          capabilities: {
            webSearch: false,
            urlFetch: false,
            reminders: true,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    try {
      let rateLimitCalls = 0;
      const sleepDelays: number[] = [];
      const rateLimitAgent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          rateLimitMaxRetries: 3,
          rateLimitBaseDelayMs: 100,
          sleep: async (ms) => {
            sleepDelays.push(ms);
          },
          toolRegistry,
        },
        {
          callModel() {
            rateLimitCalls += 1;
            return {
              async getText() {
                triggerSideEffect?.();
                const err = new Error(
                  "Rate limited after side effect",
                ) as Error & {
                  statusCode: number;
                };
                err.statusCode = 429;
                throw err;
              },
            };
          },
        },
      );

      await expect(
        rateLimitAgent.reply({
          sessionId: "tg:-1004",
          cacheKey: "tg:-1004:e1",
          messages: [{ role: "user", content: "Alice: remind me in 5m" }],
          toolContext: createSampleToolContext(),
        }),
      ).rejects.toThrow("Rate limited after side effect");
      expect(rateLimitCalls).toBe(1);
      expect(sleepDelays).toEqual([]);

      let fallbackCalls = 0;
      const fallbackAgent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          toolRegistry,
        },
        {
          callModel() {
            fallbackCalls += 1;
            return {
              async getText() {
                triggerSideEffect?.();
                const err = new Error(
                  "Bad request after side effect",
                ) as Error & {
                  statusCode: number;
                };
                err.statusCode = 400;
                throw err;
              },
            };
          },
        },
      );

      await expect(
        fallbackAgent.reply({
          sessionId: "tg:-1004",
          cacheKey: "tg:-1004:e1",
          messages: [{ role: "user", content: "Alice: remind me in 10m" }],
          toolContext: createSampleToolContext(),
        }),
      ).rejects.toThrow("Bad request after side effect");
      expect(fallbackCalls).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("strips images first, reasoning second, and tools last on 400 and 422", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const dummyTool = createDummyTool("web_search");

    const toolRegistry: ToolRegistry = {
      async resolveForReply(): Promise<ResolvedToolSet> {
        return {
          tools: [dummyTool],
          maxSteps: 5,
          timeoutMs: 15_000,
          builtinCount: 1,
          mcpToolCount: 0,
          capabilities: {
            webSearch: true,
            urlFetch: false,
            reminders: false,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    try {
      for (const statusCode of [400, 422]) {
        const requests: ModelCallRequest[] = [];
        let attempt = 0;
        const client: ModelClient = {
          callModel(request) {
            requests.push(request);
            attempt += 1;
            return {
              async getText() {
                if (attempt <= 3) {
                  const err = new Error(
                    `Rejected attempt ${attempt}`,
                  ) as Error & { statusCode: number };
                  err.statusCode = statusCode;
                  throw err;
                }
                return `Recovered on attempt ${attempt} (${statusCode})`;
              },
            };
          },
        };

        const agent = createAgent(
          {
            apiKey: "test-key",
            model: DEFAULT_MODEL,
            modelReasoningEffort: "high",
            toolRegistry,
          },
          client,
        );

        const answer = await agent.reply({
          sessionId: `tg:-200${statusCode}`,
          cacheKey: `tg:-200${statusCode}:e1`,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Alice: [photo] analyze this" },
                { type: "image", imageUrl: "data:image/png;base64,AAA" },
              ],
            },
          ],
          toolContext: createSampleToolContext(),
        });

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
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("on 413 strips images only and does not strip reasoning or tools when 413 persists", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const dummyTool = createDummyTool("web_search");
    const requests: ModelCallRequest[] = [];

    const toolRegistry: ToolRegistry = {
      async resolveForReply(): Promise<ResolvedToolSet> {
        return {
          tools: [dummyTool],
          maxSteps: 5,
          timeoutMs: 15_000,
          builtinCount: 1,
          mcpToolCount: 0,
          capabilities: {
            webSearch: true,
            urlFetch: false,
            reminders: false,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    try {
      const client: ModelClient = {
        callModel(request) {
          requests.push(request);
          return {
            async getText() {
              const err = new Error("Payload too large") as Error & {
                statusCode: number;
              };
              err.statusCode = 413;
              throw err;
            },
          };
        },
      };

      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          modelReasoningEffort: "high",
          toolRegistry,
        },
        client,
      );

      await expect(
        agent.reply({
          sessionId: "tg:-2413",
          cacheKey: "tg:-2413:e1",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Alice: [photo] huge payload" },
                { type: "image", imageUrl: "data:image/png;base64,AAA" },
              ],
            },
          ],
          toolContext: createSampleToolContext(),
        }),
      ).rejects.toThrow("Payload too large");

      // Only 2 attempts: initial with images + retry without images (never strips reasoning or tools)
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[0]?.input)).toContain("input_image");
      expect(requests[0]?.reasoning).toEqual({ effort: "high" });
      expect(requests[0]?.tools).toEqual([dummyTool]);

      expect(JSON.stringify(requests[1]?.input)).not.toContain("input_image");
      expect(requests[1]?.reasoning).toEqual({ effort: "high" });
      expect(requests[1]?.tools).toEqual([dummyTool]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("maps numeric, numeric-string, and symbolic SSE response.failed/error codes to statusCode and triggers expected fallbacks/retries", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    try {
      // Numeric codes on response.failed and error events
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: { error: { code: 400, message: "Bad request" } },
        },
        400,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          code: 413,
          message: "Too large",
        },
        413,
      );
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: { error: { code: 422, message: "Unprocessable" } },
        },
        422,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          error: { code: 429, message: "Rate limited" },
        },
        429,
      );
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: { error: { code: 500, message: "Internal error" } },
        },
        500,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          code: 503,
          message: "Unavailable",
        },
        503,
      );

      // Numeric-string codes and status fields
      await expectStreamFailureStatus(
        {
          type: "error",
          code: "400",
          message: "Bad request string",
        },
        400,
      );
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: { error: { code: " 413 ", message: "Large string" } },
        },
        413,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          error: { code: "422", message: "Validation string" },
        },
        422,
      );
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: { error: { code: "502", message: "Bad gateway" } },
        },
        502,
      );
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: {
            error: {
              code: "provider_error",
              status: 503,
              message: "Status fallback",
            },
          },
        },
        503,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          status: 504,
          message: "Top-level status",
        },
        504,
      );

      // Symbolic codes (case-insensitive, trimmed)
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: {
            error: {
              code: "  Payload_Too_Large ",
              message: "Too big",
            },
          },
        },
        413,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          code: "INVALID_REQUEST_ERROR",
          message: "Invalid request",
        },
        400,
      );
      await expectStreamFailureStatus(
        {
          type: "response.failed",
          response: {
            error: { code: "unprocessable_entity", message: "Bad schema" },
          },
        },
        422,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          code: "service_unavailable",
          message: "Upstream unavailable",
        },
        503,
      );
      await expectStreamFailureStatus(
        {
          type: "error",
          code: "too_many_requests",
          message: "Slow down",
        },
        429,
      );

      // Unmapped / 404 code remains undefined
      await expectStreamFailureStatus(
        {
          type: "error",
          code: 404,
          message: "Not found",
        },
        undefined,
      );

      // Verify SSE symbolic/numeric codes actually drive retry (429) and fallback (413/400/422)
      const requests: ModelCallRequest[] = [];
      const delays: number[] = [];
      let attempt = 0;
      const fallbackAgent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          modelReasoningEffort: "high",
          rateLimitMaxRetries: 2,
          rateLimitBaseDelayMs: 50,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
        {
          callModel(request) {
            requests.push(request);
            attempt += 1;
            const currentAttempt = attempt;
            return {
              async *getFullResponsesStream() {
                if (currentAttempt === 1) {
                  yield {
                    type: "error",
                    code: "too_many_requests",
                    message: "Rate limited",
                  };
                  return;
                }
                if (currentAttempt === 2) {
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
                if (currentAttempt === 3) {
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
            };
          },
        },
      );

      const answer = await fallbackAgent.reply({
        sessionId: "tg:-3001",
        cacheKey: "tg:-3001:e1",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: [photo] explain" },
              { type: "image", imageUrl: "data:image/png;base64,AAA" },
            ],
          },
        ],
      });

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
    } finally {
      warnSpy.mockRestore();
    }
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

    const toolRegistry: ToolRegistry = {
      async resolveForReply() {
        return {
          tools: [toolA, toolB],
          maxSteps: 4,
          timeoutMs: 5_000,
          builtinCount: 2,
          mcpToolCount: 0,
          capabilities: {
            webSearch: true,
            urlFetch: false,
            reminders: false,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    let computedNextInput: unknown;
    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL, toolRegistry },
      {
        callModel(request) {
          return {
            async getText() {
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
            },
          };
        },
      },
    );

    const answer = await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      messages: [
        { role: "user", content: "[Triggering message]\nAlice: check A" },
      ],
      toolContext: {
        threadKey: "-1001",
        chatId: -1001,
        topicId: null,
        messageId: 1,
        senderId: 10,
        senderName: "Alice",
        isOwner: false,
      },
      consumeSteeringMessages: async () => steeringQueue.shift() ?? [],
    });

    expect(answer).toBe("Steered final answer");
    expect(existingHookCalls).toBe(1);
    expect(computedNextInput).toEqual([
      {
        type: "message",
        role: "user",
        content: "[Triggering message]\nAlice: check A",
      },
      {
        type: "message",
        role: "user",
        content: "from-existing-hook",
      },
      {
        type: "message",
        role: "user",
        content: "[Follow-up message]\nAlice: also check B",
      },
    ]);
  });

  test("preserves consumed steering messages across 429 retry and strips steered images on vision fallback", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const requests: ModelCallRequest[] = [];
    const steeringQueue: Array<
      Array<{
        role: "user";
        content: Array<
          { type: "text"; text: string } | { type: "image"; imageUrl: string }
        >;
      }>
    > = [
      [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "[Follow-up message]\nAlice: [photo] see this",
            },
            { type: "image", imageUrl: "data:image/png;base64,STEERED" },
          ],
        },
      ],
    ];

    const searchTool = tool({
      name: "web_search",
      description: "Read-only search",
      inputSchema: z.object({ query: z.string() }),
      execute: async () => "ok",
    });

    const toolRegistry: ToolRegistry = {
      async resolveForReply() {
        return {
          tools: [searchTool],
          maxSteps: 4,
          timeoutMs: 5_000,
          builtinCount: 1,
          mcpToolCount: 0,
          capabilities: {
            webSearch: true,
            urlFetch: false,
            reminders: false,
            mcp: false,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    let attempt = 0;
    try {
      const agent = createAgent(
        {
          apiKey: "test-key",
          model: DEFAULT_MODEL,
          toolRegistry,
          rateLimitMaxRetries: 2,
          rateLimitBaseDelayMs: 1,
          sleep: async () => {},
        },
        {
          callModel(request) {
            requests.push(request);
            attempt += 1;
            const current = attempt;
            return {
              async getText() {
                if (current === 1) {
                  // Simulate tool round consuming the multimodal steering message, then hitting 429.
                  await executeNextTurnParamsFunctions(
                    [
                      {
                        id: "c1",
                        name: "web_search",
                        arguments: { query: "q" },
                      },
                    ],
                    [...(request.tools ?? [])],
                    { input: request.input },
                  );
                  const err = new Error("Rate limited") as Error & {
                    statusCode?: number;
                  };
                  err.statusCode = 429;
                  throw err;
                }
                if (current === 2) {
                  // Attempt 2 retries with the steered image still present, then gets 400 vision rejection.
                  const err = new Error("Images unsupported") as Error & {
                    statusCode?: number;
                  };
                  err.statusCode = 400;
                  throw err;
                }
                return "Recovered with stripped steered image";
              },
            };
          },
        },
      );

      const answer = await agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [
          { role: "user", content: "[Triggering message]\nAlice: check this" },
        ],
        toolContext: {
          threadKey: "-1001",
          chatId: -1001,
          topicId: null,
          messageId: 1,
          senderId: 10,
          senderName: "Alice",
          isOwner: false,
        },
        consumeSteeringMessages: async () => steeringQueue.shift() ?? [],
      });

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
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("emits per-stage telemetry including toolSteps, TTFT, and OpenRouter usage metadata", async () => {
    const client: ModelClient = {
      callModel() {
        return {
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
        };
      },
    };

    const toolRegistry: ToolRegistry = {
      async resolveForReply() {
        return {
          tools: [],
          maxSteps: 4,
          timeoutMs: 10_000,
          builtinCount: 0,
          mcpToolCount: 1,
          mcpLazyDiscoveryTriggered: true,
          mcpLazyDiscoveryCount: 1,
          mcpLazyDiscoveryMs: 12,
          capabilities: {
            webSearch: false,
            urlFetch: false,
            reminders: false,
            mcp: true,
          },
        };
      },
      async testMcpServer() {
        return null;
      },
    };

    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL, toolRegistry },
      client,
    );

    let captured:
      import("./reply-telemetry.ts").AgentReplyTelemetry | undefined;
    const answer = await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      messages: [{ role: "user", content: "Alice: run tools" }],
      toolContext: {
        threadKey: "-1001",
        chatId: -1001,
        topicId: null,
        messageId: 1,
        senderId: 10,
        senderName: "Alice",
        isOwner: false,
      },
      onTelemetry: (telemetry) => {
        captured = telemetry;
      },
    });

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
    const client: ModelClient = {
      callModel() {
        return {
          async *getFullResponsesStream() {
            yield { type: "turn.start", turnNumber: 0 };
            throw new Error("boom");
          },
        };
      },
    };
    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      client,
    );

    let captured:
      import("./reply-telemetry.ts").AgentReplyTelemetry | undefined;
    await expect(
      agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [{ role: "user", content: "hi" }],
        onTelemetry: (telemetry) => {
          captured = telemetry;
        },
      }),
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

    const client: ModelClient = {
      callModel() {
        return new FakeModelResult();
      },
    };
    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      client,
    );

    let captured:
      import("./reply-telemetry.ts").AgentReplyTelemetry | undefined;
    const answer = await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      messages: [{ role: "user", content: "hi" }],
      onTelemetry: (telemetry) => {
        captured = telemetry;
      },
    });

    expect(answer).toBe("Bound result");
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
    const client: ModelClient = {
      callModel() {
        return {
          getFullResponsesStream() {
            return {
              [Symbol.asyncIterator]() {
                return {
                  next: () => new Promise<IteratorResult<unknown>>(() => {}),
                };
              },
            };
          },
          async getUsage() {
            usageCalled = true;
            return new Promise<never>(() => {});
          },
          async getResponse() {
            responseCalled = true;
            return new Promise<never>(() => {});
          },
        };
      },
    };
    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        streamIdleTimeoutMs: 25,
      },
      client,
    );

    let captured:
      import("./reply-telemetry.ts").AgentReplyTelemetry | undefined;
    await expect(
      agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [{ role: "user", content: "hi" }],
        onTelemetry: (telemetry) => {
          captured = telemetry;
        },
      }),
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
    const client: ModelClient = {
      callModel() {
        throw new Error("should not call model");
      },
    };
    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL, toolRegistry },
      client,
    );

    let captured:
      import("./reply-telemetry.ts").AgentReplyTelemetry | undefined;
    await expect(
      agent.reply({
        sessionId: "tg:-1001",
        cacheKey: "tg:-1001:e1",
        messages: [{ role: "user", content: "hi" }],
        toolContext: {
          threadKey: "-1001",
          chatId: -1001,
          topicId: null,
          messageId: 1,
          senderId: 10,
          senderName: "Alice",
          isOwner: false,
        },
        onTelemetry: (telemetry) => {
          captured = telemetry;
        },
      }),
    ).rejects.toThrow("registry boom");

    expect(captured?.failedStage).toBe("tool_resolve");
    expect(captured?.toolResolveMs).toBeGreaterThanOrEqual(0);
    expect(captured?.llmTotalMs).toBe(0);
  });
});
