import { describe, expect, test } from "bun:test";
import {
  AudioTranscriptionError,
  type AudioTranscriptionRequest,
  computeMaxTranscriptionOutputTokens,
  createFallbackAudioTranscriber,
  createOpenRouterAudioTranscriber,
  createOpenRouterLlmAudioTranscriber,
  createOpenRouterSttAudioTranscriber,
  createSidecarAudioTranscriber,
  isLikelySttModelId,
  type LlmTranscriptionCallRequest,
  OPENROUTER_AUDIO_TRANSCRIPTIONS_URL,
  VoiceTranscriptLruCache,
} from "./audio-transcriber.ts";
import type { LogFields, Logger } from "./log.ts";

const SAMPLE_OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);

function makeReq(
  overrides?: Partial<AudioTranscriptionRequest>,
): AudioTranscriptionRequest {
  return {
    bytes: SAMPLE_OGG,
    format: "ogg",
    mimeType: "audio/ogg",
    fileName: "voice.ogg",
    durationSec: 5,
    model: "google/gemini-3.1-flash-lite",
    ...overrides,
  };
}

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

async function catchTranscriptionError(
  fn: () => Promise<unknown>,
): Promise<AudioTranscriptionError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AudioTranscriptionError);
    return error as AudioTranscriptionError;
  }
  throw new Error("Expected AudioTranscriptionError");
}

describe("createOpenRouterLlmAudioTranscriber", () => {
  test("sends input_audio with raw base64, format ogg, zero tools, reasoning disabled, and duration-proportional maxOutputTokens", async () => {
    const calls: LlmTranscriptionCallRequest[] = [];
    const transcriber = createOpenRouterLlmAudioTranscriber({
      apiKey: "sk-or-secret-llm-key",
      client: {
        callModel(request) {
          calls.push(request);
          return { getText: async () => "  Hello from Telegram voice note!  " };
        },
      },
    });

    const result = await transcriber.transcribe(makeReq({ durationSec: 45 }));

    expect(result.text).toBe("Hello from Telegram voice note!");
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.model).toBe("google/gemini-3.1-flash-lite");
    expect("tools" in req).toBe(false);
    expect(req.reasoning).toEqual({ enabled: false });
    expect(req.maxOutputTokens).toBe(computeMaxTranscriptionOutputTokens(45));
    expect(req.maxOutputTokens).toBe(45 * 6 + 64);
    expect(req.instructions).toContain("verbatim");
    expect(req.instructions).toContain("Never answer questions");
    expect(req.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_audio",
            inputAudio: {
              data: Buffer.from(SAMPLE_OGG).toString("base64"),
              format: "ogg" as unknown as "mp3",
            },
          },
        ],
      },
    ]);
  });

  test("retries once without reasoning when model rejects reasoning config with HTTP 400 or 422", async () => {
    const calls: LlmTranscriptionCallRequest[] = [];
    const transcriber = createOpenRouterLlmAudioTranscriber({
      apiKey: "sk-or-secret-key",
      client: {
        callModel(request) {
          calls.push(request);
          return {
            getText: async () => {
              if (request.reasoning !== undefined) {
                throw httpError("Reasoning is mandatory for this model", 400);
              }
              return "Transcribed with mandatory reasoning";
            },
          };
        },
      },
    });

    const result = await transcriber.transcribe(
      makeReq({ durationSec: 12, model: "google/gemini-3.5-flash-lite" }),
    );
    expect(result.text).toBe("Transcribed with mandatory reasoning");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.reasoning).toEqual({ enabled: false });
    expect(calls[1]!.reasoning).toBeUndefined();
  });

  test("classifies 400/422 (after fallback) as permanent, 429/5xx as transient, and redacts apiKey", async () => {
    const apiKey = "sk-or-v1-TOPSECRET999";
    const failing = (msg: string, code: number) =>
      createOpenRouterLlmAudioTranscriber({
        apiKey,
        client: {
          callModel: () => ({
            getText: async () => {
              throw httpError(msg, code);
            },
          }),
        },
      });

    const permErr = await catchTranscriptionError(() =>
      failing(`Invalid input for ${apiKey}`, 422).transcribe(makeReq()),
    );
    expect(permErr.kind).toBe("permanent");
    expect(permErr.message).not.toContain(apiKey);
    expect(permErr.message).toContain("[REDACTED]");

    const transErr = await catchTranscriptionError(() =>
      failing("Rate limit exceeded", 429).transcribe(makeReq()),
    );
    expect(transErr.kind).toBe("transient");
  });
});

describe("createOpenRouterSttAudioTranscriber", () => {
  test("POSTs multipart FormData with audio/ogg file and model and parses { text }", async () => {
    let captured:
      | {
          url: string;
          auth: string;
          model: string;
          fileName: string;
          fileType: string;
          bytes: Uint8Array;
        }
      | undefined;

    const stt = createOpenRouterSttAudioTranscriber({
      apiKey: "sk-or-stt-secret",
      fetchFn: async (input, init) => {
        const form = init?.body as FormData;
        const file = form.get("file") as File;
        captured = {
          url: String(input),
          auth: new Headers(init?.headers).get("authorization") ?? "",
          model: String(form.get("model")),
          fileName: file.name,
          fileType: file.type,
          bytes: new Uint8Array(await file.arrayBuffer()),
        };
        return new Response(JSON.stringify({ text: "  Spoken text here " }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const result = await stt.transcribe(
      makeReq({ durationSec: 10, model: "openai/gpt-4o-mini-transcribe" }),
    );
    expect(result.text).toBe("Spoken text here");
    expect(captured).toEqual({
      url: OPENROUTER_AUDIO_TRANSCRIPTIONS_URL,
      auth: "Bearer sk-or-stt-secret",
      model: "openai/gpt-4o-mini-transcribe",
      fileName: "voice.ogg",
      fileType: "audio/ogg",
      bytes: SAMPLE_OGG,
    });
  });

  test("redacts apiKey and classifies permanent vs transient STT HTTP errors", async () => {
    const apiKey = "sk-or-stt-SECRET-KEY";

    const err404 = await catchTranscriptionError(() =>
      createOpenRouterSttAudioTranscriber({
        apiKey,
        fetchFn: async () =>
          new Response(`Model not found for ${apiKey}`, { status: 404 }),
      }).transcribe(makeReq({ model: "openai/missing-transcribe" })),
    );
    expect(err404.kind).toBe("permanent");
    expect(err404.message).not.toContain(apiKey);
    expect(err404.message).toContain("[REDACTED]");

    const err503 = await catchTranscriptionError(() =>
      createOpenRouterSttAudioTranscriber({
        apiKey,
        fetchFn: async () =>
          new Response("Service unavailable", { status: 503 }),
      }).transcribe(makeReq({ model: "openai/gpt-4o-mini-transcribe" })),
    );
    expect(err503.kind).toBe("transient");
  });
});

describe("createOpenRouterAudioTranscriber composite routing", () => {
  test("routes STT models to STT backend and audio LLMs to LLM backend", async () => {
    const routed: string[] = [];
    const composite = createOpenRouterAudioTranscriber({
      apiKey: "sk-key",
      isSttModel: (modelId) => modelId === "custom/stt-v1",
      llmTranscriber: {
        transcribe: async (req) => {
          routed.push(`llm:${req.model}`);
          return { text: "from-llm" };
        },
      },
      sttTranscriber: {
        transcribe: async (req) => {
          routed.push(`stt:${req.model}`);
          return { text: "from-stt" };
        },
      },
    });

    expect(
      await composite.transcribe(makeReq({ model: "custom/stt-v1" })),
    ).toEqual({ text: "from-stt" });
    expect(await composite.transcribe(makeReq())).toEqual({ text: "from-llm" });
    expect(routed).toEqual([
      "stt:custom/stt-v1",
      "llm:google/gemini-3.1-flash-lite",
    ]);

    expect(isLikelySttModelId("openai/gpt-4o-mini-transcribe")).toBe(true);
    expect(isLikelySttModelId("openai/whisper-large-v3")).toBe(true);
    expect(isLikelySttModelId("google/gemini-3.1-flash-lite")).toBe(false);
  });
});

describe("VoiceTranscriptLruCache", () => {
  test("invalidates automatically on epoch bump, expires after TTL, and evicts LRU entries", () => {
    let now = 1_000;
    const cache = new VoiceTranscriptLruCache({
      maxEntries: 2,
      ttlMs: 5_000,
      nowMs: () => now,
    });

    cache.set("-1001", 1, "uv1", "hello");
    expect(cache.get("-1001", 1, "uv1")).toBe("hello");
    expect(cache.get("-1001", 2, "uv1")).toBeUndefined();

    cache.set("-1001", 1, "uv2", "world");
    expect(cache.get("-1001", 1, "uv1")).toBe("hello");
    cache.set("-1001", 1, "uv3", "third");
    expect(cache.get("-1001", 1, "uv2")).toBeUndefined();
    expect(cache.get("-1001", 1, "uv1")).toBe("hello");
    expect(cache.get("-1001", 1, "uv3")).toBe("third");

    now += 6_000;
    expect(cache.get("-1001", 1, "uv1")).toBeUndefined();
  });
});

const noop = () => {};

function createRecordingLogger(): {
  logger: Logger;
  warns: Array<{ msg: string; fields?: LogFields | undefined }>;
} {
  const warns: Array<{ msg: string; fields?: LogFields | undefined }> = [];
  return {
    warns,
    logger: {
      debug: noop,
      info: noop,
      warn: (msg, fields) => {
        warns.push({ msg, fields });
      },
      error: noop,
    },
  };
}

describe("createSidecarAudioTranscriber", () => {
  test("POSTs multipart FormData file to /transcribe (stripping trailing slashes) and trims text", async () => {
    let captured:
      | {
          url: string;
          method: string;
          fileName: string;
          fileType: string;
          bytes: Uint8Array;
        }
      | undefined;

    const sidecar = createSidecarAudioTranscriber({
      baseUrl: "http://voice-asr:8790///",
      fetchFn: async (input, init) => {
        const form = init?.body as FormData;
        const file = form.get("file") as File;
        captured = {
          url: String(input),
          method: init?.method ?? "",
          fileName: file.name,
          fileType: file.type,
          bytes: new Uint8Array(await file.arrayBuffer()),
        };
        return new Response(
          JSON.stringify({ text: "  Local transcript  ", language: "en" }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    });

    const result = await sidecar.transcribe(makeReq());
    expect(result.text).toBe("Local transcript");
    expect(captured).toEqual({
      url: "http://voice-asr:8790/transcribe",
      method: "POST",
      fileName: "voice.ogg",
      fileType: "audio/ogg",
      bytes: SAMPLE_OGG,
    });
  });

  test("handles empty transcript text cleanly", async () => {
    const sidecar = createSidecarAudioTranscriber({
      baseUrl: "http://voice-asr:8790",
      fetchFn: async () =>
        new Response(JSON.stringify({ text: "   ", language: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    expect(await sidecar.transcribe(makeReq())).toEqual({ text: "" });
  });

  test("classifies HTTP 400/404/413/415/422 as permanent errors with statusCode", async () => {
    for (const statusCode of [400, 404, 413, 415, 422]) {
      const sidecar = createSidecarAudioTranscriber({
        baseUrl: "http://voice-asr:8790",
        fetchFn: async () =>
          new Response(`rejected ${statusCode}`, { status: statusCode }),
      });

      const err = await catchTranscriptionError(() =>
        sidecar.transcribe(makeReq()),
      );
      expect(err.kind).toBe("permanent");
      expect(err.statusCode).toBe(statusCode);
      expect(err.message).toContain(`HTTP ${statusCode}`);
    }
  });

  test("classifies 5xx (including 503), network errors, invalid JSON, and bad payload as transient", async () => {
    const err503 = await catchTranscriptionError(() =>
      createSidecarAudioTranscriber({
        baseUrl: "http://voice-asr:8790",
        fetchFn: async () => new Response("model loading", { status: 503 }),
      }).transcribe(makeReq()),
    );
    expect(err503.kind).toBe("transient");
    expect(err503.statusCode).toBe(503);

    const errNet = await catchTranscriptionError(() =>
      createSidecarAudioTranscriber({
        baseUrl: "http://voice-asr:8790",
        fetchFn: async () => {
          throw new TypeError("connection refused");
        },
      }).transcribe(makeReq()),
    );
    expect(errNet.kind).toBe("transient");
    expect(errNet.statusCode).toBeUndefined();
    expect(errNet.message).toContain("connection refused");

    const errJson = await catchTranscriptionError(() =>
      createSidecarAudioTranscriber({
        baseUrl: "http://voice-asr:8790",
        fetchFn: async () => new Response("not-json", { status: 200 }),
      }).transcribe(makeReq()),
    );
    expect(errJson.kind).toBe("transient");
    expect(errJson.message).toContain("Invalid JSON");

    const errPayload = await catchTranscriptionError(() =>
      createSidecarAudioTranscriber({
        baseUrl: "http://voice-asr:8790",
        fetchFn: async () =>
          new Response(JSON.stringify({ transcript: "wrong key" }), {
            status: 200,
          }),
      }).transcribe(makeReq()),
    );
    expect(errPayload.kind).toBe("transient");
    expect(errPayload.message).toContain("Unexpected ASR sidecar payload");
  });

  test("turns timeout into transient AudioTranscriptionError", async () => {
    const sidecar = createSidecarAudioTranscriber({
      baseUrl: "http://voice-asr:8790",
      timeoutMs: 25,
      fetchFn: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
    });

    const err = await catchTranscriptionError(() =>
      sidecar.transcribe(makeReq()),
    );
    expect(err.kind).toBe("transient");
    expect(err.message).toContain("timed out after 25ms");
  });

  test("propagates caller abort without treating it as a timeout", async () => {
    const controller = new AbortController();
    const sidecar = createSidecarAudioTranscriber({
      baseUrl: "http://voice-asr:8790",
      timeoutMs: 5_000,
      fetchFn: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("caller aborted"));
          });
          controller.abort(new Error("cancelled by caller"));
        }),
    });

    const err = await catchTranscriptionError(() =>
      sidecar.transcribe(makeReq({ signal: controller.signal })),
    );
    expect(err.message).not.toContain("timed out");
    expect(controller.signal.aborted).toBe(true);
  });
});

describe("createFallbackAudioTranscriber", () => {
  test("returns primary result without calling fallback when primary succeeds", async () => {
    const { logger, warns } = createRecordingLogger();
    let fallbackCalled = false;

    const transcriber = createFallbackAudioTranscriber({
      primary: { transcribe: async () => ({ text: "from-local" }) },
      fallback: {
        transcribe: async () => {
          fallbackCalled = true;
          return { text: "from-remote" };
        },
      },
      logger,
    });

    expect(await transcriber.transcribe(makeReq())).toEqual({
      text: "from-local",
    });
    expect(fallbackCalled).toBe(false);
    expect(warns).toEqual([]);
  });

  test("falls back and logs asr_sidecar_fallback on transient error, 503, and timeout", async () => {
    const { logger, warns } = createRecordingLogger();

    const fallback503 = createFallbackAudioTranscriber({
      primary: {
        transcribe: async () => {
          throw new AudioTranscriptionError(
            "ASR sidecar HTTP 503: loading",
            "transient",
            { statusCode: 503 },
          );
        },
      },
      fallback: { transcribe: async () => ({ text: "remote-after-503" }) },
      logger,
    });
    expect(await fallback503.transcribe(makeReq())).toEqual({
      text: "remote-after-503",
    });

    const fallbackTimeout = createFallbackAudioTranscriber({
      primary: {
        transcribe: async () => {
          throw new AudioTranscriptionError(
            "ASR sidecar transcription timed out after 100ms",
            "transient",
          );
        },
      },
      fallback: { transcribe: async () => ({ text: "remote-after-timeout" }) },
      logger,
    });
    expect(await fallbackTimeout.transcribe(makeReq())).toEqual({
      text: "remote-after-timeout",
    });

    expect(warns).toEqual([
      {
        msg: "asr_sidecar_fallback",
        fields: { reason: "ASR sidecar HTTP 503: loading", statusCode: 503 },
      },
      {
        msg: "asr_sidecar_fallback",
        fields: { reason: "ASR sidecar transcription timed out after 100ms" },
      },
    ]);
  });

  test("does not fall back on permanent error", async () => {
    const { logger, warns } = createRecordingLogger();
    let fallbackCalled = false;

    const transcriber = createFallbackAudioTranscriber({
      primary: {
        transcribe: async () => {
          throw new AudioTranscriptionError(
            "ASR sidecar HTTP 413: file too large",
            "permanent",
            { statusCode: 413 },
          );
        },
      },
      fallback: {
        transcribe: async () => {
          fallbackCalled = true;
          return { text: "should-not-run" };
        },
      },
      logger,
    });

    const err = await catchTranscriptionError(() =>
      transcriber.transcribe(makeReq()),
    );
    expect(err.kind).toBe("permanent");
    expect(err.statusCode).toBe(413);
    expect(fallbackCalled).toBe(false);
    expect(warns).toEqual([]);
  });

  test("does not fall back when caller signal is aborted", async () => {
    const { logger, warns } = createRecordingLogger();
    const controller = new AbortController();
    let fallbackCalled = false;

    const transcriber = createFallbackAudioTranscriber({
      primary: {
        transcribe: async () => {
          controller.abort(new Error("user cancelled"));
          throw new AudioTranscriptionError("aborted", "transient");
        },
      },
      fallback: {
        transcribe: async () => {
          fallbackCalled = true;
          return { text: "should-not-run" };
        },
      },
      logger,
    });

    await catchTranscriptionError(() =>
      transcriber.transcribe(makeReq({ signal: controller.signal })),
    );
    expect(fallbackCalled).toBe(false);
    expect(warns).toEqual([]);
  });
});
