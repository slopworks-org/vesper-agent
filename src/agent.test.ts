import { describe, expect, spyOn, test } from "bun:test";
import {
  type AgentImageDetail,
  createAgent,
  DEFAULT_MODEL,
  getCoreSystemInstructions,
  type ModelCallRequest,
  type ModelClient,
  type SummaryMode,
} from "./agent.ts";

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
      expect(instructions).toContain("## Reply Style");
      expect(instructions).toContain("## Formatting (Telegram Rich Messages)");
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
});
