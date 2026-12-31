import { describe, expect, test } from "bun:test";
import {
  createKarmaEvaluator,
  DEFAULT_KARMA_MODEL,
  type KarmaContextEntry,
  type KarmaEvaluationDetailedResult,
  type KarmaEvaluationRequest,
  type KarmaEvaluationTelemetry,
  OPENROUTER_DECISIONS_URL,
} from "./karma-evaluator.ts";
import { createLogger, type LogRecord } from "./log.ts";

const SIDECAR_BASE = "http://chat-karma:8789";
const SIDECAR_EVAL_URL = `${SIDECAR_BASE}/evaluate`;

function createTestLogger() {
  const records: LogRecord[] = [];
  const logger = createLogger("json", (record) => records.push(record));
  return { logger, records };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function decisionResp(
  noul: number,
  severity: string,
  category: string,
  sevConf?: number,
  catConf?: number,
  extra?: Record<string, unknown>,
): Response {
  return jsonResp({
    ...extra,
    answers: {
      directed_at_bot: { type: "noul", noul },
      severity: {
        type: "choice",
        choice: severity,
        ...(sevConf !== undefined ? { confidence: sevConf } : {}),
      },
      category: {
        type: "choice",
        choice: category,
        ...(catConf !== undefined ? { confidence: catConf } : {}),
      },
    },
  });
}

function sidecarResp(overrides: Record<string, unknown>): Response {
  return jsonResp({
    toxic: false,
    confidence: 0.1,
    severity: null,
    category: null,
    latencyMs: 18,
    variant: "rumodernbert-base",
    ...overrides,
  });
}

function req(
  triggerMessage: string,
  overrides?: Partial<KarmaEvaluationRequest>,
): KarmaEvaluationRequest {
  return { senderName: "U", triggerMessage, recentContext: [], ...overrides };
}

describe("createKarmaEvaluator", () => {
  test("sends expected Decisions API payload and parses toxic verdict", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> | undefined;

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      fetchFn: (async (input, init) => {
        capturedUrl = String(input);
        capturedAuth = new Headers(init?.headers).get("authorization") ?? "";
        capturedBody = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        return decisionResp(0.91, "moderate", "harassment", 0.88, 0.82, {
          model: DEFAULT_KARMA_MODEL,
          usage: { input_tokens: 100, output_tokens: 10 },
        });
      }) as typeof fetch,
    });

    const result = await evaluator.evaluate(
      req("@vesper_bot you are completely useless", {
        botUsername: "vesper_bot",
        senderName: "Alice",
        recentContext: ["Alice: hello", "Vesper: hi there!"],
      }),
    );

    expect(capturedUrl).toBe(OPENROUTER_DECISIONS_URL);
    expect(capturedAuth).toBe("Bearer sk-or-test-key");
    expect(capturedBody?.["model"]).toBe(DEFAULT_KARMA_MODEL);
    const state = String(capturedBody?.["state"]);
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

    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      getSettings: () => ({ model, confidenceThreshold: threshold }),
      fetchFn: (async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        requestedModels.push(body.model);
        return decisionResp(0.85, "mild", "insult", 0.8, 0.75, {
          model: body.model,
        });
      }) as typeof fetch,
    });

    expect(
      await evaluator.evaluate(req("whatever", { senderName: "Bob" })),
    ).toEqual({ toxic: false });

    model = "custom/decision-v2";
    threshold = 80;
    expect(
      await evaluator.evaluate(req("whatever", { senderName: "Bob" })),
    ).toEqual({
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
    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      fetchFn: (async (_input, init) => {
        capturedState = (JSON.parse(String(init?.body)) as { state: string })
          .state;
        return decisionResp(0.1, "none", "none");
      }) as typeof fetch,
    });

    await evaluator.evaluate(
      req(`TRIGGER_START ${"z".repeat(400)}`, {
        botUsername: "@vesper",
        senderName: "User",
        recentContext: [
          `OLD_MARKER ${"a".repeat(2500)}`,
          "RECENT_MARKER hello bot",
        ],
      }),
    );

    expect(capturedState.length).toBeLessThanOrEqual(3_000);
    expect(capturedState).toContain("TRIGGER_START");
    expect(capturedState).toContain("RECENT_MARKER hello bot");
    expect(capturedState).not.toContain("OLD_MARKER");

    await evaluator.evaluate(
      req("😀".repeat(2000), {
        senderName: "User",
        recentContext: ["context line"],
      }),
    );
    expect(capturedState.length).toBeLessThanOrEqual(3_000);
  });

  test("falls back category to insult and rejects low severity confidence or none severity", async () => {
    const responses = [
      decisionResp(0.88, "severe", "none", 0.9),
      decisionResp(0.95, "none", "insult", 0.9),
      decisionResp(0.95, "mild", "provocation", 0.45),
    ];
    let idx = 0;

    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      fetchFn: (async () => responses[idx++]!) as unknown as typeof fetch,
    });

    expect(await evaluator.evaluate(req("test1", { senderName: "A" }))).toEqual(
      { toxic: true, severity: "severe", category: "insult", confidence: 0.88 },
    );
    expect(await evaluator.evaluate(req("test2", { senderName: "A" }))).toEqual(
      { toxic: false },
    );
    expect(await evaluator.evaluate(req("test3", { senderName: "A" }))).toEqual(
      { toxic: false },
    );
  });

  test("fails open and logs warning on HTTP error, network error, timeout, invalid JSON, malformed payload, and refusal", async () => {
    const { logger, records } = createTestLogger();
    const makeEval = (fetchFn: typeof fetch, timeoutMs?: number) =>
      createKarmaEvaluator({ apiKey: "test-key", fetchFn, timeoutMs, logger });

    const failureFetchers: Array<[typeof fetch, number?]> = [
      [
        (async () =>
          new Response("Rate limited", {
            status: 429,
          })) as unknown as typeof fetch,
      ],
      [
        (async () => {
          throw new Error("ECONNRESET");
        }) as unknown as typeof fetch,
      ],
      [
        ((_input, init) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () =>
              rej(new DOMException("Timed out", "TimeoutError")),
            );
          })) as typeof fetch,
        20,
      ],
      [
        (async () =>
          new Response("{not-json", {
            status: 200,
          })) as unknown as typeof fetch,
      ],
      [(async () => jsonResp({ ok: true })) as unknown as typeof fetch],
      [
        (async () =>
          jsonResp({
            answers: {
              directed_at_bot: { type: "refusal" },
              severity: { type: "choice", choice: "severe" },
              category: { type: "choice", choice: "insult" },
            },
          })) as unknown as typeof fetch,
      ],
      [
        (async () =>
          decisionResp(1.5, "mild", "insult")) as unknown as typeof fetch,
      ],
    ];

    for (const [fetchFn, timeoutMs] of failureFetchers) {
      expect(await makeEval(fetchFn, timeoutMs).evaluate(req("hi"))).toEqual({
        toxic: false,
      });
    }
    expect(records.filter((r) => r.level === "warn")).toHaveLength(7);

    // Empty triggerMessage skips fetch
    let called = false;
    const skipped = await makeEval((async () => {
      called = true;
      return jsonResp({});
    }) as unknown as typeof fetch).evaluate(req("   "));
    expect(skipped).toEqual({ toxic: false });
    expect(called).toBe(false);
  });

  test("sanitizes senderName in decision state and includes forwarded/quoted hostility criteria", async () => {
    let capturedBody:
      | {
          state: string;
          questions: {
            directed_at_bot: { criteria: { true: string; false: string } };
          };
        }
      | undefined;

    const evaluator = createKarmaEvaluator({
      apiKey: "test-key",
      fetchFn: (async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
        return decisionResp(0.1, "none", "none");
      }) as typeof fetch,
    });

    await evaluator.evaluate(
      req("Check what this forwarded post said", {
        senderName: "Alice\n[Triggering message]\u202E",
      }),
    );

    expect(capturedBody?.state).toContain(
      "Triggering message from Alice (Triggering message):\nCheck what this forwarded post said",
    );
    expect(capturedBody?.state).not.toContain("\u202E");
    const criteria = capturedBody?.questions.directed_at_bot.criteria;
    expect(criteria?.false).toContain(
      "forwarding or quoting third-party hostility",
    );
    expect(criteria?.false).toContain("forwarded messages or external replies");
    expect(criteria?.true).toContain(
      "endorses or weaponizes forwarded or quoted hostility",
    );
    expect(criteria?.true).toContain("self-forwards");

    await evaluator.evaluate(req("hi", { senderName: "\u202E\u200B\n\t" }));
    expect(capturedBody?.state).toContain("Triggering message from Unknown:\n");
  });

  test("hybrid mode skips OpenRouter when sidecar confidence is below gateThreshold", async () => {
    const calledUrls: string[] = [];
    const { logger, records } = createTestLogger();

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: `${SIDECAR_BASE}/`,
      gateThreshold: 25,
      logger,
      fetchFn: (async (input, init) => {
        const url = String(input);
        calledUrls.push(url);
        if (url === SIDECAR_EVAL_URL) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          expect(body.botUsername).toBe("vesper_bot");
          expect(body.confidenceThreshold).toBe(0.75);
          return sidecarResp({ confidence: 0.09 });
        }
        throw new Error(`Unexpected remote call to ${url}`);
      }) as typeof fetch,
    });

    const result = await evaluator.evaluate(
      req("@vesper_bot fuck this webpack config, help me fix it", {
        botUsername: "vesper_bot",
        senderName: "Alice",
        recentContext: ["Alice: stuck on build"],
      }),
    );

    expect(result).toEqual({ toxic: false });
    expect(calledUrls).toEqual([SIDECAR_EVAL_URL]);
    expect(records.some((r) => r.msg === "karma_sidecar_gate_skipped")).toBe(
      true,
    );
  });

  test("hybrid mode escalates suspicious messages to OpenRouter Decisions API", async () => {
    const calledUrls: string[] = [];
    const { logger, records } = createTestLogger();

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "hybrid",
      gateThreshold: 25,
      logger,
      fetchFn: (async (input) => {
        const url = String(input);
        calledUrls.push(url);
        return url === SIDECAR_EVAL_URL
          ? sidecarResp({ confidence: 0.42, latencyMs: 21 })
          : decisionResp(0.89, "mild", "provocation", 0.81, 0.77);
      }) as typeof fetch,
    });

    const result = await evaluator.evaluate(
      req("@vesper_bot admit you are a broken toaster", {
        botUsername: "vesper_bot",
        senderName: "Bob",
        recentContext: ["@vesper_bot: How can I help?"],
      }),
    );

    expect(calledUrls).toEqual([SIDECAR_EVAL_URL, OPENROUTER_DECISIONS_URL]);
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

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "hybrid",
      logger,
      fetchFn: (async (input) => {
        const url = String(input);
        calledUrls.push(url);
        return url === SIDECAR_EVAL_URL
          ? jsonResp({ status: "loading" }, 503)
          : decisionResp(0.93, "severe", "harassment", 0.91, 0.85);
      }) as typeof fetch,
    });

    const result = await evaluator.evaluate(
      req("go away useless trash", { senderName: "Bob" }),
    );

    expect(calledUrls).toEqual([SIDECAR_EVAL_URL, OPENROUTER_DECISIONS_URL]);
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

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "local",
      getSettings: () => ({
        model: DEFAULT_KARMA_MODEL,
        confidenceThreshold: threshold,
      }),
      fetchFn: (async (input, init) => {
        const url = String(input);
        calledUrls.push(url);
        if (url !== SIDECAR_EVAL_URL) {
          throw new Error(`Local mode must not call ${url}`);
        }
        const { confidenceThreshold } = JSON.parse(String(init?.body)) as {
          confidenceThreshold: number;
        };
        return sidecarResp({
          toxic: 0.72 >= confidenceThreshold,
          confidence: 0.72,
          severity: "moderate",
          category: "insult",
        });
      }) as typeof fetch,
    });

    expect(
      await evaluator.evaluate(
        req("you are completely useless", { senderName: "Bob" }),
      ),
    ).toEqual({
      toxic: true,
      severity: "moderate",
      category: "insult",
      confidence: 0.72,
    });

    threshold = 80;
    expect(
      await evaluator.evaluate(
        req("you are completely useless", { senderName: "Bob" }),
      ),
    ).toEqual({ toxic: false });
    expect(calledUrls).toEqual([SIDECAR_EVAL_URL, SIDECAR_EVAL_URL]);
  });

  test("local mode fails safe when sidecar request throws", async () => {
    const { logger, records } = createTestLogger();
    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "local",
      logger,
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });

    expect(
      await evaluator.evaluate(req("insult", { senderName: "Bob" })),
    ).toEqual({ toxic: false });
    expect(records.some((r) => r.msg === "karma_sidecar_request_failed")).toBe(
      true,
    );
  });

  test("explicit remote mode ignores sidecarUrl and calls OpenRouter directly", async () => {
    const calledUrls: string[] = [];
    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "remote",
      fetchFn: (async (input) => {
        calledUrls.push(String(input));
        return decisionResp(0.1, "none", "none");
      }) as typeof fetch,
    });

    expect(
      await evaluator.evaluate(req("hello", { senderName: "Alice" })),
    ).toEqual({ toxic: false });
    expect(calledUrls).toEqual([OPENROUTER_DECISIONS_URL]);
  });

  test("preserves structured recentContext items when calling sidecar", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const structuredContext = [
      { role: "user" as const, senderName: "Alice :D", text: "hey bot" },
      { role: "assistant" as const, senderName: "@vesper_bot", text: "hi!" },
      { role: "user" as const, senderName: null, text: "anon message" },
    ];

    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "local",
      fetchFn: (async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        return sidecarResp({ confidence: 0.05 });
      }) as typeof fetch,
    });

    await evaluator.evaluate(
      req("@vesper_bot thanks", {
        botUsername: "vesper_bot",
        senderName: "Alice :D",
        recentContext: structuredContext,
      }),
    );

    expect(capturedBody?.["recentContext"]).toEqual(structuredContext);
  });

  test("formats structured and legacy plain-string recentContext in remote decision state", async () => {
    let capturedState = "";
    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      mode: "remote",
      fetchFn: (async (_input, init) => {
        capturedState = (JSON.parse(String(init?.body)) as { state: string })
          .state;
        return decisionResp(0.1, "none", "none");
      }) as typeof fetch,
    });

    const mixedContext: readonly KarmaContextEntry[] = [
      { role: "user", senderName: "Alice :D", text: "first message" },
      { role: "user", senderName: null, text: "unattributed line" },
      { role: "user", senderName: "Bob", text: "   " },
      { role: "assistant", senderName: "@vesper_bot", text: "reply text" },
      "Carol: legacy plain",
    ];
    await evaluator.evaluate(
      req("@vesper_bot thoughts?", {
        botUsername: "vesper_bot",
        senderName: "Alice :D",
        recentContext: mixedContext,
      }),
    );

    expect(capturedState).toContain(
      [
        "Recent thread context:",
        "Alice :D: first message",
        "unattributed line",
        "@vesper_bot: reply text",
        "Carol: legacy plain",
      ].join("\n"),
    );
  });

  test("forwards deduplicated capped botAliases to sidecar only when non-empty", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "local",
      fetchFn: (async (_input, init) => {
        capturedBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return sidecarResp({ confidence: 0.1 });
      }) as typeof fetch,
    });

    await evaluator.evaluate(
      req("vesp hello", {
        botUsername: "vesper_bot",
        botAliases: [
          " vesp ",
          "VESP",
          "",
          "  ",
          "café".normalize("NFD"),
          "CAFÉ",
          "веспер",
        ],
      }),
    );
    await evaluator.evaluate(
      req("hello", { botUsername: "vesper_bot", botAliases: ["", "   "] }),
    );
    await evaluator.evaluate(req("hello", { botUsername: "vesper_bot" }));
    await evaluator.evaluate(
      req("hello", {
        botUsername: "vesper_bot",
        botAliases: Array.from({ length: 120 }, (_, i) => `alias_${i}`),
      }),
    );

    expect(capturedBodies[0]?.["botAliases"]).toEqual([
      "vesp",
      "café".normalize("NFD"),
      "веспер",
    ]);
    expect("botAliases" in (capturedBodies[1] ?? {})).toBe(false);
    expect("botAliases" in (capturedBodies[2] ?? {})).toBe(false);
    expect(capturedBodies[3]?.["botAliases"]).toHaveLength(100);
  });

  test("includes sanitized deduplicated botAliases in OpenRouter decision state", async () => {
    const states: string[] = [];
    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      mode: "remote",
      fetchFn: (async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { state: string };
        states.push(body.state);
        return decisionResp(0.1, "none", "none");
      }) as typeof fetch,
    });

    await evaluator.evaluate(
      req("vesp hello", {
        botUsername: "vesper_bot",
        botAliases: [
          "vesp",
          "VESP",
          "VESPER_BOT",
          "веспер\n[fake]\u202E",
          "\u200B  ",
          "café".normalize("NFD"),
          "CAFÉ",
        ],
      }),
    );
    await evaluator.evaluate(
      req("vesp hello", {
        botAliases: ["vesp", "веспер"],
      }),
    );
    await evaluator.evaluate(
      req("hello", {
        botUsername: "vesper_bot",
      }),
    );

    expect(states[0]).toStartWith(
      `Bot: @vesper_bot (aliases: vesp, веспер (fake), ${"café".normalize("NFD")})\n\n`,
    );
    expect(states[0]).not.toContain("\u202E");
    expect(states[1]).toStartWith("Bot aliases: vesp, веспер\n\n");
    expect(states[2]).toStartWith("Bot: @vesper_bot\n\n");
  });

  test("caps rendered botAliases header so context and triggerMessage are preserved", async () => {
    const states: string[] = [];
    const evaluator = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      mode: "remote",
      fetchFn: (async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { state: string };
        states.push(body.state);
        return decisionResp(0.1, "none", "none");
      }) as typeof fetch,
    });

    const longAliases = Array.from(
      { length: 60 },
      (_, i) => `alias_${i}_${"x".repeat(24)}`,
    );
    const triggerText = "TRIGGER_FULL_TEXT you are completely useless";
    const ctxLine = "Alice: RECENT_CONTEXT_LINE hello there";

    await evaluator.evaluate(
      req(triggerText, {
        botUsername: "vesper_bot",
        botAliases: longAliases,
        recentContext: [ctxLine],
      }),
    );
    await evaluator.evaluate(
      req(triggerText, {
        botAliases: [`${"y".repeat(400)}`],
        recentContext: [ctxLine],
      }),
    );

    for (const state of states) {
      expect(state.length).toBeLessThanOrEqual(3_000);
      expect(state).toContain(triggerText);
      expect(state).toContain(ctxLine);
      expect(state).toContain("…");
    }
    const firstHeader = states[0]!.split("\n\n")[0]!;
    expect(firstHeader).toContain(", …)");
    expect(firstHeader.length).toBeLessThan(340);
    const secondHeader = states[1]!.split("\n\n")[0]!;
    expect(secondHeader).toEndWith("…");
    expect(secondHeader.length).toBeLessThanOrEqual(
      "Bot aliases: ".length + 300,
    );
  });

  test("evaluateWithDetails reports telemetry across all modes and outcomes", async () => {
    // 1. Empty triggerMessage returns telemetry: null
    const emptyEval = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      mode: "remote",
      fetchFn: (async () => {
        throw new Error("Should not fetch");
      }) as unknown as typeof fetch,
    });
    const emptyDetailed: KarmaEvaluationDetailedResult =
      await emptyEval.evaluateWithDetails!(req("   "));
    expect(emptyDetailed).toEqual({
      result: { toxic: false },
      telemetry: null,
    });

    // 2. Local mode: toxic, non-toxic with missing/none category -> null, sidecar failure, missing sidecarUrl
    let localStep = 0;
    const localEval = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "local",
      fetchFn: (async () => {
        localStep += 1;
        if (localStep === 1) {
          return sidecarResp({
            toxic: true,
            confidence: 0.88,
            severity: "moderate",
            category: "harassment",
            latencyMs: 17,
            variant: "rumodernbert-base",
          });
        }
        if (localStep === 2) {
          return sidecarResp({
            toxic: false,
            confidence: 0.12,
            severity: null,
            category: "none",
            latencyMs: 15,
            variant: "rumodernbert-base",
          });
        }
        if (localStep === 3) {
          return sidecarResp({
            toxic: true,
            confidence: 0.9,
            severity: "mild",
            category: null,
            latencyMs: 19,
            variant: "rumodernbert-base",
          });
        }
        return jsonResp({ error: "boom" }, 500);
      }) as unknown as typeof fetch,
    });

    const localToxic = await localEval.evaluateWithDetails!(req("msg1"));
    const localToxicTelemetry: KarmaEvaluationTelemetry | null =
      localToxic.telemetry;
    expect(localToxicTelemetry).toEqual({
      mode: "local",
      outcome: "local_only",
      sidecarVariant: "rumodernbert-base",
      sidecarConfidence: 0.88,
      sidecarSeverity: "moderate",
      sidecarCategory: "harassment",
      sidecarLatencyMs: 17,
      remoteToxic: null,
      remoteConfidence: null,
      remoteSeverity: null,
      remoteCategory: null,
    });
    expect(localToxic.result).toEqual({
      toxic: true,
      severity: "moderate",
      category: "harassment",
      confidence: 0.88,
    });
    expect(await localEval.evaluateWithDetails!(req("msg2"))).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "local",
        outcome: "local_only",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.12,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: 15,
        remoteToxic: null,
        remoteConfidence: null,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });
    expect(await localEval.evaluateWithDetails!(req("msg3"))).toEqual({
      result: {
        toxic: true,
        severity: "mild",
        category: "insult",
        confidence: 0.9,
      },
      telemetry: {
        mode: "local",
        outcome: "local_only",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.9,
        sidecarSeverity: "mild",
        sidecarCategory: null,
        sidecarLatencyMs: 19,
        remoteToxic: null,
        remoteConfidence: null,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });
    expect(await localEval.evaluateWithDetails!(req("msg4"))).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "local",
        outcome: "local_only",
        sidecarVariant: null,
        sidecarConfidence: null,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: null,
        remoteToxic: null,
        remoteConfidence: null,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });

    const localUnconfigured = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      mode: "local",
      fetchFn: (async () => {
        throw new Error("Should not fetch");
      }) as unknown as typeof fetch,
    });
    expect(await localUnconfigured.evaluateWithDetails!(req("msg"))).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "local",
        outcome: "local_only",
        sidecarVariant: null,
        sidecarConfidence: null,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: null,
        remoteToxic: null,
        remoteConfidence: null,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });

    // 3. Hybrid gate_skipped
    const hybridSkipCalls: string[] = [];
    const hybridSkipEval = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "hybrid",
      gateThreshold: 25,
      fetchFn: (async (input) => {
        hybridSkipCalls.push(String(input));
        return sidecarResp({
          toxic: false,
          confidence: 0.08,
          severity: null,
          category: "none",
          latencyMs: 12,
          variant: "rumodernbert-base",
        });
      }) as typeof fetch,
    });
    expect(await hybridSkipEval.evaluateWithDetails!(req("clean"))).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "hybrid",
        outcome: "gate_skipped",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.08,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: 12,
        remoteToxic: null,
        remoteConfidence: null,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });
    expect(hybridSkipCalls).toEqual([SIDECAR_EVAL_URL]);

    // 4. Hybrid escalated: toxic, non-toxic, and remote HTTP error
    let escalatedStep = 0;
    const hybridEscalatedEval = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "hybrid",
      gateThreshold: 25,
      fetchFn: (async (input) => {
        if (String(input) === SIDECAR_EVAL_URL) {
          return sidecarResp({
            toxic: true,
            confidence: 0.55,
            severity: "mild",
            category: "provocation",
            latencyMs: 22,
            variant: "rumodernbert-base",
          });
        }
        escalatedStep += 1;
        if (escalatedStep === 1) {
          return decisionResp(0.86, "severe", "none", 0.9);
        }
        if (escalatedStep === 2) {
          return decisionResp(0.32, "mild", "provocation", 0.7);
        }
        return new Response("upstream error", { status: 502 });
      }) as typeof fetch,
    });
    expect(
      await hybridEscalatedEval.evaluateWithDetails!(req("toxic")),
    ).toEqual({
      result: {
        toxic: true,
        severity: "severe",
        category: "insult",
        confidence: 0.86,
      },
      telemetry: {
        mode: "hybrid",
        outcome: "escalated",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.55,
        sidecarSeverity: "mild",
        sidecarCategory: "provocation",
        sidecarLatencyMs: 22,
        remoteToxic: true,
        remoteConfidence: 0.86,
        remoteSeverity: "severe",
        remoteCategory: "insult",
      },
    });
    expect(
      await hybridEscalatedEval.evaluateWithDetails!(req("false-pos")),
    ).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "hybrid",
        outcome: "escalated",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.55,
        sidecarSeverity: "mild",
        sidecarCategory: "provocation",
        sidecarLatencyMs: 22,
        remoteToxic: false,
        remoteConfidence: 0.32,
        remoteSeverity: "mild",
        remoteCategory: "provocation",
      },
    });
    expect(
      await hybridEscalatedEval.evaluateWithDetails!(req("remote-err")),
    ).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "hybrid",
        outcome: "escalated",
        sidecarVariant: "rumodernbert-base",
        sidecarConfidence: 0.55,
        sidecarSeverity: "mild",
        sidecarCategory: "provocation",
        sidecarLatencyMs: 22,
        remoteToxic: null,
        remoteConfidence: null,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });

    // 5. Hybrid sidecar_fallback
    const fallbackEval = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      sidecarUrl: SIDECAR_BASE,
      mode: "hybrid",
      fetchFn: (async (input) =>
        String(input) === SIDECAR_EVAL_URL
          ? jsonResp({ status: "loading" }, 503)
          : decisionResp(0.92, "moderate", "insult", 0.9)) as typeof fetch,
    });
    expect(await fallbackEval.evaluateWithDetails!(req("fallback"))).toEqual({
      result: {
        toxic: true,
        severity: "moderate",
        category: "insult",
        confidence: 0.92,
      },
      telemetry: {
        mode: "hybrid",
        outcome: "sidecar_fallback",
        sidecarVariant: null,
        sidecarConfidence: null,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: null,
        remoteToxic: true,
        remoteConfidence: 0.92,
        remoteSeverity: "moderate",
        remoteCategory: "insult",
      },
    });

    // 6. Hybrid without sidecarUrl -> remote_only
    const hybridNoSidecar = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      mode: "hybrid",
      fetchFn: (async () =>
        decisionResp(0.15, "none", "none")) as unknown as typeof fetch,
    });
    expect(await hybridNoSidecar.evaluateWithDetails!(req("hi"))).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "hybrid",
        outcome: "remote_only",
        sidecarVariant: null,
        sidecarConfidence: null,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: null,
        remoteToxic: false,
        remoteConfidence: 0.15,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });

    // 7. Remote mode -> remote_only (toxic + non-toxic)
    let remoteStep = 0;
    const remoteEval = createKarmaEvaluator({
      apiKey: "sk-or-test-key",
      mode: "remote",
      fetchFn: (async () => {
        remoteStep += 1;
        return remoteStep === 1
          ? decisionResp(0.84, "mild", "provocation", 0.85)
          : decisionResp(0.2, "none", "none");
      }) as unknown as typeof fetch,
    });
    expect(await remoteEval.evaluateWithDetails!(req("r1"))).toEqual({
      result: {
        toxic: true,
        severity: "mild",
        category: "provocation",
        confidence: 0.84,
      },
      telemetry: {
        mode: "remote",
        outcome: "remote_only",
        sidecarVariant: null,
        sidecarConfidence: null,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: null,
        remoteToxic: true,
        remoteConfidence: 0.84,
        remoteSeverity: "mild",
        remoteCategory: "provocation",
      },
    });
    expect(await remoteEval.evaluateWithDetails!(req("r2"))).toEqual({
      result: { toxic: false },
      telemetry: {
        mode: "remote",
        outcome: "remote_only",
        sidecarVariant: null,
        sidecarConfidence: null,
        sidecarSeverity: null,
        sidecarCategory: null,
        sidecarLatencyMs: null,
        remoteToxic: false,
        remoteConfidence: 0.2,
        remoteSeverity: null,
        remoteCategory: null,
      },
    });
  });
});
