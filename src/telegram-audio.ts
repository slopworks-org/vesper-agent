import type { MessageEntity, VideoNote, Voice } from "grammy/types";
import { sanitizeVoiceTranscript } from "./prompt-sanitize.ts";
import {
  cancelResponseBodySafely,
  createSemaphore,
  DEFAULT_TELEGRAM_API_ROOT,
  type FetchLike,
  getErrorDetails,
  getTelegramErrorCode,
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
  signal?: AbortSignal | undefined,
) => Promise<AudioDownloadResult>;

const MP4_AUDIO_BRANDS = new Set([
  "M4A ",
  "M4B ",
  "M4P ",
  "M4V ",
  "mp41",
  "mp42",
  "avc1",
  "isom",
  "iso2",
  "MP4A",
]);

function toNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/**
 * Extracts voice note or circle video note metadata from a Telegram message
 * (`message.voice` or `message.video_note`).
 * Never matches `audio`, `video`, or `document`.
 */
export function extractVoiceMetadata(
  source:
    | { voice?: Voice | undefined; video_note?: VideoNote | undefined }
    | undefined,
): ExtractedVoiceMetadata | null {
  const voice = source?.voice;
  if (
    voice &&
    typeof voice.file_id === "string" &&
    voice.file_id.length > 0 &&
    typeof voice.file_unique_id === "string" &&
    voice.file_unique_id.length > 0
  ) {
    return {
      fileId: voice.file_id,
      fileUniqueId: voice.file_unique_id,
      duration: toNonNegativeInt(voice.duration) ?? 0,
      fileSize: toNonNegativeInt(voice.file_size),
      mimeType:
        typeof voice.mime_type === "string" && voice.mime_type.trim().length > 0
          ? voice.mime_type.trim()
          : undefined,
    };
  }

  const videoNote = source?.video_note;
  if (
    videoNote &&
    typeof videoNote.file_id === "string" &&
    videoNote.file_id.length > 0 &&
    typeof videoNote.file_unique_id === "string" &&
    videoNote.file_unique_id.length > 0
  ) {
    return {
      fileId: videoNote.file_id,
      fileUniqueId: videoNote.file_unique_id,
      duration: toNonNegativeInt(videoNote.duration) ?? 0,
      fileSize: toNonNegativeInt(videoNote.file_size),
      mimeType: "video/mp4",
    };
  }

  return null;
}

/**
 * Extracts a sanitized on-device voice transcript from `message.caption` when
 * a Telegram voice message carries substantive text beyond bot trigger entities.
 * Never matches `video_note`, `audio`, or other non-`voice` media.
 */
export function extractVoiceCaptionTranscript(
  source:
    | {
        voice?: Voice | undefined;
        caption?: string | undefined;
        caption_entities?: MessageEntity[] | undefined;
      }
    | undefined,
  botInfo?: { id: number; username?: string | undefined } | undefined,
): string | null {
  if (!source?.voice || typeof source.caption !== "string") {
    return null;
  }
  const caption = source.caption;
  const botUsernameLower = botInfo?.username
    ? `@${botInfo.username.toLowerCase()}`
    : undefined;
  const spans: [number, number][] = [];

  for (const entity of source.caption_entities ?? []) {
    if (!Number.isFinite(entity.offset) || !Number.isFinite(entity.length)) {
      continue;
    }
    const start = Math.max(
      0,
      Math.min(caption.length, Math.floor(entity.offset)),
    );
    const end = Math.max(
      start,
      Math.min(caption.length, Math.floor(entity.offset + entity.length)),
    );
    if (end <= start) {
      continue;
    }
    const isBotCommand = entity.type === "bot_command";
    const isBotTextMention =
      entity.type === "text_mention" &&
      botInfo !== undefined &&
      entity.user.id === botInfo.id;
    const isBotMention =
      entity.type === "mention" &&
      botUsernameLower !== undefined &&
      caption.slice(start, end).toLowerCase() === botUsernameLower;
    if (isBotCommand || isBotTextMention || isBotMention) {
      spans.push([start, end]);
    }
  }

  let remaining = caption;
  if (spans.length > 0) {
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cursor = 0;
    let stripped = "";
    for (const [start, end] of spans) {
      if (start > cursor) {
        stripped += caption.slice(cursor, start);
      }
      if (end > cursor) {
        cursor = end;
      }
    }
    if (cursor < caption.length) {
      stripped += caption.slice(cursor);
    }
    remaining = stripped;
  }

  if (!/[\p{L}\p{N}]/u.test(remaining)) {
    return null;
  }
  const sanitized = sanitizeVoiceTranscript(caption);
  return sanitized.length > 0 ? sanitized : null;
}

function hasBytesAt(
  bytes: Uint8Array,
  offset: number,
  signature: readonly number[],
): boolean {
  if (bytes.length < offset + signature.length) {
    return false;
  }
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) {
      return false;
    }
  }
  return true;
}

const AUDIO_FORMATS: Record<SupportedAudioFormat, DetectedAudioFormat> = {
  ogg: { format: "ogg", mimeType: "audio/ogg", fileName: "voice.ogg" },
  wav: { format: "wav", mimeType: "audio/wav", fileName: "voice.wav" },
  flac: { format: "flac", mimeType: "audio/flac", fileName: "voice.flac" },
  mp3: { format: "mp3", mimeType: "audio/mpeg", fileName: "voice.mp3" },
  m4a: { format: "m4a", mimeType: "audio/mp4", fileName: "voice.m4a" },
  webm: { format: "webm", mimeType: "audio/webm", fileName: "voice.webm" },
};

/**
 * Detects supported audio formats strictly by container magic bytes.
 * Returns null for non-audio payloads (HTML, JSON, images, corrupt data).
 */
export function detectAudioFormat(
  bytes: Uint8Array,
): DetectedAudioFormat | null {
  // OGG ("OggS")
  if (hasBytesAt(bytes, 0, [0x4f, 0x67, 0x67, 0x53])) {
    return { ...AUDIO_FORMATS.ogg };
  }
  // WAV ("RIFF....WAVE")
  if (
    hasBytesAt(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    hasBytesAt(bytes, 8, [0x57, 0x41, 0x56, 0x45])
  ) {
    return { ...AUDIO_FORMATS.wav };
  }
  // FLAC ("fLaC")
  if (hasBytesAt(bytes, 0, [0x66, 0x4c, 0x61, 0x43])) {
    return { ...AUDIO_FORMATS.flac };
  }
  // MP3 (ID3v2 tag or MPEG audio frame sync header)
  if (
    hasBytesAt(bytes, 0, [0x49, 0x44, 0x33]) ||
    (bytes.length >= 2 &&
      bytes[0] === 0xff &&
      (bytes[1]! & 0xe0) === 0xe0 &&
      (bytes[1]! & 0x18) !== 0x08 &&
      (bytes[1]! & 0x06) !== 0x00)
  ) {
    return { ...AUDIO_FORMATS.mp3 };
  }
  // M4A / MP4 ISO Base Media ("....ftyp<brand>")
  if (bytes.length >= 12 && hasBytesAt(bytes, 4, [0x66, 0x74, 0x79, 0x70])) {
    const brand = String.fromCharCode(
      bytes[8]!,
      bytes[9]!,
      bytes[10]!,
      bytes[11]!,
    );
    if (MP4_AUDIO_BRANDS.has(brand)) {
      return { ...AUDIO_FORMATS.m4a };
    }
  }
  // WebM / Matroska EBML header
  if (hasBytesAt(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { ...AUDIO_FORMATS.webm };
  }
  return null;
}

const TOO_LARGE_AUDIO_RESULT: AudioDownloadResult = {
  ok: false,
  kind: "too_large",
  reason: "too_large",
};

const ABORTED_AUDIO_RESULT: AudioDownloadResult = {
  ok: false,
  kind: "transient",
  reason: "download aborted",
};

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
  const getEffectiveMaxAudioBytes = (): number => {
    const configured =
      typeof options.maxAudioBytes === "function"
        ? options.maxAudioBytes()
        : (options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES);
    return isStandardTelegramApi
      ? Math.min(configured, TELEGRAM_STANDARD_API_MAX_FILE_BYTES)
      : configured;
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUDIO_DOWNLOAD_TIMEOUT_MS;
  const semaphore = createSemaphore(
    options.maxConcurrentDownloads ?? DEFAULT_AUDIO_DOWNLOAD_CONCURRENCY,
  );

  const isExceedingLimit = (
    size: number | undefined,
    maxAudioBytes: number,
  ): boolean =>
    size !== undefined &&
    (size > maxAudioBytes ||
      (isStandardTelegramApi && size > TELEGRAM_STANDARD_API_MAX_FILE_BYTES));

  const handleIoError = (
    error: unknown,
    action: string,
    fileUniqueId: string,
  ): AudioDownloadResult => {
    const { isTimeout, message } = getErrorDetails(error);
    const sanitized = sanitizeSecret(message, options.token);
    console.warn(`Failed to ${action} (${fileUniqueId}): ${sanitized}`);
    return {
      ok: false,
      kind: "transient",
      reason: isTimeout ? "download timeout" : sanitized || "download failed",
    };
  };

  const downloadVoice = async (
    voice: Pick<StoredVoice, "fileId" | "fileUniqueId" | "fileSize">,
    signal?: AbortSignal | undefined,
  ): Promise<AudioDownloadResult> => {
    if (signal?.aborted) {
      return { ...ABORTED_AUDIO_RESULT };
    }
    const maxAudioBytes = getEffectiveMaxAudioBytes();
    if (isExceedingLimit(voice.fileSize, maxAudioBytes)) {
      return { ...TOO_LARGE_AUDIO_RESULT };
    }

    let filePath: string | undefined;
    let fileSize: number | undefined;
    try {
      const file = await options.botApi.getFile(voice.fileId);
      filePath = file.file_path;
      fileSize = file.file_size;
    } catch (error) {
      if (signal?.aborted) {
        return { ...ABORTED_AUDIO_RESULT };
      }
      const { message } = getErrorDetails(error);
      const sanitized = sanitizeSecret(message, options.token);
      const errorCode = getTelegramErrorCode(error);
      console.warn(
        `Failed to resolve Telegram voice metadata (${voice.fileUniqueId}): ${sanitized}`,
      );
      if (errorCode === 400 && /file is too big/i.test(sanitized)) {
        return { ...TOO_LARGE_AUDIO_RESULT };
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

    if (signal?.aborted) {
      return { ...ABORTED_AUDIO_RESULT };
    }
    if (!filePath) {
      return { ok: false, kind: "permanent", reason: "missing file path" };
    }
    if (isExceedingLimit(fileSize, maxAudioBytes)) {
      return { ...TOO_LARGE_AUDIO_RESULT };
    }

    const downloadUrl = `${baseApiRoot}/file/bot${options.token}/${filePath.replace(/^\/+/, "")}`;
    const controller = new AbortController();
    const onParentAbort = () => {
      controller.abort(signal?.reason);
    };
    if (signal) {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort(new DOMException("Download timed out", "TimeoutError"));
    }, timeoutMs);

    try {
      let response: Response;
      try {
        response = await fetchImpl(downloadUrl, { signal: controller.signal });
      } catch (error) {
        if (signal?.aborted) {
          return { ...ABORTED_AUDIO_RESULT };
        }
        return handleIoError(error, "fetch Telegram voice", voice.fileUniqueId);
      }

      if (signal?.aborted) {
        await cancelResponseBodySafely(
          response,
          "aborted Telegram voice response",
          voice.fileUniqueId,
          options.token,
        );
        return { ...ABORTED_AUDIO_RESULT };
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
          return { ...TOO_LARGE_AUDIO_RESULT };
        }
      }

      let bytes: Uint8Array;
      try {
        if (response.body) {
          const streamed = await readStreamWithLimit(
            response.body,
            maxAudioBytes,
          );
          if (signal?.aborted) {
            return { ...ABORTED_AUDIO_RESULT };
          }
          if (!streamed.ok) {
            return { ...TOO_LARGE_AUDIO_RESULT };
          }
          bytes = streamed.bytes;
        } else {
          const raw = new Uint8Array(await response.arrayBuffer());
          if (signal?.aborted) {
            return { ...ABORTED_AUDIO_RESULT };
          }
          if (raw.byteLength > maxAudioBytes) {
            return { ...TOO_LARGE_AUDIO_RESULT };
          }
          bytes = raw;
        }
      } catch (error) {
        if (signal?.aborted) {
          return { ...ABORTED_AUDIO_RESULT };
        }
        return handleIoError(error, "read Telegram voice", voice.fileUniqueId);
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
      signal?.removeEventListener("abort", onParentAbort);
    }
  };

  return (voice, signal) => {
    if (signal?.aborted) {
      return Promise.resolve({ ...ABORTED_AUDIO_RESULT });
    }
    return semaphore.run(() => downloadVoice(voice, signal));
  };
}
