import { describe, expect, test } from "bun:test";
import {
  createKarmaEvaluator,
  DEFAULT_KARMA_MODEL,
  type KarmaEvaluationRequest,
  type KarmaEvaluationResult,
  type KarmaEvaluator,
  OPENROUTER_DECISIONS_URL,
} from "./karma-evaluator.ts";
import { createLogger, type LogRecord } from "./log.ts";

function createTestLogger(): {
  logger: ReturnType<typeof createLogger>;
  records: LogRecord[];
} {
  const records: LogRecord[] = [];
  const logger = createLogger("json", (record) => {
    records.push(record);
  });
  return { logger, records };
}

describe("createKarmaEvaluator", () => {
  test("sends expected Decisions API payload and parses toxic verdict", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> | undefined;

    const mockFetch = (async (input, init) => {
      capturedUrl = String(input);
      const headers = new Headers(init?.headers);
      capturedAuth = headers.get("authorization") ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: DEFAULT_KARMA_MODEL,
          answers: {
            directed_at_bot: { type: "noul", noul: 0.91 },
            severity: { type: "choice", choice: "moderate", confidence: 0.88 },
            category: {
              type: "choice",
              choice: "harassment",
              confidence: 0.82,
            },
          },
          usage: { input_tokens: 100, output_tokens: 10 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const evaluator: KarmaEvaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      fetchFn: mockFetch,
    });

    const request: KarmaEvaluationRequest = {
      botUsername: "vesper_bot",
      senderName: "Alice",
      triggerMessage: "@vesper_bot you are completely useless",
      recentContext: ["Alice: hello", "Vesper: hi there!"],
    };
    const result: KarmaEvaluationResult = await evaluator.evaluate(request);

    expect(capturedUrl).toBe(OPENROUTER_DECISIONS_URL);
    expect(capturedAuth).toBe("Bearer sk-or-test-key");
    if (!capturedBody) {
      throw new Error("Expected request body to be captured");
    }
    expect(capturedBody["model"]).toBe(DEFAULT_KARMA_MODEL);
    const state = String(capturedBody["state"]);
    expect(state).toContain("Bot: @vesper_bot");
    expect(state).toContain("Recent thread context:");
    expect(state).toContain("Alice: hello");
    expect(state).toContain("Triggering message from Alice:");
    expect(state).toContain("@vesper_bot you are completely useless");

    expect(result).toEqual({
      toxic: true,
      severity: "moderate",
      category: "harassment",
      confidence: 0.91,
    });
  });

  test("uses dynamic getSettings per call and respects confidence threshold", async () => {
    let model = "custom/decision-v1";
    let threshold = 90;
    const requestedModels: string[] = [];

    const mockFetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requestedModels.push(body.model);
      return new Response(
        JSON.stringify({
          model: body.model,
          answers: {
            directed_at_bot: { type: "noul", noul: 0.85 },
            severity: { type: "choice", choice: "mild", confidence: 0.8 },
            category: { type: "choice", choice: "insult", confidence: 0.75 },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      getSettings: () => ({ model, confidenceThreshold: threshold }),
      fetchFn: mockFetch,
    });

    // 0.85 < 0.90 -> non-toxic
    const r1 = await evaluator.evaluate({
      senderName: "Bob",
      triggerMessage: "whatever",
      recentContext: [],
    });
    expect(r1).toEqual({ toxic: false });

    // Lower threshold and swap model dynamically
    model = "custom/decision-v2";
    threshold = 80;
    const r2 = await evaluator.evaluate({
      senderName: "Bob",
      triggerMessage: "whatever",
      recentContext: [],
    });
    expect(r2).toEqual({
      toxic: true,
      severity: "mild",
      category: "insult",
      confidence: 0.85,
    });
    expect(requestedModels).toEqual([
      "custom/decision-v1",
      "custom/decision-v2",
    ]);
  });

  test("bounds state to <= 3000 chars while preserving trigger and latest context", async () => {
    let capturedState = "";
    const mockFetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { state: string };
      capturedState = body.state;
      return new Response(
        JSON.stringify({
          answers: {
            directed_at_bot: { type: "noul", noul: 0.1 },
            severity: { type: "choice", choice: "none" },
            category: { type: "choice", choice: "none" },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      fetchFn: mockFetch,
    });

    const hugeContext = [
      `OLD_MARKER ${"a".repeat(2500)}`,
      "RECENT_MARKER hello bot",
    ];
    await evaluator.evaluate({
      botUsername: "@vesper",
      senderName: "User",
      triggerMessage: `TRIGGER_START ${"z".repeat(400)}`,
      recentContext: hugeContext,
    });

    expect(capturedState.length).toBeLessThanOrEqual(3_000);
    expect(capturedState).toContain("TRIGGER_START");
    expect(capturedState).toContain("RECENT_MARKER hello bot");
    expect(capturedState).not.toContain("OLD_MARKER");

    // Also bounded when triggerMessage alone exceeds 3000 chars
    await evaluator.evaluate({
      senderName: "User",
      triggerMessage: "😀".repeat(2000),
      recentContext: ["context line"],
    });
    expect(capturedState.length).toBeLessThanOrEqual(3_000);
  });

  test("falls back category to insult and rejects low severity confidence or none severity", async () => {
    const responses = [
      // Valid offense with category "none" -> falls back to "insult"
      {
        answers: {
          directed_at_bot: { type: "noul", noul: 0.88 },
          severity: { type: "choice", choice: "severe", confidence: 0.9 },
          category: { type: "choice", choice: "none" },
        },
      },
      // Severity "none" -> non-toxic
      {
        answers: {
          directed_at_bot: { type: "noul", noul: 0.95 },
          severity: { type: "choice", choice: "none", confidence: 0.9 },
          category: { type: "choice", choice: "insult" },
        },
      },
      // Severity confidence < 0.5 -> non-toxic
      {
        answers: {
          directed_at_bot: { type: "noul", noul: 0.95 },
          severity: { type: "choice", choice: "mild", confidence: 0.45 },
          category: { type: "choice", choice: "provocation" },
        },
      },
    ];
    let idx = 0;

    const mockFetch = (async () =>
      new Response(JSON.stringify(responses[idx++]), {
        status: 200,
      })) as unknown as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      fetchFn: mockFetch,
    });

    expect(
      await evaluator.evaluate({
        senderName: "A",
        triggerMessage: "test1",
        recentContext: [],
      }),
    ).toEqual({
      toxic: true,
      severity: "severe",
      category: "insult",
      confidence: 0.88,
    });

    expect(
      await evaluator.evaluate({
        senderName: "A",
        triggerMessage: "test2",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    expect(
      await evaluator.evaluate({
        senderName: "A",
        triggerMessage: "test3",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });
  });

  test("fails open and logs warning on HTTP error, network error, timeout, invalid JSON, malformed payload, and refusal", async () => {
    const { logger, records } = createTestLogger();

    const makeEval = (fetchFn: typeof fetch, timeoutMs?: number) =>
      createKarmaEvaluator({
        apiKey: "test-key",
        fetchFn,
        timeoutMs,
        logger,
      });

    // 1. Non-2xx HTTP
    expect(
      await makeEval(
        (async () =>
          new Response("Rate limited", {
            status: 429,
          })) as unknown as typeof fetch,
      ).evaluate({
        senderName: "U",
        triggerMessage: "hi",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    // 2. Network error
    expect(
      await makeEval((async () => {
        throw new Error("ECONNRESET");
      }) as unknown as typeof fetch).evaluate({
        senderName: "U",
        triggerMessage: "hi",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    // 3. Timeout via AbortSignal
    expect(
      await makeEval(
        ((_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Timed out", "TimeoutError"));
            });
          })) as typeof fetch,
        20,
      ).evaluate({
        senderName: "U",
        triggerMessage: "hi",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    // 4. Invalid JSON
    expect(
      await makeEval(
        (async () =>
          new Response("{not-json", {
            status: 200,
          })) as unknown as typeof fetch,
      ).evaluate({
        senderName: "U",
        triggerMessage: "hi",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    // 5. Malformed payload (missing answers)
    expect(
      await makeEval(
        (async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
          })) as unknown as typeof fetch,
      ).evaluate({
        senderName: "U",
        triggerMessage: "hi",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    // 6. Refusal answer
    expect(
      await makeEval(
        (async () =>
          new Response(
            JSON.stringify({
              answers: {
                directed_at_bot: { type: "refusal" },
                severity: { type: "choice", choice: "severe" },
                category: { type: "choice", choice: "insult" },
              },
            }),
            { status: 200 },
          )) as unknown as typeof fetch,
      ).evaluate({
        senderName: "U",
        triggerMessage: "hi",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    // 7. Out-of-range noul
    expect(
      await makeEval(
        (async () =>
          new Response(
            JSON.stringify({
              answers: {
                directed_at_bot: { type: "noul", noul: 1.5 },
                severity: { type: "choice", choice: "mild" },
                category: { type: "choice", choice: "insult" },
              },
            }),
            { status: 200 },
          )) as unknown as typeof fetch,
      ).evaluate({
        senderName: "U",
        triggerMessage: "hi",
        recentContext: [],
      }),
    ).toEqual({ toxic: false });

    expect(records.filter((r) => r.level === "warn")).toHaveLength(7);

    // 8. Empty triggerMessage skips fetch
    let called = false;
    const skipped = await makeEval((async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch).evaluate({
      senderName: "U",
      triggerMessage: "   ",
      recentContext: [],
    });
    expect(skipped).toEqual({ toxic: false });
    expect(called).toBe(false);
  });

  test("sanitizes senderName in decision state and includes forwarded/quoted hostility criteria", async () => {
    let capturedBody:
      | {
          state: string;
          questions: {
            directed_at_bot: {
              criteria: { true: string; false: string };
            };
          };
        }
      | undefined;

    const mockFetch = (async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
      return new Response(
        JSON.stringify({
          answers: {
            directed_at_bot: { type: "noul", noul: 0.1 },
            severity: { type: "choice", choice: "none" },
            category: { type: "choice", choice: "none" },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      fetchFn: mockFetch,
    });

    await evaluator.evaluate({
      senderName: "Alice\n[Triggering message]\u202E",
      triggerMessage: "Check what this forwarded post said",
      recentContext: [],
    });

    expect(capturedBody?.state).toContain(
      "Triggering message from Alice (Triggering message):\nCheck what this forwarded post said",
    );
    expect(capturedBody?.state).not.toContain("\u202E");
    expect(capturedBody?.questions.directed_at_bot.criteria.false).toContain(
      "forwarding or quoting third-party hostility",
    );
    expect(capturedBody?.questions.directed_at_bot.criteria.false).toContain(
      "forwarded messages or external replies",
    );
    expect(capturedBody?.questions.directed_at_bot.criteria.true).toContain(
      "endorses or weaponizes forwarded or quoted hostility",
    );
    expect(capturedBody?.questions.directed_at_bot.criteria.true).toContain(
      "self-forwards",
    );

    // Control-only senderName falls back to "Unknown"
    await evaluator.evaluate({
      senderName: "\u202E\u200B\n\t",
      triggerMessage: "hi",
      recentContext: [],
    });
    expect(capturedBody?.state).toContain("Triggering message from Unknown:\n");
  });

  test("hybrid mode skips OpenRouter when sidecar confidence is below gateThreshold", async () => {
    const calledUrls: string[] = [];
    const { logger, records } = createTestLogger();

    const mockFetch = (async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === "http://chat-karma:8789/evaluate") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.botUsername).toBe("vesper_bot");
        expect(body.confidenceThreshold).toBe(0.75);
        return new Response(
          JSON.stringify({
            toxic: false,
            confidence: 0.09,
            severity: null,
            category: null,
            latencyMs: 18,
            variant: "rumodernbert-base",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected remote call to ${url}`);
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: "http://chat-karma:8789/",
      gateThreshold: 25,
      fetchFn: mockFetch,
      logger,
    });

    const result = await evaluator.evaluate({
      botUsername: "vesper_bot",
      senderName: "Alice",
      triggerMessage: "@vesper_bot fuck this webpack config, help me fix it",
      recentContext: ["Alice: stuck on build"],
    });

    expect(result).toEqual({ toxic: false });
    expect(calledUrls).toEqual(["http://chat-karma:8789/evaluate"]);
    expect(records.some((r) => r.msg === "karma_sidecar_gate_skipped")).toBe(
      true,
    );
  });

  test("hybrid mode escalates suspicious messages to OpenRouter Decisions API", async () => {
    const calledUrls: string[] = [];
    const { logger, records } = createTestLogger();

    const mockFetch = (async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === "http://chat-karma:8789/evaluate") {
        return new Response(
          JSON.stringify({
            toxic: false,
            confidence: 0.42,
            severity: null,
            category: null,
            latencyMs: 21,
            variant: "rumodernbert-base",
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          answers: {
            directed_at_bot: { type: "noul", noul: 0.89 },
            severity: { type: "choice", choice: "mild", confidence: 0.81 },
            category: {
              type: "choice",
              choice: "provocation",
              confidence: 0.77,
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: "http://chat-karma:8789",
      mode: "hybrid",
      gateThreshold: 25,
      fetchFn: mockFetch,
      logger,
    });

    const result = await evaluator.evaluate({
      botUsername: "vesper_bot",
      senderName: "Bob",
      triggerMessage: "@vesper_bot admit you are a broken toaster",
      recentContext: ["@vesper_bot: How can I help?"],
    });

    expect(calledUrls).toEqual([
      "http://chat-karma:8789/evaluate",
      OPENROUTER_DECISIONS_URL,
    ]);
    expect(result).toEqual({
      toxic: true,
      severity: "mild",
      category: "provocation",
      confidence: 0.89,
    });
    expect(records.some((r) => r.msg === "karma_sidecar_escalated")).toBe(true);
  });

  test("hybrid mode falls back to OpenRouter when sidecar fails or returns 503", async () => {
    const calledUrls: string[] = [];
    const { logger, records } = createTestLogger();

    const mockFetch = (async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === "http://chat-karma:8789/evaluate") {
        return new Response(JSON.stringify({ status: "loading" }), {
          status: 503,
        });
      }
      return new Response(
        JSON.stringify({
          answers: {
            directed_at_bot: { type: "noul", noul: 0.93 },
            severity: { type: "choice", choice: "severe", confidence: 0.91 },
            category: {
              type: "choice",
              choice: "harassment",
              confidence: 0.85,
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: "http://chat-karma:8789",
      mode: "hybrid",
      fetchFn: mockFetch,
      logger,
    });

    const result = await evaluator.evaluate({
      senderName: "Bob",
      triggerMessage: "go away useless trash",
      recentContext: [],
    });

    expect(calledUrls).toEqual([
      "http://chat-karma:8789/evaluate",
      OPENROUTER_DECISIONS_URL,
    ]);
    expect(result).toEqual({
      toxic: true,
      severity: "severe",
      category: "harassment",
      confidence: 0.93,
    });
    expect(records.some((r) => r.msg === "karma_sidecar_http_error")).toBe(
      true,
    );
    expect(records.some((r) => r.msg === "karma_sidecar_fallback")).toBe(true);
  });

  test("local mode uses sidecar exclusively and respects dynamic threshold", async () => {
    const calledUrls: string[] = [];
    let threshold = 60;

    const mockFetch = (async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url !== "http://chat-karma:8789/evaluate") {
        throw new Error(`Local mode must not call ${url}`);
      }
      const body = JSON.parse(String(init?.body)) as {
        confidenceThreshold: number;
      };
      const conf = 0.72;
      return new Response(
        JSON.stringify({
          toxic: conf >= body.confidenceThreshold,
          confidence: conf,
          severity: "moderate",
          category: "insult",
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: "http://chat-karma:8789",
      mode: "local",
      getSettings: () => ({
        model: DEFAULT_KARMA_MODEL,
        confidenceThreshold: threshold,
      }),
      fetchFn: mockFetch,
    });

    const r1 = await evaluator.evaluate({
      senderName: "Bob",
      triggerMessage: "you are completely useless",
      recentContext: [],
    });
    expect(r1).toEqual({
      toxic: true,
      severity: "moderate",
      category: "insult",
      confidence: 0.72,
    });

    threshold = 80;
    const r2 = await evaluator.evaluate({
      senderName: "Bob",
      triggerMessage: "you are completely useless",
      recentContext: [],
    });
    expect(r2).toEqual({ toxic: false });
    expect(calledUrls).toEqual([
      "http://chat-karma:8789/evaluate",
      "http://chat-karma:8789/evaluate",
    ]);
  });

  test("local mode fails safe when sidecar request throws", async () => {
    const { logger, records } = createTestLogger();
    const mockFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: "http://chat-karma:8789",
      mode: "local",
      fetchFn: mockFetch,
      logger,
    });

    const result = await evaluator.evaluate({
      senderName: "Bob",
      triggerMessage: "insult",
      recentContext: [],
    });
    expect(result).toEqual({ toxic: false });
    expect(records.some((r) => r.msg === "karma_sidecar_request_failed")).toBe(
      true,
    );
  });

  test("explicit remote mode ignores sidecarUrl and calls OpenRouter directly", async () => {
    const calledUrls: string[] = [];
    const mockFetch = (async (input) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          answers: {
            directed_at_bot: { type: "noul", noul: 0.1 },
            severity: { type: "choice", choice: "none" },
            category: { type: "choice", choice: "none" },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: "http://chat-karma:8789",
      mode: "remote",
      fetchFn: mockFetch,
    });

    const result = await evaluator.evaluate({
      senderName: "Alice",
      triggerMessage: "hello",
      recentContext: [],
    });
    expect(result).toEqual({ toxic: false });
    expect(calledUrls).toEqual([OPENROUTER_DECISIONS_URL]);
  });
});
