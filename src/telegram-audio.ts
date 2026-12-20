import type { Voice } from "grammy/types";
import {
  cancelResponseBodySafely,
  createSemaphore,
  DEFAULT_TELEGRAM_API_ROOT,
  type FetchLike,
  getErrorDetails,
  isStandardTelegramApiRoot,
  readStreamWithLimit,
  sanitizeSecret,
  TELEGRAM_STANDARD_API_MAX_FILE_BYTES,
  type TelegramFileApi,
} from "./telegram-media.ts";
import type { StoredVoice } from "./thread-store.ts";

export const DEFAULT_MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_AUDIO_DURATION_SEC = 300;
export const DEFAULT_MAX_AUDIO_PER_TRIGGER = 3;
export const DEFAULT_MAX_TOTAL_AUDIO_DURATION_PER_TRIGGER_SEC = 480;
export const DEFAULT_MAX_TRANSCRIPT_CHARS = 8_000;
export const DEFAULT_AUDIO_DOWNLOAD_CONCURRENCY = 2;
const DEFAULT_AUDIO_DOWNLOAD_TIMEOUT_MS = 15_000;
export const DEFAULT_AUDIO_TRANSCRIPTION_TIMEOUT_MS = 30_000;
export const DEFAULT_PASSIVE_AUDIO_LOOKBACK_WINDOW_MS = 10 * 60 * 1000;
export const MAX_VOICE_TRANSIENT_ATTEMPTS = 2;

export type SupportedAudioFormat =
  "ogg" | "mp3" | "wav" | "flac" | "m4a" | "webm";

export interface DetectedAudioFormat {
  format: SupportedAudioFormat;
  mimeType: string;
  fileName: string;
}

export interface ExtractedVoiceMetadata {
  fileId: string;
  fileUniqueId: string;
  duration: number;
  fileSize?: number | undefined;
  mimeType?: string | undefined;
}

export interface TelegramAudioDownloaderOptions {
  botApi: TelegramFileApi;
  token: string;
  apiRoot?: string | undefined;
  fetchImpl?: FetchLike | undefined;
  maxAudioBytes?: number | (() => number) | undefined;
  timeoutMs?: number | undefined;
  maxConcurrentDownloads?: number | undefined;
}

type AudioDownloadResult =
  | {
      ok: true;
      bytes: Uint8Array;
      format: SupportedAudioFormat;
      mimeType: string;
      fileName: string;
      byteLength: number;
    }
  | {
      ok: false;
      kind: "too_large" | "permanent" | "transient";
      reason: string;
    };

export type AudioDownloader = (
  voice: Pick<StoredVoice, "fileId" | "fileUniqueId" | "fileSize">,
) => Promise<AudioDownloadResult>;

const MP4_AUDIO_BRANDS = new Set([
  "M4A ",
  "M4B ",
  "M4P ",
  "mp42",
  "isom",
  "iso2",
  "MP4A",
]);

/**
 * Extracts voice note metadata from a Telegram message (`message.voice` only).
 * Never matches `audio`, `video`, `video_note`, or `document`.
 */
export function extractVoiceMetadata(
  source: { voice?: Voice | undefined } | undefined,
): ExtractedVoiceMetadata | null {
  const voice = source?.voice;
  if (!voice) {
    return null;
  }
  if (
    typeof voice.file_id !== "string" ||
    voice.file_id.length === 0 ||
    typeof voice.file_unique_id !== "string" ||
    voice.file_unique_id.length === 0
  ) {
    return null;
  }

  const duration =
    typeof voice.duration === "number" &&
    Number.isFinite(voice.duration) &&
    voice.duration >= 0
      ? Math.floor(voice.duration)
      : 0;

  return {
    fileId: voice.file_id,
    fileUniqueId: voice.file_unique_id,
    duration,
    fileSize:
      typeof voice.file_size === "number" &&
      Number.isFinite(voice.file_size) &&
      voice.file_size >= 0
        ? Math.floor(voice.file_size)
        : undefined,
    mimeType:
      typeof voice.mime_type === "string" && voice.mime_type.trim().length > 0
        ? voice.mime_type.trim()
        : undefined,
  };
}

/**
 * Detects supported audio formats strictly by container magic bytes.
 * Returns null for non-audio payloads (HTML, JSON, images, corrupt data).
 */
export function detectAudioFormat(
  bytes: Uint8Array,
): DetectedAudioFormat | null {
  // OGG ("OggS")
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53
  ) {
    return {
      format: "ogg",
      mimeType: "audio/ogg",
      fileName: "voice.ogg",
    };
  }

  // WAV ("RIFF....WAVE")
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return {
      format: "wav",
      mimeType: "audio/wav",
      fileName: "voice.wav",
    };
  }

  // FLAC ("fLaC")
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x66 &&
    bytes[1] === 0x4c &&
    bytes[2] === 0x61 &&
    bytes[3] === 0x43
  ) {
    return {
      format: "flac",
      mimeType: "audio/flac",
      fileName: "voice.flac",
    };
  }

  // MP3 (ID3v2 tag or MPEG audio frame sync header)
  if (
    bytes.length >= 3 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33
  ) {
    return {
      format: "mp3",
      mimeType: "audio/mpeg",
      fileName: "voice.mp3",
    };
  }
  if (
    bytes.length >= 2 &&
    bytes[0] === 0xff &&
    (bytes[1]! & 0xe0) === 0xe0 &&
    (bytes[1]! & 0x18) !== 0x08 &&
    (bytes[1]! & 0x06) !== 0x00
  ) {
    return {
      format: "mp3",
      mimeType: "audio/mpeg",
      fileName: "voice.mp3",
    };
  }

  // M4A / MP4 ISO Base Media ("....ftyp<brand>")
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(
      bytes[8]!,
      bytes[9]!,
      bytes[10]!,
      bytes[11]!,
    );
    if (MP4_AUDIO_BRANDS.has(brand)) {
      return {
        format: "m4a",
        mimeType: "audio/mp4",
        fileName: "voice.m4a",
      };
    }
  }

  // WebM / Matroska EBML header
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return {
      format: "webm",
      mimeType: "audio/webm",
      fileName: "voice.webm",
    };
  }

  return null;
}

function getTelegramErrorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  if (typeof record.error_code === "number") {
    return record.error_code;
  }
  if (typeof record.status === "number") {
    return record.status;
  }
  if (typeof record.statusCode === "number") {
    return record.statusCode;
  }
  return undefined;
}

/**
 * Creates a lazy Telegram voice downloader with size/timeout guardrails,
 * magic-byte validation, secret redaction, and zero raw-audio caching.
 */
export function createTelegramAudioDownloader(
  options: TelegramAudioDownloaderOptions,
): AudioDownloader {
  const baseApiRoot = (options.apiRoot ?? DEFAULT_TELEGRAM_API_ROOT).replace(
    /\/+$/,
    "",
  );
  const isStandardTelegramApi = isStandardTelegramApiRoot(options.apiRoot);
  const fetchImpl = options.fetchImpl ?? fetch;
  const getMaxAudioBytes = (): number =>
    typeof options.maxAudioBytes === "function"
      ? options.maxAudioBytes()
      : (options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES);
  const getEffectiveMaxAudioBytes = (): number => {
    const configured = getMaxAudioBytes();
    return isStandardTelegramApi
      ? Math.min(configured, TELEGRAM_STANDARD_API_MAX_FILE_BYTES)
      : configured;
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUDIO_DOWNLOAD_TIMEOUT_MS;
  const semaphore = createSemaphore(
    options.maxConcurrentDownloads ?? DEFAULT_AUDIO_DOWNLOAD_CONCURRENCY,
  );

  const downloadVoice = async (
    voice: Pick<StoredVoice, "fileId" | "fileUniqueId" | "fileSize">,
  ): Promise<AudioDownloadResult> => {
    const maxAudioBytes = getEffectiveMaxAudioBytes();
    if (
      voice.fileSize !== undefined &&
      (voice.fileSize > maxAudioBytes ||
        (isStandardTelegramApi &&
          voice.fileSize > TELEGRAM_STANDARD_API_MAX_FILE_BYTES))
    ) {
      return { ok: false, kind: "too_large", reason: "too_large" };
    }

    let filePath: string | undefined;
    let fileSize: number | undefined;
    try {
      const file = await options.botApi.getFile(voice.fileId);
      filePath = file.file_path;
      fileSize = file.file_size;
    } catch (error) {
      const { message } = getErrorDetails(error);
      const sanitized = sanitizeSecret(message, options.token);
      const errorCode = getTelegramErrorCode(error);
      console.warn(
        `Failed to resolve Telegram voice metadata (${voice.fileUniqueId}): ${sanitized}`,
      );
      if (errorCode === 400 && /file is too big/i.test(sanitized)) {
        return { ok: false, kind: "too_large", reason: "too_large" };
      }
      if (errorCode === 400 || errorCode === 404) {
        return {
          ok: false,
          kind: "permanent",
          reason: `Telegram getFile rejected (${errorCode})`,
        };
      }
      return {
        ok: false,
        kind: "transient",
        reason: sanitized || "download failed",
      };
    }

    if (!filePath) {
      return { ok: false, kind: "permanent", reason: "missing file path" };
    }

    if (
      fileSize !== undefined &&
      (fileSize > maxAudioBytes ||
        (isStandardTelegramApi &&
          fileSize > TELEGRAM_STANDARD_API_MAX_FILE_BYTES))
    ) {
      return { ok: false, kind: "too_large", reason: "too_large" };
    }

    const normalizedPath = filePath.replace(/^\/+/, "");
    const downloadUrl = `${baseApiRoot}/file/bot${options.token}/${normalizedPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException("Download timed out", "TimeoutError"));
    }, timeoutMs);

    try {
      let response: Response;
      try {
        response = await fetchImpl(downloadUrl, {
          signal: controller.signal,
        });
      } catch (error) {
        const { isTimeout, message } = getErrorDetails(error);
        const sanitized = sanitizeSecret(message, options.token);
        console.warn(
          `Failed to fetch Telegram voice (${voice.fileUniqueId}): ${sanitized}`,
        );
        return {
          ok: false,
          kind: "transient",
          reason: isTimeout
            ? "download timeout"
            : sanitized || "download failed",
        };
      }

      if (!response.ok) {
        await cancelResponseBodySafely(
          response,
          "Telegram voice error response",
          voice.fileUniqueId,
          options.token,
        );
        const permanentStatus =
          response.status === 400 ||
          response.status === 404 ||
          response.status === 410;
        return {
          ok: false,
          kind: permanentStatus ? "permanent" : "transient",
          reason: `HTTP ${response.status}`,
        };
      }

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > maxAudioBytes) {
          await cancelResponseBodySafely(
            response,
            "oversized Telegram voice response",
            voice.fileUniqueId,
            options.token,
          );
          return { ok: false, kind: "too_large", reason: "too_large" };
        }
      }

      let bytes: Uint8Array;
      try {
        if (response.body) {
          const streamed = await readStreamWithLimit(
            response.body,
            maxAudioBytes,
          );
          if (!streamed.ok) {
            return { ok: false, kind: "too_large", reason: "too_large" };
          }
          bytes = streamed.bytes;
        } else {
          const raw = new Uint8Array(await response.arrayBuffer());
          if (raw.byteLength > maxAudioBytes) {
            return { ok: false, kind: "too_large", reason: "too_large" };
          }
          bytes = raw;
        }
      } catch (error) {
        const { isTimeout, message } = getErrorDetails(error);
        const sanitized = sanitizeSecret(message, options.token);
        console.warn(
          `Failed to read Telegram voice (${voice.fileUniqueId}): ${sanitized}`,
        );
        return {
          ok: false,
          kind: "transient",
          reason: isTimeout
            ? "download timeout"
            : sanitized || "download failed",
        };
      }

      const detected = detectAudioFormat(bytes);
      if (!detected) {
        return {
          ok: false,
          kind: "permanent",
          reason: "invalid audio format",
        };
      }

      return {
        ok: true,
        bytes,
        format: detected.format,
        mimeType: detected.mimeType,
        fileName: detected.fileName,
        byteLength: bytes.byteLength,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  return (voice) => semaphore.run(() => downloadVoice(voice));
}
