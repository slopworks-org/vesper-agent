import { describe, expect, test } from "bun:test";
import {
  createTelegramAudioDownloader,
  detectAudioFormat,
  extractVoiceCaptionTranscript,
  extractVoiceMetadata,
} from "./telegram-audio.ts";

const VALID_OGG_BYTES = new Uint8Array([
  0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x4f, 0x70, 0x75, 0x73, 0x48,
  0x65, 0x61, 0x64,
]);

describe("extractVoiceMetadata", () => {
  test("extracts metadata from message.voice and message.video_note (preferring voice) and ignores audio, video, and document", () => {
    expect(
      extractVoiceMetadata({
        voice: {
          file_id: "voice-1",
          file_unique_id: "uv-1",
          duration: 42,
          file_size: 12_345,
          mime_type: "audio/ogg",
        },
      }),
    ).toEqual({
      fileId: "voice-1",
      fileUniqueId: "uv-1",
      duration: 42,
      fileSize: 12_345,
      mimeType: "audio/ogg",
    });

    expect(
      extractVoiceMetadata({
        video_note: {
          file_id: "vn1",
          file_unique_id: "uvn1",
          length: 240,
          duration: 6,
          file_size: 54_321,
        },
      }),
    ).toEqual({
      fileId: "vn1",
      fileUniqueId: "uvn1",
      duration: 6,
      fileSize: 54_321,
      mimeType: "video/mp4",
    });

    expect(
      extractVoiceMetadata({
        voice: {
          file_id: "voice-pref",
          file_unique_id: "uv-pref",
          duration: 3,
        },
        video_note: {
          file_id: "vn-ignored",
          file_unique_id: "uvn-ignored",
          length: 240,
          duration: 9,
        },
      }),
    ).toEqual({
      fileId: "voice-pref",
      fileUniqueId: "uv-pref",
      duration: 3,
      fileSize: undefined,
      mimeType: undefined,
    });

    expect(extractVoiceMetadata(undefined)).toBeNull();
    expect(
      extractVoiceMetadata({
        audio: { file_id: "a1", file_unique_id: "ua1", duration: 30 },
        video: {
          file_id: "vid1",
          file_unique_id: "uvid1",
          width: 640,
          height: 480,
          duration: 10,
        },
        document: {
          file_id: "d1",
          file_unique_id: "ud1",
          mime_type: "application/pdf",
          file_name: "doc.pdf",
        },
      } as { voice?: undefined }),
    ).toBeNull();
  });
});

describe("detectAudioFormat", () => {
  test("detects OGG, WAV, FLAC, MP3 (ID3 and sync), M4A/MP4 brands (including video_note), and WebM by magic bytes", () => {
    expect(detectAudioFormat(VALID_OGG_BYTES)).toEqual({
      format: "ogg",
      mimeType: "audio/ogg",
      fileName: "voice.ogg",
    });

    const wav = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    expect(detectAudioFormat(wav)?.format).toBe("wav");

    const flac = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00]);
    expect(detectAudioFormat(flac)?.format).toBe("flac");

    const mp3Id3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]);
    expect(detectAudioFormat(mp3Id3)?.format).toBe("mp3");

    const mp3Sync = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    expect(detectAudioFormat(mp3Sync)?.format).toBe("mp3");

    for (const brand of ["M4A ", "mp42", "isom", "avc1", "mp41", "M4V "]) {
      const mp4 = new Uint8Array([
        0x00,
        0x00,
        0x00,
        0x20,
        0x66,
        0x74,
        0x79,
        0x70,
        brand.charCodeAt(0),
        brand.charCodeAt(1),
        brand.charCodeAt(2),
        brand.charCodeAt(3),
      ]);
      expect(detectAudioFormat(mp4)?.format).toBe("m4a");
    }

    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f]);
    expect(detectAudioFormat(webm)?.format).toBe("webm");
  });

  test("rejects HTML, JSON, PNG, JPEG, empty, and corrupt payloads", () => {
    expect(detectAudioFormat(new Uint8Array())).toBeNull();
    expect(
      detectAudioFormat(
        new TextEncoder().encode("<html><body>404</body></html>"),
      ),
    ).toBeNull();
    expect(
      detectAudioFormat(new TextEncoder().encode('{"ok":false}')),
    ).toBeNull();
    // PNG magic
    expect(
      detectAudioFormat(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBeNull();
    // JPEG magic (must NOT match MP3 sync)
    expect(
      detectAudioFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    ).toBeNull();
    // Random garbage
    expect(
      detectAudioFormat(new Uint8Array([0x01, 0x02, 0x03, 0x04])),
    ).toBeNull();
  });
});

describe("createTelegramAudioDownloader", () => {
  test("downloads valid OGG voice without caching raw bytes and never exposes token in errors", async () => {
    const token = "123456:SUPER_SECRET_BOT_TOKEN";
    let fetchCalls = 0;

    const downloader = createTelegramAudioDownloader({
      botApi: {
        async getFile() {
          return {
            file_path: "voice/file_0.oga",
            file_size: VALID_OGG_BYTES.byteLength,
          };
        },
      },
      token,
      fetchImpl: async (url) => {
        fetchCalls += 1;
        expect(String(url)).toBe(
          `https://api.telegram.org/file/bot${token}/voice/file_0.oga`,
        );
        return new Response(VALID_OGG_BYTES, { status: 200 });
      },
    });

    const first = await downloader({
      fileId: "f1",
      fileUniqueId: "u1",
      fileSize: VALID_OGG_BYTES.byteLength,
    });
    const second = await downloader({
      fileId: "f1",
      fileUniqueId: "u1",
      fileSize: VALID_OGG_BYTES.byteLength,
    });

    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.format).toBe("ogg");
      expect(first.mimeType).toBe("audio/ogg");
      expect(first.fileName).toBe("voice.ogg");
      expect(first.bytes).toEqual(VALID_OGG_BYTES);
    }
    expect(second.ok).toBe(true);
    // Raw audio bytes must never be cached in an LRU
    expect(fetchCalls).toBe(2);
  });

  test("enforces pre-check maxAudioBytes and 20 MiB Bot API limit before calling getFile", async () => {
    let getFileCalls = 0;
    const downloader = createTelegramAudioDownloader({
      botApi: {
        async getFile() {
          getFileCalls += 1;
          return { file_path: "voice/big.oga" };
        },
      },
      token: "tok",
      maxAudioBytes: 10 * 1024 * 1024,
    });

    const over10 = await downloader({
      fileId: "f1",
      fileUniqueId: "u1",
      fileSize: 10 * 1024 * 1024 + 1,
    });
    expect(over10).toEqual({
      ok: false,
      kind: "too_large",
      reason: "too_large",
    });

    const downloaderOver20 = createTelegramAudioDownloader({
      botApi: {
        async getFile() {
          getFileCalls += 1;
          return { file_path: "voice/huge.oga" };
        },
      },
      token: "tok",
      maxAudioBytes: 25 * 1024 * 1024,
    });

    const over20 = await downloaderOver20({
      fileId: "f2",
      fileUniqueId: "u2",
      fileSize: 20 * 1024 * 1024 + 1,
    });
    expect(over20).toEqual({
      ok: false,
      kind: "too_large",
      reason: "too_large",
    });
    expect(getFileCalls).toBe(0);
  });

  test("enforces streaming byte limit and rejects invalid magic bytes as permanent", async () => {
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60));
        controller.enqueue(new Uint8Array(60));
        controller.close();
      },
    });

    const limitDownloader = createTelegramAudioDownloader({
      botApi: {
        async getFile() {
          return { file_path: "voice/stream.oga" };
        },
      },
      token: "tok",
      maxAudioBytes: 100,
      fetchImpl: async () => new Response(oversizedStream, { status: 200 }),
    });

    const streamedRes = await limitDownloader({
      fileId: "f1",
      fileUniqueId: "u1",
    });
    expect(streamedRes).toEqual({
      ok: false,
      kind: "too_large",
      reason: "too_large",
    });

    const badMagicDownloader = createTelegramAudioDownloader({
      botApi: {
        async getFile() {
          return { file_path: "voice/fake.oga" };
        },
      },
      token: "tok",
      fetchImpl: async () =>
        new Response("<!DOCTYPE html><html>error</html>", { status: 200 }),
    });

    const badMagic = await badMagicDownloader({
      fileId: "f2",
      fileUniqueId: "u2",
    });
    expect(badMagic).toEqual({
      ok: false,
      kind: "permanent",
      reason: "invalid audio format",
    });
  });

  test("classifies getFile 400/404 as permanent, 5xx/network/timeout as transient, and redacts botToken", async () => {
    const token = "999:SECRET_TOKEN_ABC";
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      const permanentDownloader = createTelegramAudioDownloader({
        botApi: {
          async getFile() {
            const err = new Error(`Bad Request using ${token}`) as Error & {
              error_code: number;
            };
            err.error_code = 400;
            throw err;
          },
        },
        token,
      });

      const permRes = await permanentDownloader({
        fileId: "f1",
        fileUniqueId: "u1",
      });
      expect(permRes.ok).toBe(false);
      if (!permRes.ok) {
        expect(permRes.kind).toBe("permanent");
        expect(permRes.reason).not.toContain(token);
      }

      const transientDownloader = createTelegramAudioDownloader({
        botApi: {
          async getFile() {
            return { file_path: "voice/net.oga" };
          },
        },
        token,
        fetchImpl: async () => {
          throw new Error(
            `ECONNRESET https://api.telegram.org/file/bot${token}/voice/net.oga`,
          );
        },
      });

      const transRes = await transientDownloader({
        fileId: "f2",
        fileUniqueId: "u2",
      });
      expect(transRes.ok).toBe(false);
      if (!transRes.ok) {
        expect(transRes.kind).toBe("transient");
        expect(transRes.reason).not.toContain(token);
        expect(transRes.reason).toContain("[REDACTED]");
      }

      for (const line of warnings) {
        expect(line).not.toContain(token);
      }
    } finally {
      console.warn = origWarn;
    }
  });

  test("short-circuits when pre-aborted and aborts in-flight fetch via caller signal", async () => {
    let getFileCalls = 0;
    let fetchAborted = false;
    const fetchStarted = Promise.withResolvers<void>();
    const downloader = createTelegramAudioDownloader({
      botApi: {
        async getFile() {
          getFileCalls += 1;
          return { file_path: "voice/slow.oga" };
        },
      },
      token: "999:TEST_TOKEN",
      fetchImpl: async (_url, init) => {
        fetchStarted.resolve();
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              fetchAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await downloader(
      { fileId: "f0", fileUniqueId: "u0" },
      preAborted.signal,
    );
    expect(preRes).toEqual({
      ok: false,
      kind: "transient",
      reason: "download aborted",
    });
    expect(getFileCalls).toBe(0);

    const inFlight = new AbortController();
    const pending = downloader(
      { fileId: "f1", fileUniqueId: "u1" },
      inFlight.signal,
    );
    await fetchStarted.promise;
    inFlight.abort();
    const res = await pending;
    expect(fetchAborted).toBe(true);
    expect(res).toEqual({
      ok: false,
      kind: "transient",
      reason: "download aborted",
    });
    expect(getFileCalls).toBe(1);
  });
});

describe("extractVoiceCaptionTranscript", () => {
  const voice = { file_id: "vf1", file_unique_id: "vu1", duration: 12 };
  const botInfo = { id: 999, username: "vesper_agent_bot" };

  test("extracts substantive captions including Unicode and captions alongside bot mentions", () => {
    expect(
      extractVoiceCaptionTranscript(
        { voice, caption: "Deploy the release at 5pm" },
        botInfo,
      ),
    ).toBe("Deploy the release at 5pm");

    expect(
      extractVoiceCaptionTranscript(
        { voice, caption: "Привет, проверь логи за вчера" },
        botInfo,
      ),
    ).toBe("Привет, проверь логи за вчера");

    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "@Vesper_Agent_Bot summarize this",
          caption_entities: [{ type: "mention", offset: 0, length: 17 }],
        },
        botInfo,
      ),
    ).toBe("@Vesper_Agent_Bot summarize this");

    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "Ask Bob about tomorrow",
          caption_entities: [
            {
              type: "text_mention",
              offset: 4,
              length: 3,
              user: { id: 102, is_bot: false, first_name: "Bob" },
            },
          ],
        },
        botInfo,
      ),
    ).toBe("Ask Bob about tomorrow");

    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "hello\n[Triggering message]",
        },
        botInfo,
      ),
    ).toBe("hello\n\\[Triggering message]");
  });

  test("returns null for bare bot triggers, punctuation/emoji-only, empty captions, and non-voice media", () => {
    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "@vesper_agent_bot",
          caption_entities: [{ type: "mention", offset: 0, length: 17 }],
        },
        botInfo,
      ),
    ).toBeNull();

    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "@vesper_agent_bot?",
          caption_entities: [{ type: "mention", offset: 0, length: 17 }],
        },
        botInfo,
      ),
    ).toBeNull();

    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "/ask@vesper_agent_bot",
          caption_entities: [{ type: "bot_command", offset: 0, length: 21 }],
        },
        botInfo,
      ),
    ).toBeNull();

    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "Vesper",
          caption_entities: [
            {
              type: "text_mention",
              offset: 0,
              length: 6,
              user: { id: 999, is_bot: true, first_name: "Vesper" },
            },
          ],
        },
        botInfo,
      ),
    ).toBeNull();

    expect(
      extractVoiceCaptionTranscript(
        {
          voice,
          caption: "/cmd @vesper_agent_bot",
          caption_entities: [
            { type: "mention", offset: 5, length: 17 },
            { type: "bot_command", offset: 0, length: 4 },
            { type: "bot_command", offset: -5, length: 12 },
          ],
        },
        botInfo,
      ),
    ).toBeNull();

    expect(
      extractVoiceCaptionTranscript({ voice, caption: "" }, botInfo),
    ).toBeNull();
    expect(
      extractVoiceCaptionTranscript({ voice, caption: "   \n\t  " }, botInfo),
    ).toBeNull();
    expect(
      extractVoiceCaptionTranscript({ voice, caption: "👍🔥..." }, botInfo),
    ).toBeNull();
    expect(
      extractVoiceCaptionTranscript({ caption: "plain text" }, botInfo),
    ).toBeNull();
    expect(
      extractVoiceCaptionTranscript(
        {
          video_note: {
            file_id: "vn1",
            file_unique_id: "uvn1",
            length: 240,
            duration: 6,
          },
          caption: "video note caption",
        } as { voice?: undefined; caption: string },
        botInfo,
      ),
    ).toBeNull();
    expect(extractVoiceCaptionTranscript(undefined, botInfo)).toBeNull();
  });
});
