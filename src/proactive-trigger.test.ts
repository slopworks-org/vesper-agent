import { describe, expect, test } from "bun:test";
import {
  createHttpProactiveTriggerClient,
  DEFAULT_PROACTIVE_PREDICT_TIMEOUT_MS,
  getProactivePreFilterSkipReason,
  HttpProactiveTriggerClient,
  type ProactiveActiveAction,
  type ProactiveProbabilities,
  type ProactiveThresholds,
  ProactiveWindowBuffer,
  type ProactiveWindowMessage,
  selectProactiveAction,
} from "./proactive-trigger.ts";

function makeMsg(
  overrides: Partial<ProactiveWindowMessage> & { msgId: number },
): ProactiveWindowMessage {
  return {
    ts: 1_700_000_000 + overrides.msgId,
    senderId: "101",
    text: `msg-${overrides.msgId}`,
    isBot: false,
    replyToId: null,
    replyToText: null,
    media: null,
    stickerEmoji: null,
    forwarded: false,
    ...overrides,
  };
}

describe("selectProactiveAction", () => {
  const allEnabled: Record<ProactiveActiveAction, boolean> = {
    react: true,
    reply_world: true,
    reply_memory: true,
    reply_social: true,
  };

  const defaultThresholds: ProactiveThresholds = {
    react: 0.4,
    reply_world: 0.5,
    reply_memory: 0.4,
    reply_social: 0.35,
  };

  test("returns silent when all heads are below threshold", () => {
    const probs: ProactiveProbabilities = {
      react: 0.39,
      reply_world: 0.49,
      reply_memory: 0.39,
      reply_social: 0.34,
    };
    expect(selectProactiveAction(probs, defaultThresholds, allEnabled)).toBe(
      "silent",
    );
  });

  test("picks the enabled head with the largest non-negative margin", () => {
    const probs: ProactiveProbabilities = {
      react: 0.55, // margin 0.15
      reply_world: 0.72, // margin 0.22
      reply_memory: 0.45, // margin 0.05
      reply_social: 0.52, // margin 0.17
    };
    expect(selectProactiveAction(probs, defaultThresholds, allEnabled)).toBe(
      "reply_world",
    );
  });

  test("skips disabled heads and falls back to next qualifying head or silent", () => {
    const probs: ProactiveProbabilities = {
      react: 0.42, // margin 0.02
      reply_world: 0.85, // margin 0.35 (disabled)
      reply_memory: 0.2,
      reply_social: 0.6, // margin 0.25 (disabled)
    };
    expect(
      selectProactiveAction(probs, defaultThresholds, {
        react: true,
        reply_world: false,
        reply_memory: true,
        reply_social: false,
      }),
    ).toBe("react");

    expect(
      selectProactiveAction(probs, defaultThresholds, {
        react: false,
        reply_world: false,
        reply_memory: true,
        reply_social: false,
      }),
    ).toBe("silent");
  });

  test("breaks ties in order: react > reply_world > reply_memory > reply_social", () => {
    const thresholds: ProactiveThresholds = {
      react: 0.5,
      reply_world: 0.5,
      reply_memory: 0.5,
      reply_social: 0.5,
    };
    const tied: ProactiveProbabilities = {
      react: 0.6,
      reply_world: 0.6,
      reply_memory: 0.6,
      reply_social: 0.6,
    };
    expect(selectProactiveAction(tied, thresholds, allEnabled)).toBe("react");
    expect(
      selectProactiveAction(tied, thresholds, {
        ...allEnabled,
        react: false,
      }),
    ).toBe("reply_world");
    expect(
      selectProactiveAction(tied, thresholds, {
        ...allEnabled,
        react: false,
        reply_world: false,
      }),
    ).toBe("reply_memory");
    expect(
      selectProactiveAction(tied, thresholds, {
        ...allEnabled,
        react: false,
        reply_world: false,
        reply_memory: false,
      }),
    ).toBe("reply_social");
  });

  test("treats exact zero margin (prob === threshold) as qualifying", () => {
    const probs: ProactiveProbabilities = {
      react: 0.1,
      reply_world: 0.1,
      reply_memory: 0.1,
      reply_social: 0.35,
    };
    expect(selectProactiveAction(probs, defaultThresholds, allEnabled)).toBe(
      "reply_social",
    );
  });
});

describe("getProactivePreFilterSkipReason", () => {
  test("returns bot_sender for bot messages", () => {
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 1, isBot: true, text: "hello" }),
      ),
    ).toBe("bot_sender");
  });

  test("returns slash_command for slash commands", () => {
    expect(
      getProactivePreFilterSkipReason(makeMsg({ msgId: 1, text: "/help" })),
    ).toBe("slash_command");
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 2, text: "  /start_123@bot foo" }),
      ),
    ).toBe("slash_command");
  });

  test("returns no_text for empty or whitespace-only text", () => {
    expect(
      getProactivePreFilterSkipReason(makeMsg({ msgId: 1, text: "" })),
    ).toBe("no_text");
    expect(
      getProactivePreFilterSkipReason(makeMsg({ msgId: 2, text: "   \n\t " })),
    ).toBe("no_text");
  });

  test("returns other_user_mention for messages starting with @username", () => {
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 1, text: "@alice куда идем?" }),
      ),
    ).toBe("other_user_mention");
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 2, text: "  @russia_putin_victory_1337, доту когда" }),
      ),
    ).toBe("other_user_mention");
    expect(
      getProactivePreFilterSkipReason(makeMsg({ msgId: 3, text: "@seaz96" })),
    ).toBe("other_user_mention");
  });

  test("returns null for normal human messages including mid-sentence mentions, emails, and non-command slashes", () => {
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 1, text: "Anyone up for coffee?" }),
      ),
    ).toBeNull();
    expect(
      getProactivePreFilterSkipReason(makeMsg({ msgId: 2, text: "/ shrugs" })),
    ).toBeNull();
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 3, text: "Check out the post in @durov channel" }),
      ),
    ).toBeNull();
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 4, text: "contact alice@example.com for access" }),
      ),
    ).toBeNull();
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 5, text: "@ab too short to be a username" }),
      ),
    ).toBeNull();
  });
});

describe("ProactiveWindowBuffer", () => {
  test("keeps bounded chronological window, deduplicates by msgId, and returns defensive copies", () => {
    const buffer = new ProactiveWindowBuffer({ maxMessagesPerThread: 3 });

    buffer.push("-1001", makeMsg({ msgId: 1, text: "first" }));
    buffer.push("-1001", makeMsg({ msgId: 2, text: "second" }));
    buffer.push("-1001", makeMsg({ msgId: 2, text: "second-updated" }));
    buffer.push("-1001", makeMsg({ msgId: 3, text: "third" }));
    buffer.push("-1001", makeMsg({ msgId: 4, text: "fourth" }));

    const win = buffer.getWindow("-1001");
    expect(win.map((m) => [m.msgId, m.text])).toEqual([
      [2, "second-updated"],
      [3, "third"],
      [4, "fourth"],
    ]);

    // Defensive copy check
    win[0]!.text = "mutated";
    win.push(makeMsg({ msgId: 99, text: "extra" }));
    expect(buffer.getWindow("-1001").map((m) => [m.msgId, m.text])).toEqual([
      [2, "second-updated"],
      [3, "third"],
      [4, "fourth"],
    ]);
  });

  test("updates message text in place without altering order", () => {
    const buffer = new ProactiveWindowBuffer({ maxMessagesPerThread: 5 });
    buffer.push("-1001", makeMsg({ msgId: 10, text: "old" }));
    buffer.push("-1001", makeMsg({ msgId: 11, text: "next" }));

    buffer.updateMessageText("-1001", 10, "edited");
    buffer.updateMessageText("-1001", 999, "missing");
    buffer.updateMessageText("-9999", 10, "missing-thread");

    expect(buffer.getWindow("-1001").map((m) => [m.msgId, m.text])).toEqual([
      [10, "edited"],
      [11, "next"],
    ]);
  });

  test("evicts least-recently-used threads when maxThreads is exceeded", () => {
    const buffer = new ProactiveWindowBuffer({
      maxMessagesPerThread: 5,
      maxThreads: 2,
    });

    buffer.push("t1", makeMsg({ msgId: 1, text: "a" }));
    buffer.push("t2", makeMsg({ msgId: 2, text: "b" }));
    // Touch t1 so t2 becomes LRU
    buffer.push("t1", makeMsg({ msgId: 3, text: "c" }));
    // Adding t3 evicts t2
    buffer.push("t3", makeMsg({ msgId: 4, text: "d" }));

    expect(buffer.getWindow("t2")).toEqual([]);
    expect(buffer.getWindow("t1").map((m) => m.msgId)).toEqual([1, 3]);
    expect(buffer.getWindow("t3").map((m) => m.msgId)).toEqual([4]);

    buffer.clearThread("t1");
    expect(buffer.getWindow("t1")).toEqual([]);
  });

  test("auto-clears buffered messages when epoch changes on push, updateMessageText, or getWindow", () => {
    const buffer = new ProactiveWindowBuffer({ maxMessagesPerThread: 5 });

    buffer.push("-1001", makeMsg({ msgId: 1, text: "before-clear-1" }), 0);
    buffer.push("-1001", makeMsg({ msgId: 2, text: "before-clear-2" }), 0);
    expect(buffer.getWindow("-1001", 0).map((m) => m.msgId)).toEqual([1, 2]);

    // Pushing under a new epoch clears pre-clear messages first
    buffer.push("-1001", makeMsg({ msgId: 3, text: "after-clear" }), 1);
    expect(buffer.getWindow("-1001", 1).map((m) => [m.msgId, m.text])).toEqual([
      [3, "after-clear"],
    ]);

    // Reading with a newer epoch auto-clears and returns []
    expect(buffer.getWindow("-1001", 2)).toEqual([]);
    // Old epoch messages are gone even if queried with the previous epoch
    expect(buffer.getWindow("-1001", 1)).toEqual([]);

    // Editing under a newer epoch auto-clears buffered messages
    buffer.push("-1002", makeMsg({ msgId: 10, text: "stale" }), 3);
    buffer.updateMessageText("-1002", 10, "edited-after-clear", 4);
    expect(buffer.getWindow("-1002", 4)).toEqual([]);
    expect(buffer.getWindow("-1002", 3)).toEqual([]);
  });
});

describe("HttpProactiveTriggerClient", () => {
  const thresholds: ProactiveThresholds = {
    react: 0.4,
    reply_world: 0.5,
    reply_memory: 0.4,
    reply_social: 0.35,
  };

  test("posts messages and thresholds to /predict and parses camelCase and snake_case responses", async () => {
    const seenRequests: Array<{ url: string; method: string; body: unknown }> =
      [];
    const fakeFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      seenRequests.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          action: "reply_social",
          probabilities: {
            react: 0.12,
            reply_world: 0.05,
            reply_memory: 0.09,
            reply_social: 0.64,
          },
          skipped_reason: null,
          latency_ms: 18,
          model_variant: "tiny-v1",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const client = createHttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090/",
      fetchFn: fakeFetch,
    });

    const msg = makeMsg({ msgId: 7, text: "Good morning everyone!" });
    const result = await client.predict([msg], thresholds);

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]).toEqual({
      url: "http://sidecar.local:8090/predict",
      method: "POST",
      body: { messages: [msg], thresholds },
    });
    expect(result).toEqual({
      action: "reply_social",
      probabilities: {
        react: 0.12,
        reply_world: 0.05,
        reply_memory: 0.09,
        reply_social: 0.64,
      },
      skippedReason: null,
      latencyMs: 18,
      variant: "tiny-v1",
    });
  });

  test("rejects non-2xx HTTP status, invalid JSON, and malformed predict payloads", async () => {
    const statusClient = new HttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () => new Response("Service busy", { status: 503 }),
    });
    await expect(
      statusClient.predict([makeMsg({ msgId: 1 })], thresholds),
    ).rejects.toThrow("HTTP 503");

    const badJsonClient = new HttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () => new Response("not-json", { status: 200 }),
    });
    await expect(
      badJsonClient.predict([makeMsg({ msgId: 1 })], thresholds),
    ).rejects.toThrow("invalid JSON");

    const badShapeClient = new HttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            action: "unknown_action",
            probabilities: {
              react: 0.1,
              reply_world: 0.1,
              reply_memory: 0.1,
              reply_social: 0.1,
            },
          }),
          { status: 200 },
        ),
    });
    await expect(
      badShapeClient.predict([makeMsg({ msgId: 1 })], thresholds),
    ).rejects.toThrow("unknown action");

    const badProbClient = new HttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            action: "silent",
            probabilities: {
              react: "0.1",
              reply_world: 0.1,
              reply_memory: 0.1,
              reply_social: 0.1,
            },
          }),
          { status: 200 },
        ),
    });
    await expect(
      badProbClient.predict([makeMsg({ msgId: 1 })], thresholds),
    ).rejects.toThrow("probabilities.react");
  });

  test("enforces predict timeout via AbortSignal", async () => {
    const client = createHttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      predictTimeoutMs: 25,
      fetchFn: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("Aborted"));
          });
        }),
    });

    await expect(
      client.predict([makeMsg({ msgId: 1 })], thresholds),
    ).rejects.toThrow();
  });

  test("checkHealth reports healthy, unhealthy, HTTP error, and timeout/network failure without throwing", async () => {
    const okClient = createHttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090/",
      fetchFn: async (input) => {
        expect(String(input)).toBe("http://sidecar.local:8090/health");
        return new Response(JSON.stringify({ status: "ok", variant: "tiny" }), {
          status: 200,
        });
      },
    });
    const ok = await okClient.checkHealth();
    expect(ok.configured).toBe(true);
    expect(ok.available).toBe(true);
    expect(ok.variant).toBe("tiny");
    expect(ok.error).toBeNull();
    expect(typeof ok.latencyMs).toBe("number");

    const unhealthyClient = createHttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            variant: "tiny",
            error: "model loading",
          }),
          { status: 200 },
        ),
    });
    const unhealthy = await unhealthyClient.checkHealth();
    expect(unhealthy).toMatchObject({
      configured: true,
      available: false,
      variant: "tiny",
      error: "model loading",
    });

    const httpErrorClient = createHttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () => new Response("err", { status: 502 }),
    });
    const httpErr = await httpErrorClient.checkHealth();
    expect(httpErr).toMatchObject({
      configured: true,
      available: false,
      variant: null,
      error: "HTTP 502",
    });

    const loadingClient = createHttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () =>
        new Response(JSON.stringify({ status: "loading", error: null }), {
          status: 503,
        }),
    });
    const loading = await loadingClient.checkHealth();
    expect(loading).toMatchObject({
      configured: true,
      available: false,
      variant: null,
      error: "HTTP 503: loading",
    });

    const netErrorClient = createHttpProactiveTriggerClient({
      baseUrl: "http://sidecar.local:8090",
      fetchFn: async () => {
        throw new Error("Connection refused");
      },
    });
    const netErr = await netErrorClient.checkHealth();
    expect(netErr).toMatchObject({
      configured: true,
      available: false,
      variant: null,
      error: "Connection refused",
    });
  });

  test("uses a 10-second default predict timeout to handle CPU-bound sidecars", () => {
    expect(DEFAULT_PROACTIVE_PREDICT_TIMEOUT_MS).toBe(10_000);
  });
});
