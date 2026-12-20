import { describe, expect, test } from "bun:test";
import {
  AudioTranscriptionError,
  computeMaxTranscriptionOutputTokens,
  createOpenRouterAudioTranscriber,
  createOpenRouterLlmAudioTranscriber,
  createOpenRouterSttAudioTranscriber,
  isLikelySttModelId,
  type LlmTranscriptionCallRequest,
  OPENROUTER_AUDIO_TRANSCRIPTIONS_URL,
  VoiceTranscriptLruCache,
} from "./audio-transcriber.ts";

const SAMPLE_OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);

describe("createOpenRouterLlmAudioTranscriber", () => {
  test("sends input_audio with raw base64, format ogg, zero tools, reasoning disabled, and duration-proportional maxOutputTokens", async () => {
    const calls: LlmTranscriptionCallRequest[] = [];
    const transcriber = createOpenRouterLlmAudioTranscriber({
      apiKey: "sk-or-secret-llm-key",
      client: {
        callModel(request) {
          calls.push(request);
          return {
            async getText() {
              return "  Hello from Telegram voice note!  ";
            },
          };
        },
      },
    });

    const result = await transcriber.transcribe({
      bytes: SAMPLE_OGG,
      format: "ogg",
      mimeType: "audio/ogg",
      fileName: "voice.ogg",
      durationSec: 45,
      model: "google/gemini-3.1-flash-lite",
    });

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
          if (request.reasoning !== undefined) {
            return {
              async getText() {
                const err = new Error(
                  "Reasoning is mandatory for this model",
                ) as Error & {
                  statusCode: number;
                };
                err.statusCode = 400;
                throw err;
              },
            };
          }
          return {
            async getText() {
              return "Transcribed with mandatory reasoning";
            },
          };
        },
      },
    });

    const result = await transcriber.transcribe({
      bytes: SAMPLE_OGG,
      format: "ogg",
      mimeType: "audio/ogg",
      fileName: "voice.ogg",
      durationSec: 12,
      model: "google/gemini-3.5-flash-lite",
    });

    expect(result.text).toBe("Transcribed with mandatory reasoning");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.reasoning).toEqual({ enabled: false });
    expect(calls[1]!.reasoning).toBeUndefined();
  });

  test("classifies 400/422 (after fallback) as permanent, 429/5xx as transient, and redacts apiKey", async () => {
    const apiKey = "sk-or-v1-TOPSECRET999";
    const permanentTranscriber = createOpenRouterLlmAudioTranscriber({
      apiKey,
      client: {
        callModel() {
          return {
            async getText() {
              const err = new Error(`Invalid input for ${apiKey}`) as Error & {
                statusCode: number;
              };
              err.statusCode = 422;
              throw err;
            },
          };
        },
      },
    });

    try {
      await permanentTranscriber.transcribe({
        bytes: SAMPLE_OGG,
        format: "ogg",
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        durationSec: 5,
        model: "google/gemini-3.1-flash-lite",
      });
      throw new Error("Expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AudioTranscriptionError);
      const err = error as AudioTranscriptionError;
      expect(err.kind).toBe("permanent");
      expect(err.message).not.toContain(apiKey);
      expect(err.message).toContain("[REDACTED]");
    }

    const transientTranscriber = createOpenRouterLlmAudioTranscriber({
      apiKey,
      client: {
        callModel() {
          return {
            async getText() {
              const err = new Error("Rate limit exceeded") as Error & {
                statusCode: number;
              };
              err.statusCode = 429;
              throw err;
            },
          };
        },
      },
    });

    try {
      await transientTranscriber.transcribe({
        bytes: SAMPLE_OGG,
        format: "ogg",
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        durationSec: 5,
        model: "google/gemini-3.1-flash-lite",
      });
      throw new Error("Expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AudioTranscriptionError);
      expect((error as AudioTranscriptionError).kind).toBe("transient");
    }
  });
});

describe("createOpenRouterSttAudioTranscriber", () => {
  test("POSTs multipart FormData with audio/ogg file and model and parses { text }", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedModel = "";
    let capturedFileName = "";
    let capturedFileType = "";
    let capturedBytes: Uint8Array | undefined;

    const stt = createOpenRouterSttAudioTranscriber({
      apiKey: "sk-or-stt-secret",
      fetchFn: async (input, init) => {
        capturedUrl = String(input);
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get("authorization") ?? "";
        const form = init?.body as FormData;
        capturedModel = String(form.get("model"));
        const file = form.get("file") as File;
        capturedFileName = file.name;
        capturedFileType = file.type;
        capturedBytes = new Uint8Array(await file.arrayBuffer());
        return new Response(JSON.stringify({ text: "  Spoken text here " }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const result = await stt.transcribe({
      bytes: SAMPLE_OGG,
      format: "ogg",
      mimeType: "audio/ogg",
      fileName: "voice.ogg",
      durationSec: 10,
      model: "openai/gpt-4o-mini-transcribe",
    });

    expect(result.text).toBe("Spoken text here");
    expect(capturedUrl).toBe(OPENROUTER_AUDIO_TRANSCRIPTIONS_URL);
    expect(capturedAuth).toBe("Bearer sk-or-stt-secret");
    expect(capturedModel).toBe("openai/gpt-4o-mini-transcribe");
    expect(capturedFileName).toBe("voice.ogg");
    expect(capturedFileType).toBe("audio/ogg");
    expect(capturedBytes).toEqual(SAMPLE_OGG);
  });

  test("redacts apiKey and classifies permanent vs transient STT HTTP errors", async () => {
    const apiKey = "sk-or-stt-SECRET-KEY";
    const stt404 = createOpenRouterSttAudioTranscriber({
      apiKey,
      fetchFn: async () =>
        new Response(`Model not found for ${apiKey}`, {
          status: 404,
        }),
    });

    try {
      await stt404.transcribe({
        bytes: SAMPLE_OGG,
        format: "ogg",
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        durationSec: 5,
        model: "openai/missing-transcribe",
      });
      throw new Error("Expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AudioTranscriptionError);
      const err = error as AudioTranscriptionError;
      expect(err.kind).toBe("permanent");
      expect(err.message).not.toContain(apiKey);
      expect(err.message).toContain("[REDACTED]");
    }

    const stt503 = createOpenRouterSttAudioTranscriber({
      apiKey,
      fetchFn: async () => new Response("Service unavailable", { status: 503 }),
    });

    try {
      await stt503.transcribe({
        bytes: SAMPLE_OGG,
        format: "ogg",
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        durationSec: 5,
        model: "openai/gpt-4o-mini-transcribe",
      });
      throw new Error("Expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AudioTranscriptionError);
      expect((error as AudioTranscriptionError).kind).toBe("transient");
    }
  });
});

describe("createOpenRouterAudioTranscriber composite routing", () => {
  test("routes STT models to STT backend and audio LLMs to LLM backend", async () => {
    const routed: string[] = [];
    const composite = createOpenRouterAudioTranscriber({
      apiKey: "sk-key",
      isSttModel: (modelId) => modelId === "custom/stt-v1",
      llmTranscriber: {
        async transcribe(req) {
          routed.push(`llm:${req.model}`);
          return { text: "from-llm" };
        },
      },
      sttTranscriber: {
        async transcribe(req) {
          routed.push(`stt:${req.model}`);
          return { text: "from-stt" };
        },
      },
    });

    expect(
      await composite.transcribe({
        bytes: SAMPLE_OGG,
        format: "ogg",
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        durationSec: 5,
        model: "custom/stt-v1",
      }),
    ).toEqual({ text: "from-stt" });

    expect(
      await composite.transcribe({
        bytes: SAMPLE_OGG,
        format: "ogg",
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        durationSec: 5,
        model: "google/gemini-3.1-flash-lite",
      }),
    ).toEqual({ text: "from-llm" });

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
    // Epoch bump invalidates immediately (e.g., clearThread)
    expect(cache.get("-1001", 2, "uv1")).toBeUndefined();

    cache.set("-1001", 1, "uv2", "world");
    // Touch uv1 so uv2 becomes LRU
    expect(cache.get("-1001", 1, "uv1")).toBe("hello");
    cache.set("-1001", 1, "uv3", "third");
    expect(cache.get("-1001", 1, "uv2")).toBeUndefined();
    expect(cache.get("-1001", 1, "uv1")).toBe("hello");
    expect(cache.get("-1001", 1, "uv3")).toBe("third");

    // Advance past TTL
    now += 6_000;
    expect(cache.get("-1001", 1, "uv1")).toBeUndefined();
  });
});
