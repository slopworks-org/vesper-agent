import type {
  Animation,
  Audio,
  Document,
  PhotoSize,
  Sticker,
  Video,
  VideoNote,
  Voice,
} from "grammy/types";
import type {
  AgentContentPart,
  AgentImageDetail,
  AgentMessage,
} from "./agent.ts";
import { sanitizePromptLabel } from "./prompt-sanitize.ts";
import type { MediaResolutionStats } from "./reply-telemetry.ts";
import type {
  AppendChatAttachmentInput,
  ImageAttachmentKind,
  PromptMessage,
  StoredAttachment,
} from "./thread-store.ts";

export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_IMAGES_PER_REQUEST = 6;
export const DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST = 8 * 1024 * 1024;
export const DEFAULT_MAX_PHOTO_DIMENSION = 1024;
export const DEFAULT_IMAGE_CACHE_MAX_ENTRIES = 100;
export const DEFAULT_IMAGE_CACHE_MAX_BYTES = 96 * 1024 * 1024;
export const DEFAULT_IMAGE_NEGATIVE_CACHE_MAX_ENTRIES = 200;
export const DEFAULT_IMAGE_TRANSIENT_FAILURE_TTL_MS = 60_000;
export const DEFAULT_IMAGE_PERMANENT_FAILURE_TTL_MS = 30 * 60_000;
export const TELEGRAM_STANDARD_API_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_TELEGRAM_API_ROOT = "https://api.telegram.org";

const MAX_AUTO_IMAGE_CACHE_BYTES = 256 * 1024 * 1024;
const DEFAULT_IMAGE_PREFIX_CACHE_MAX_SCOPES = 256;

/**
 * Estimates the UTF-16 JS string heap footprint of a base64 data URL
 * produced from a raw image payload of `rawBytes` bytes.
 */
export function estimateImageDataUrlHeapBytes(rawBytes: number): number {
  if (!Number.isFinite(rawBytes) || rawBytes <= 0) {
    return 0;
  }
  return (Math.ceil(rawBytes / 3) * 4 + 32) * 2;
}

export function isStandardTelegramApiRoot(apiRoot?: string): boolean {
  const baseApiRoot = (apiRoot ?? DEFAULT_TELEGRAM_API_ROOT).replace(
    /\/+$/,
    "",
  );
  return baseApiRoot.toLowerCase() === DEFAULT_TELEGRAM_API_ROOT;
}
const DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOADER_MAX_CONCURRENT = 4;
const DEFAULT_RESOLVE_MAX_CONCURRENT = 3;

export const SUPPORTED_IMAGE_MIME_TYPES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export type { ImageAttachmentKind };
export type ExtractedImageAttachment = AppendChatAttachmentInput;

const EXTENSION_TO_SUPPORTED_MIME: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const UNSUPPORTED_IMAGE_EXTENSIONS = new Set<string>([
  ".heic",
  ".heif",
  ".avif",
  ".tiff",
  ".tif",
  ".bmp",
  ".svg",
  ".ico",
]);

export interface TelegramMediaSource {
  photo?: readonly PhotoSize[] | undefined;
  live_photo?: { photo?: readonly PhotoSize[] | undefined } | undefined;
  document?: Document | undefined;
  animation?: Animation | undefined;
  video?: Video | undefined;
  audio?: Audio | undefined;
  voice?: Voice | undefined;
  video_note?: VideoNote | undefined;
  sticker?: Sticker | undefined;
  has_media_spoiler?: boolean | undefined;
  media_group_id?: string | undefined;
}

export interface ExtractMediaOptions {
  maxImageBytes?: number | undefined;
  maxPhotoDimension?: number | undefined;
  includeNonImagePlaceholder?: boolean | undefined;
}

export interface ExtractedMediaResult {
  attachments: ExtractedImageAttachment[];
  placeholders: string[];
  hasSupportedImage: boolean;
}

export interface TelegramFileApi {
  getFile(fileId: string): Promise<{
    file_path?: string | undefined;
    file_size?: number | undefined;
  }>;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type ImageDownloadErrorKind = "too_large" | "permanent" | "transient";

export interface TelegramImageDownloaderOptions {
  botApi: TelegramFileApi;
  token: string;
  apiRoot?: string | undefined;
  fetchImpl?: FetchLike | undefined;
  maxImageBytes?: number | (() => number) | undefined;
  maxTotalImageBytesPerRequest?: number | (() => number) | undefined;
  maxImagesPerRequest?: number | (() => number) | undefined;
  timeoutMs?: number | undefined;
  cacheMaxEntries?: number | undefined;
  cacheMaxBytes?: number | undefined;
  negativeCacheMaxEntries?: number | undefined;
  transientFailureTtlMs?: number | undefined;
  permanentFailureTtlMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  maxConcurrentDownloads?: number | undefined;
}

type ImageDownloadCacheStatus = "hit" | "miss" | "negative_hit" | "inflight";

type ImageDownloadResult =
  | {
      ok: true;
      dataUrl: string;
      mimeType: string;
      byteLength: number;
      cacheStatus?: ImageDownloadCacheStatus | undefined;
    }
  | {
      ok: false;
      reason: string;
      kind?: ImageDownloadErrorKind | undefined;
      cacheStatus?: ImageDownloadCacheStatus | undefined;
    };

export type ImageDownloader = (
  attachment: Pick<StoredAttachment, "fileId" | "fileUniqueId" | "fileSize">,
) => Promise<ImageDownloadResult>;

export interface ResolvePromptMessagesOptions {
  downloader: ImageDownloader;
  pinnedTelegramMessageId?: number | undefined;
  pinnedTelegramMessageIds?: ReadonlySet<number> | undefined;
  pinnedEventSeq?: number | undefined;
  pinnedEventSeqs?: ReadonlySet<number> | undefined;
  maxImagesPerRequest?: number | undefined;
  maxTotalImageBytesPerRequest?: number | undefined;
  maxConcurrentDownloads?: number | undefined;
  imagesEnabled?: boolean | undefined;
  imageDetail?: AgentImageDetail | undefined;
  prefixCache?: ImagePromptPrefixCache | undefined;
  prefixScopeKey?: string | undefined;
  isIncrementalTail?: boolean | undefined;
  onPrefixCommit?: ((commit: () => void) => void) | undefined;
  onStats?: ((stats: MediaResolutionStats) => void) | undefined;
}

interface CachedImageEntry {
  dataUrl: string;
  mimeType: string;
  byteLength: number;
  heapBytes: number;
}

interface NegativeCacheEntry {
  kind: ImageDownloadErrorKind;
  reason: string;
  expiresAt: number;
  observedMaxImageBytes?: number | undefined;
  knownFileSize?: number | undefined;
}

function comparePhotoSizes(a: PhotoSize, b: PhotoSize): number {
  const areaDiff = a.width * a.height - b.width * b.height;
  if (areaDiff !== 0) {
    return areaDiff;
  }
  return Math.max(a.width, a.height) - Math.max(b.width, b.height);
}

/**
 * Selects the best PhotoSize within `maxDimension` and `maxBytes`,
 * falling back to the smallest variant if all exceed `maxDimension`.
 */
export function selectPhotoSize(
  photos: readonly PhotoSize[],
  maxDimension = DEFAULT_MAX_PHOTO_DIMENSION,
  maxBytes = DEFAULT_MAX_IMAGE_BYTES,
): PhotoSize | undefined {
  if (photos.length === 0) {
    return undefined;
  }

  const fitsBoth = photos.filter(
    (photo) =>
      Math.max(photo.width, photo.height) <= maxDimension &&
      (photo.file_size === undefined || photo.file_size <= maxBytes),
  );
  if (fitsBoth.length > 0) {
    return fitsBoth.reduce((best, candidate) =>
      comparePhotoSizes(candidate, best) >= 0 ? candidate : best,
    );
  }

  const fitsBytes = photos.filter(
    (photo) => photo.file_size === undefined || photo.file_size <= maxBytes,
  );
  if (fitsBytes.length > 0) {
    return fitsBytes.reduce((smallest, candidate) =>
      comparePhotoSizes(candidate, smallest) < 0 ? candidate : smallest,
    );
  }

  return photos.reduce((smallest, candidate) =>
    comparePhotoSizes(candidate, smallest) < 0 ? candidate : smallest,
  );
}

function getFileExtension(fileName: string | undefined): string {
  if (!fileName) {
    return "";
  }
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return "";
  }
  return fileName.slice(dotIndex).toLowerCase();
}

function classifyDocument(
  document: Document,
):
  | { kind: "supported_image"; mimeType: string }
  | { kind: "unsupported_image"; mimeLabel: string }
  | { kind: "non_image" } {
  const rawMime = document.mime_type?.trim().toLowerCase();
  const ext = getFileExtension(document.file_name);

  if (rawMime && SUPPORTED_IMAGE_MIME_TYPES.has(rawMime)) {
    return { kind: "supported_image", mimeType: rawMime };
  }

  if (!rawMime || rawMime === "application/octet-stream") {
    const extMime = EXTENSION_TO_SUPPORTED_MIME[ext];
    if (extMime) {
      return { kind: "supported_image", mimeType: extMime };
    }
    if (UNSUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
      return {
        kind: "unsupported_image",
        mimeLabel: ext.slice(1),
      };
    }
  }

  if (rawMime?.startsWith("image/")) {
    return { kind: "unsupported_image", mimeLabel: rawMime };
  }

  return { kind: "non_image" };
}

function buildThumbnailAttachment(
  fileName: string | undefined,
  thumbnail: PhotoSize,
  hasSpoiler: boolean,
  mediaGroupId: string | undefined,
): ExtractedImageAttachment {
  return {
    kind: "document_thumbnail",
    fileId: thumbnail.file_id,
    fileUniqueId: thumbnail.file_unique_id,
    fileName,
    width: thumbnail.width,
    height: thumbnail.height,
    fileSize: thumbnail.file_size,
    hasSpoiler,
    mediaGroupId,
  };
}

/**
 * Extracts supported image attachments and context placeholders from a Telegram message.
 */
export function extractMessageMedia(
  source: TelegramMediaSource,
  options: ExtractMediaOptions = {},
): ExtractedMediaResult {
  const maxBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxDimension = options.maxPhotoDimension ?? DEFAULT_MAX_PHOTO_DIMENSION;
  const includeNonImagePlaceholder =
    options.includeNonImagePlaceholder ?? false;
  const hasSpoiler = Boolean(source.has_media_spoiler);
  const mediaGroupId = source.media_group_id;

  const attachments: ExtractedImageAttachment[] = [];
  const placeholders: string[] = [];

  const photos = source.photo ?? source.live_photo?.photo;
  if (photos && photos.length > 0) {
    const selected = selectPhotoSize(photos, maxDimension, maxBytes);
    if (selected) {
      attachments.push({
        kind: "photo",
        fileId: selected.file_id,
        fileUniqueId: selected.file_unique_id,
        mimeType: "image/jpeg",
        width: selected.width,
        height: selected.height,
        fileSize: selected.file_size,
        hasSpoiler,
        mediaGroupId,
      });
    }
    return {
      attachments,
      placeholders,
      hasSupportedImage: attachments.length > 0,
    };
  }

  // Telegram populates `document` on `animation` messages for backward compatibility.
  if (source.document && !source.animation) {
    const document = source.document;
    const fileName = sanitizePromptLabel(document.file_name) || undefined;
    const classification = classifyDocument(document);

    if (classification.kind === "supported_image") {
      if (document.file_size === undefined || document.file_size <= maxBytes) {
        attachments.push({
          kind: "document",
          fileId: document.file_id,
          fileUniqueId: document.file_unique_id,
          mimeType: classification.mimeType,
          fileName,
          fileSize: document.file_size,
          hasSpoiler,
          mediaGroupId,
        });
      } else if (document.thumbnail) {
        attachments.push(
          buildThumbnailAttachment(
            fileName,
            document.thumbnail,
            hasSpoiler,
            mediaGroupId,
          ),
        );
        placeholders.push(
          fileName ? `[image: ${fileName} (preview)]` : "[image (preview)]",
        );
      } else {
        placeholders.push(
          fileName ? `[image too large: ${fileName}]` : "[image too large]",
        );
      }
    } else if (classification.kind === "unsupported_image") {
      if (document.thumbnail) {
        attachments.push(
          buildThumbnailAttachment(
            fileName,
            document.thumbnail,
            hasSpoiler,
            mediaGroupId,
          ),
        );
        placeholders.push(
          fileName ? `[image: ${fileName} (preview)]` : "[image (preview)]",
        );
      } else {
        placeholders.push(
          fileName
            ? `[unsupported image: ${fileName} (${classification.mimeLabel})]`
            : `[unsupported image (${classification.mimeLabel})]`,
        );
      }
    } else if (includeNonImagePlaceholder) {
      placeholders.push(fileName ? `[document: ${fileName}]` : "[document]");
    }

    return {
      attachments,
      placeholders,
      hasSupportedImage: attachments.length > 0,
    };
  }

  if (
    source.sticker &&
    !source.sticker.is_animated &&
    !source.sticker.is_video
  ) {
    attachments.push({
      kind: "sticker",
      fileId: source.sticker.file_id,
      fileUniqueId: source.sticker.file_unique_id,
      mimeType: "image/webp",
      width: source.sticker.width,
      height: source.sticker.height,
      fileSize: source.sticker.file_size,
      hasSpoiler: false,
      mediaGroupId,
    });
    return {
      attachments,
      placeholders,
      hasSupportedImage: true,
    };
  }

  if (includeNonImagePlaceholder) {
    if (source.video) {
      placeholders.push("[video]");
    } else if (source.animation) {
      placeholders.push("[GIF]");
    } else if (source.audio) {
      placeholders.push("[audio]");
    } else if (source.voice) {
      placeholders.push("[voice message]");
    } else if (source.video_note) {
      placeholders.push("[video note]");
    } else if (source.sticker) {
      placeholders.push("[sticker]");
    }
  }

  return {
    attachments,
    placeholders,
    hasSupportedImage: false,
  };
}

/**
 * Extracts an image attachment from a quoted or replied-to message.
 */
export function extractReferencedImage(
  source: TelegramMediaSource,
  options: Omit<ExtractMediaOptions, "includeNonImagePlaceholder"> = {},
): ExtractedMediaResult {
  return extractMessageMedia(source, {
    ...options,
    includeNonImagePlaceholder: false,
  });
}

/**
 * Identifies JPEG, PNG, GIF, and WebP payloads by magic bytes rather than declared headers.
 */
export function detectImageMimeType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

export function sanitizeSecret(text: string, token: string): string {
  if (!token) {
    return text;
  }
  let sanitized = text.split(token).join("[REDACTED]");
  const encodedToken = encodeURIComponent(token);
  if (encodedToken !== token) {
    sanitized = sanitized.split(encodedToken).join("[REDACTED]");
  }
  return sanitized;
}

export function getErrorDetails(error: unknown): {
  isTimeout: boolean;
  message: string;
} {
  const name =
    error instanceof Error
      ? error.name
      : typeof error === "object" && error !== null && "name" in error
        ? String((error as { name: unknown }).name)
        : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error ?? "unknown");
  return {
    isTimeout: name === "TimeoutError" || name === "AbortError",
    message,
  };
}

export async function cancelResponseBodySafely(
  response: Response,
  label: string,
  fileUniqueId: string,
  token: string,
): Promise<void> {
  try {
    await response.body?.cancel();
  } catch (error) {
    const { message } = getErrorDetails(error);
    console.warn(
      `Failed to cancel ${label} (${fileUniqueId}): ${sanitizeSecret(message, token)}`,
    );
  }
}

export async function readStreamWithLimit(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: string }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation errors once the size limit is exceeded.
        }
        return { ok: false, reason: "file too large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: combined };
}

export function createSemaphore(maxConcurrent: number): {
  run<T>(fn: () => Promise<T>): Promise<T>;
} {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const waiters: Array<() => void> = [];

  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  };

  const release = (): void => {
    const next = waiters.shift();
    if (next) {
      next();
      return;
    }
    active -= 1;
  };

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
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
 * Creates a lazy Telegram file downloader with magic-byte verification,
 * streaming size limits, secret redaction, bounded LRU caching, and
 * bounded negative caching for failed downloads.
 */
export function createTelegramImageDownloader(
  options: TelegramImageDownloaderOptions,
): ImageDownloader {
  const baseApiRoot = (options.apiRoot ?? DEFAULT_TELEGRAM_API_ROOT).replace(
    /\/+$/,
    "",
  );
  const isStandardTelegramApi = isStandardTelegramApiRoot(options.apiRoot);
  const fetchImpl = options.fetchImpl ?? fetch;
  const getMaxImageBytes = (): number =>
    typeof options.maxImageBytes === "function"
      ? options.maxImageBytes()
      : (options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES);
  const getEffectiveMaxImageBytes = (): number => {
    const configured = getMaxImageBytes();
    return isStandardTelegramApi
      ? Math.min(configured, TELEGRAM_STANDARD_API_MAX_FILE_BYTES)
      : configured;
  };
  const getMaxTotalImageBytesPerRequest = (): number => {
    const raw =
      typeof options.maxTotalImageBytesPerRequest === "function"
        ? options.maxTotalImageBytesPerRequest()
        : (options.maxTotalImageBytesPerRequest ??
          DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  };
  const getMaxImagesPerRequest = (): number => {
    const raw =
      typeof options.maxImagesPerRequest === "function"
        ? options.maxImagesPerRequest()
        : (options.maxImagesPerRequest ?? DEFAULT_MAX_IMAGES_PER_REQUEST);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS;
  const getCacheMaxEntries = (): number =>
    options.cacheMaxEntries !== undefined
      ? options.cacheMaxEntries
      : Math.max(DEFAULT_IMAGE_CACHE_MAX_ENTRIES, getMaxImagesPerRequest() * 4);
  const getCacheMaxBytes = (): number =>
    options.cacheMaxBytes !== undefined
      ? options.cacheMaxBytes
      : Math.min(
          MAX_AUTO_IMAGE_CACHE_BYTES,
          Math.max(
            DEFAULT_IMAGE_CACHE_MAX_BYTES,
            estimateImageDataUrlHeapBytes(getMaxTotalImageBytesPerRequest()) *
              2,
          ),
        );
  const negativeCacheMaxEntries =
    options.negativeCacheMaxEntries ?? DEFAULT_IMAGE_NEGATIVE_CACHE_MAX_ENTRIES;
  const transientFailureTtlMs =
    options.transientFailureTtlMs ?? DEFAULT_IMAGE_TRANSIENT_FAILURE_TTL_MS;
  const permanentFailureTtlMs =
    options.permanentFailureTtlMs ?? DEFAULT_IMAGE_PERMANENT_FAILURE_TTL_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const semaphore = createSemaphore(
    options.maxConcurrentDownloads ?? DEFAULT_DOWNLOADER_MAX_CONCURRENT,
  );

  const cache = new Map<string, CachedImageEntry>();
  let cacheBytes = 0;
  const negativeCache = new Map<string, NegativeCacheEntry>();
  const inFlight = new Map<string, Promise<ImageDownloadResult>>();

  const getCached = (fileUniqueId: string): CachedImageEntry | undefined => {
    const existing = cache.get(fileUniqueId);
    if (!existing) {
      return undefined;
    }
    cache.delete(fileUniqueId);
    cache.set(fileUniqueId, existing);
    return existing;
  };

  const putCached = (fileUniqueId: string, entry: CachedImageEntry): void => {
    const cacheMaxEntries = getCacheMaxEntries();
    const cacheMaxBytes = getCacheMaxBytes();

    const evictToFit = (incomingBytes: number, reserveSlot: boolean): void => {
      const entryLimit = reserveSlot
        ? Math.max(0, cacheMaxEntries - 1)
        : Math.max(0, cacheMaxEntries);
      while (
        cache.size > 0 &&
        (cache.size > entryLimit || cacheBytes + incomingBytes > cacheMaxBytes)
      ) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        const oldest = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (oldest) {
          cacheBytes -= oldest.heapBytes;
        }
      }
    };

    if (cacheMaxEntries <= 0 || entry.heapBytes > cacheMaxBytes) {
      evictToFit(0, false);
      return;
    }

    const previous = cache.get(fileUniqueId);
    if (previous) {
      cacheBytes -= previous.heapBytes;
      cache.delete(fileUniqueId);
    }

    evictToFit(entry.heapBytes, true);

    cache.set(fileUniqueId, entry);
    cacheBytes += entry.heapBytes;
  };

  const getNegativeCached = (
    fileUniqueId: string,
    maxImageBytes: number,
  ): Extract<ImageDownloadResult, { ok: false }> | undefined => {
    if (negativeCacheMaxEntries <= 0) {
      return undefined;
    }
    const existing = negativeCache.get(fileUniqueId);
    if (!existing) {
      return undefined;
    }
    if (nowMs() >= existing.expiresAt) {
      negativeCache.delete(fileUniqueId);
      return undefined;
    }
    if (existing.kind === "too_large") {
      const observed =
        existing.observedMaxImageBytes ?? Number.POSITIVE_INFINITY;
      const stillTooLarge =
        maxImageBytes <= observed ||
        (existing.knownFileSize !== undefined &&
          existing.knownFileSize > maxImageBytes);
      if (!stillTooLarge) {
        negativeCache.delete(fileUniqueId);
        return undefined;
      }
    }
    negativeCache.delete(fileUniqueId);
    negativeCache.set(fileUniqueId, existing);
    return {
      ok: false,
      reason: existing.reason,
      kind: existing.kind,
      cacheStatus: "negative_hit",
    };
  };

  const putNegativeCached = (
    fileUniqueId: string,
    entry: Omit<NegativeCacheEntry, "expiresAt">,
  ): Extract<ImageDownloadResult, { ok: false }> => {
    if (negativeCacheMaxEntries > 0) {
      const ttlMs =
        entry.kind === "transient"
          ? transientFailureTtlMs
          : permanentFailureTtlMs;
      if (ttlMs > 0) {
        negativeCache.delete(fileUniqueId);
        while (negativeCache.size >= negativeCacheMaxEntries) {
          const oldestKey = negativeCache.keys().next().value;
          if (oldestKey === undefined) {
            break;
          }
          negativeCache.delete(oldestKey);
        }
        negativeCache.set(fileUniqueId, {
          ...entry,
          expiresAt: nowMs() + ttlMs,
        });
      }
    }
    return {
      ok: false,
      reason: entry.reason,
      kind: entry.kind,
      cacheStatus: "miss",
    };
  };

  const getObservedMaxForTooLarge = (
    maxImageBytes: number,
    knownFileSize: number | undefined,
  ): number =>
    isStandardTelegramApi &&
    knownFileSize !== undefined &&
    knownFileSize > TELEGRAM_STANDARD_API_MAX_FILE_BYTES
      ? Number.POSITIVE_INFINITY
      : maxImageBytes;

  const downloadUncached = async (
    attachment: Pick<StoredAttachment, "fileId" | "fileUniqueId" | "fileSize">,
  ): Promise<ImageDownloadResult> => {
    const maxImageBytes = getEffectiveMaxImageBytes();
    let filePath: string | undefined;
    let fileSize: number | undefined;
    try {
      const file = await options.botApi.getFile(attachment.fileId);
      filePath = file.file_path;
      fileSize = file.file_size;
    } catch (error) {
      const { message } = getErrorDetails(error);
      const sanitized = sanitizeSecret(message, options.token);
      const errorCode = getTelegramErrorCode(error);
      console.warn(
        `Failed to resolve Telegram file metadata (${attachment.fileUniqueId}): ${sanitized}`,
      );
      if (errorCode === 400 && /file is too big/i.test(sanitized)) {
        return putNegativeCached(attachment.fileUniqueId, {
          kind: "too_large",
          reason: "file too large",
          observedMaxImageBytes: Number.POSITIVE_INFINITY,
          knownFileSize: attachment.fileSize,
        });
      }
      const kind: ImageDownloadErrorKind =
        errorCode === 400 || errorCode === 404 ? "permanent" : "transient";
      return putNegativeCached(attachment.fileUniqueId, {
        kind,
        reason: "download failed",
      });
    }

    if (!filePath) {
      return putNegativeCached(attachment.fileUniqueId, {
        kind: "permanent",
        reason: "missing file path",
      });
    }

    if (fileSize !== undefined && fileSize > maxImageBytes) {
      return putNegativeCached(attachment.fileUniqueId, {
        kind: "too_large",
        reason: "file too large",
        observedMaxImageBytes: getObservedMaxForTooLarge(
          maxImageBytes,
          fileSize,
        ),
        knownFileSize: fileSize,
      });
    }

    const normalizedPath = filePath.replace(/^\/+/, "");
    const downloadUrl = `${baseApiRoot}/file/bot${options.token}/${normalizedPath}`;

    let response: Response;
    try {
      response = await fetchImpl(downloadUrl, {
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const { isTimeout, message } = getErrorDetails(error);
      console.warn(
        `Failed to fetch Telegram image (${attachment.fileUniqueId}): ${sanitizeSecret(message, options.token)}`,
      );
      return putNegativeCached(attachment.fileUniqueId, {
        kind: "transient",
        reason: isTimeout ? "timeout" : "download failed",
      });
    }

    if (!response.ok) {
      await cancelResponseBodySafely(
        response,
        "Telegram error response",
        attachment.fileUniqueId,
        options.token,
      );
      const permanentStatus =
        response.status === 400 ||
        response.status === 404 ||
        response.status === 410;
      return putNegativeCached(attachment.fileUniqueId, {
        kind: permanentStatus ? "permanent" : "transient",
        reason: `HTTP ${response.status}`,
      });
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > maxImageBytes) {
        await cancelResponseBodySafely(
          response,
          "oversized Telegram response",
          attachment.fileUniqueId,
          options.token,
        );
        return putNegativeCached(attachment.fileUniqueId, {
          kind: "too_large",
          reason: "file too large",
          observedMaxImageBytes: getObservedMaxForTooLarge(
            maxImageBytes,
            contentLength,
          ),
          knownFileSize: contentLength,
        });
      }
    }

    let bytes: Uint8Array;
    try {
      if (response.body) {
        const streamed = await readStreamWithLimit(
          response.body,
          maxImageBytes,
        );
        if (!streamed.ok) {
          return putNegativeCached(attachment.fileUniqueId, {
            kind: "too_large",
            reason: "file too large",
            observedMaxImageBytes: maxImageBytes,
          });
        }
        bytes = streamed.bytes;
      } else {
        const raw = new Uint8Array(await response.arrayBuffer());
        if (raw.byteLength > maxImageBytes) {
          return putNegativeCached(attachment.fileUniqueId, {
            kind: "too_large",
            reason: "file too large",
            observedMaxImageBytes: getObservedMaxForTooLarge(
              maxImageBytes,
              raw.byteLength,
            ),
            knownFileSize: raw.byteLength,
          });
        }
        bytes = raw;
      }
    } catch (error) {
      const { isTimeout, message } = getErrorDetails(error);
      console.warn(
        `Failed to read Telegram image (${attachment.fileUniqueId}): ${sanitizeSecret(message, options.token)}`,
      );
      return putNegativeCached(attachment.fileUniqueId, {
        kind: "transient",
        reason: isTimeout ? "timeout" : "download failed",
      });
    }

    const mimeType = detectImageMimeType(bytes);
    if (!mimeType) {
      return putNegativeCached(attachment.fileUniqueId, {
        kind: "permanent",
        reason: "unsupported format",
      });
    }

    const dataUrl = `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
    const entry: CachedImageEntry = {
      dataUrl,
      mimeType,
      byteLength: bytes.byteLength,
      heapBytes: dataUrl.length * 2,
    };
    negativeCache.delete(attachment.fileUniqueId);
    putCached(attachment.fileUniqueId, entry);
    return {
      ok: true,
      dataUrl: entry.dataUrl,
      mimeType: entry.mimeType,
      byteLength: entry.byteLength,
      cacheStatus: "miss",
    };
  };

  return async (attachment) => {
    const maxImageBytes = getEffectiveMaxImageBytes();
    const cached = getCached(attachment.fileUniqueId);
    if (cached) {
      if (cached.byteLength > maxImageBytes) {
        return {
          ok: false,
          reason: "file too large",
          kind: "too_large",
          cacheStatus: "hit",
        };
      }
      return {
        ok: true,
        dataUrl: cached.dataUrl,
        mimeType: cached.mimeType,
        byteLength: cached.byteLength,
        cacheStatus: "hit",
      };
    }

    const negative = getNegativeCached(attachment.fileUniqueId, maxImageBytes);
    if (negative) {
      return negative;
    }

    if (
      attachment.fileSize !== undefined &&
      attachment.fileSize > maxImageBytes
    ) {
      return putNegativeCached(attachment.fileUniqueId, {
        kind: "too_large",
        reason: "file too large",
        observedMaxImageBytes: getObservedMaxForTooLarge(
          maxImageBytes,
          attachment.fileSize,
        ),
        knownFileSize: attachment.fileSize,
      });
    }

    const pending = inFlight.get(attachment.fileUniqueId);
    if (pending) {
      const res = await pending;
      if (res.ok && res.byteLength > getEffectiveMaxImageBytes()) {
        return {
          ok: false,
          reason: "file too large",
          kind: "too_large",
          cacheStatus: "inflight",
        };
      }
      return { ...res, cacheStatus: "inflight" };
    }

    const promise = semaphore
      .run(() => downloadUncached(attachment))
      .finally(() => {
        inFlight.delete(attachment.fileUniqueId);
      });
    inFlight.set(attachment.fileUniqueId, promise);
    return promise;
  };
}

type CommittedImageSlot =
  | { status: "included"; byteLength: number; fileUniqueId: string }
  | { status: "omitted" }
  | { status: "unavailable"; reason: string };

interface CommittedTailReattachment {
  attachment: StoredAttachment;
  status: "included" | "unavailable";
  byteLength?: number | undefined;
  reason?: string | undefined;
}

interface ImagePromptPrefixScope {
  slots: Map<string, CommittedImageSlot>;
  tailReattachmentsByMsgIndex: Map<number, CommittedTailReattachment[]>;
}

function cloneImagePromptPrefixScope(
  scope: ImagePromptPrefixScope,
): ImagePromptPrefixScope {
  const slots = new Map<string, CommittedImageSlot>();
  for (const [key, slot] of scope.slots) {
    slots.set(key, { ...slot });
  }
  const tailReattachmentsByMsgIndex = new Map<
    number,
    CommittedTailReattachment[]
  >();
  for (const [msgIndex, entries] of scope.tailReattachmentsByMsgIndex) {
    tailReattachmentsByMsgIndex.set(
      msgIndex,
      entries.map((entry) => ({ ...entry })),
    );
  }
  return { slots, tailReattachmentsByMsgIndex };
}

/**
 * Bounded LRU cache storing committed multimodal image slot decisions per
 * prompt scope (e.g., `${threadKey}:${epoch}`) so earlier prefix turns stay
 * stable across requests until compaction or `/clear` advances the epoch.
 */
export class ImagePromptPrefixCache {
  private readonly maxScopes: number;
  private readonly scopes = new Map<string, ImagePromptPrefixScope>();

  constructor(options?: { maxScopes?: number | undefined }) {
    this.maxScopes = Math.max(
      1,
      Math.floor(options?.maxScopes ?? DEFAULT_IMAGE_PREFIX_CACHE_MAX_SCOPES),
    );
  }

  getOrCreateScope(scopeKey: string): ImagePromptPrefixScope {
    const existing = this.scopes.get(scopeKey);
    if (existing) {
      this.scopes.delete(scopeKey);
      this.scopes.set(scopeKey, existing);
      return existing;
    }

    while (this.scopes.size >= this.maxScopes) {
      const oldestKey = this.scopes.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.scopes.delete(oldestKey);
    }

    const scope: ImagePromptPrefixScope = {
      slots: new Map(),
      tailReattachmentsByMsgIndex: new Map(),
    };
    this.scopes.set(scopeKey, scope);
    return scope;
  }

  getScope(scopeKey: string): ImagePromptPrefixScope | undefined {
    const existing = this.scopes.get(scopeKey);
    if (!existing) {
      return undefined;
    }
    this.scopes.delete(scopeKey);
    this.scopes.set(scopeKey, existing);
    return existing;
  }

  snapshotScope(scopeKey: string): ImagePromptPrefixScope | undefined {
    const existing = this.scopes.get(scopeKey);
    return existing ? cloneImagePromptPrefixScope(existing) : undefined;
  }

  cloneOrCreateScope(scopeKey: string): ImagePromptPrefixScope {
    const existing = this.scopes.get(scopeKey);
    if (existing) {
      return cloneImagePromptPrefixScope(existing);
    }
    return {
      slots: new Map(),
      tailReattachmentsByMsgIndex: new Map(),
    };
  }

  setScope(scopeKey: string, scope: ImagePromptPrefixScope): void {
    const hadKey = this.scopes.has(scopeKey);
    if (hadKey) {
      this.scopes.delete(scopeKey);
    } else {
      while (this.scopes.size >= this.maxScopes) {
        const oldestKey = this.scopes.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.scopes.delete(oldestKey);
      }
    }
    this.scopes.set(scopeKey, cloneImagePromptPrefixScope(scope));
  }

  restoreScope(
    scopeKey: string,
    snapshot: ImagePromptPrefixScope | undefined,
  ): void {
    if (snapshot === undefined) {
      this.scopes.delete(scopeKey);
      return;
    }
    this.setScope(scopeKey, snapshot);
  }
}

interface ImagePartRef {
  slotKey: string;
  msgIndex: number;
  partIndex: number;
  attachment: StoredAttachment;
  isPinned: boolean;
}

type ResolvedTailReattachment =
  { label: string; dataUrl: string } | { label: string; placeholder: string };

/**
 * Resolves stored prompt messages into multimodal `AgentMessage[]` while enforcing
 * per-request image count and byte caps. When `prefixCache` and `prefixScopeKey`
 * are supplied, earlier turns' image decisions stay immutable within the scope,
 * and reply-pinned earlier images that were not included are re-attached at the
 * tail user message instead of mutating the prefix.
 */
export async function resolvePromptMessagesForAgent(
  messages: readonly PromptMessage[],
  options: ResolvePromptMessagesOptions,
): Promise<AgentMessage[]> {
  if (options.imagesEnabled === false) {
    if (options.onStats) {
      let omittedCount = 0;
      for (const message of messages) {
        if (!message.parts) {
          continue;
        }
        for (const part of message.parts) {
          if (part.type === "image") {
            omittedCount += 1;
          }
        }
      }
      options.onStats({
        activeImageCount: 0,
        cacheHits: 0,
        cacheMisses: 0,
        negativeCacheHits: 0,
        failedCount: 0,
        omittedCount,
        serializedImageBytes: 0,
      });
    }
    return messages.map((message) => ({
      role: message.role,
      content: message.content,
    }));
  }

  const rawMaxImages =
    options.maxImagesPerRequest ?? DEFAULT_MAX_IMAGES_PER_REQUEST;
  const maxImages =
    Number.isFinite(rawMaxImages) && rawMaxImages > 0
      ? Math.floor(rawMaxImages)
      : 0;
  const maxTotalBytes =
    options.maxTotalImageBytesPerRequest ??
    DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST;
  const imageDetail: AgentImageDetail = options.imageDetail ?? "auto";
  const isIncrementalTail = options.isIncrementalTail === true;
  const prefixCache = options.prefixCache;
  const prefixScopeKey = options.prefixScopeKey;
  const scope =
    prefixCache && prefixScopeKey
      ? prefixCache.cloneOrCreateScope(prefixScopeKey)
      : undefined;

  const commitScope = (): void => {
    if (!prefixCache || !prefixScopeKey || !scope) {
      return;
    }
    if (options.onPrefixCommit) {
      const stagedSnapshot = cloneImagePromptPrefixScope(scope);
      options.onPrefixCommit(() => {
        prefixCache.setScope(prefixScopeKey, stagedSnapshot);
      });
    } else {
      prefixCache.setScope(prefixScopeKey, scope);
    }
  };

  const allImages: ImagePartRef[] = [];
  const slotOccurrences = new Map<string, number>();
  const currentSlotKeys = new Set<string>();
  const refByPos = new Map<string, ImagePartRef>();

  let lastUserMsgIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserMsgIndex = i;
      break;
    }
  }

  for (const [msgIndex, message] of messages.entries()) {
    if (!message.parts) {
      continue;
    }
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type !== "image") {
        continue;
      }
      const baseKey = `${part.attachment.id}:${part.attachment.eventSeq}:${part.attachment.fileUniqueId}`;
      const occurrence = slotOccurrences.get(baseKey) ?? 0;
      slotOccurrences.set(baseKey, occurrence + 1);
      const slotKey = `${baseKey}:${occurrence}`;
      currentSlotKeys.add(slotKey);

      const isPinned =
        (options.pinnedTelegramMessageId !== undefined &&
          (part.attachment.telegramMessageId ===
            options.pinnedTelegramMessageId ||
            (part.attachment.sourceRole !== "external_reply" &&
              part.attachment.originTelegramMessageId ===
                options.pinnedTelegramMessageId))) ||
        (options.pinnedTelegramMessageIds !== undefined &&
          ((part.attachment.telegramMessageId !== undefined &&
            options.pinnedTelegramMessageIds.has(
              part.attachment.telegramMessageId,
            )) ||
            (part.attachment.sourceRole !== "external_reply" &&
              part.attachment.originTelegramMessageId !== undefined &&
              options.pinnedTelegramMessageIds.has(
                part.attachment.originTelegramMessageId,
              )))) ||
        (options.pinnedEventSeq !== undefined &&
          part.attachment.eventSeq === options.pinnedEventSeq) ||
        (options.pinnedEventSeqs !== undefined &&
          options.pinnedEventSeqs.has(part.attachment.eventSeq));

      const ref: ImagePartRef = {
        slotKey,
        msgIndex,
        partIndex,
        attachment: part.attachment,
        isPinned,
      };
      allImages.push(ref);
      refByPos.set(`${msgIndex}:${partIndex}`, ref);
    }
  }

  let pruned = false;
  if (!isIncrementalTail && scope) {
    for (const slotKey of scope.slots.keys()) {
      if (!currentSlotKeys.has(slotKey)) {
        scope.slots.delete(slotKey);
        pruned = true;
      }
    }
  }

  const hasCommittedTailReattachments =
    !isIncrementalTail &&
    scope !== undefined &&
    scope.tailReattachmentsByMsgIndex.size > 0;

  if (allImages.length === 0 && !hasCommittedTailReattachments) {
    if (pruned) {
      commitScope();
    }
    options.onStats?.({
      activeImageCount: 0,
      cacheHits: 0,
      cacheMisses: 0,
      negativeCacheHits: 0,
      failedCount: 0,
      omittedCount: 0,
      serializedImageBytes: 0,
    });
    return messages.map((message) => ({
      role: message.role,
      content: message.content,
    }));
  }

  let cacheHits = 0;
  let cacheMisses = 0;
  let negativeCacheHits = 0;
  let failedCount = 0;

  const recordDownloadResult = (result: ImageDownloadResult): void => {
    if (result.ok) {
      if (result.cacheStatus === "hit" || result.cacheStatus === "inflight") {
        cacheHits += 1;
      } else {
        cacheMisses += 1;
      }
      return;
    }
    failedCount += 1;
    if (result.cacheStatus === "negative_hit") {
      negativeCacheHits += 1;
    } else if (
      result.cacheStatus === "miss" ||
      result.cacheStatus === undefined
    ) {
      cacheMisses += 1;
    }
  };

  const downloadCache = new Map<string, Promise<ImageDownloadResult>>();
  const getDownload = (attachment: StoredAttachment) => {
    const existing = downloadCache.get(attachment.fileUniqueId);
    if (existing) {
      return existing;
    }
    const promise = options.downloader(attachment).then((result) => {
      recordDownloadResult(result);
      return result;
    });
    downloadCache.set(attachment.fileUniqueId, promise);
    return promise;
  };

  const concurrency = Math.max(
    1,
    Math.floor(
      options.maxConcurrentDownloads ?? DEFAULT_RESOLVE_MAX_CONCURRENT,
    ),
  );

  const resolvedOutcomes = new Map<
    string,
    | { included: true; dataUrl: string }
    | { included: false; placeholder: string }
  >();
  const tailReattachments = new Map<number, ResolvedTailReattachment[]>();
  const includedFileUniqueIds = new Set<string>();
  let usedImages = 0;
  let usedBytes = 0;

  const uncommittedRefs: ImagePartRef[] = [];

  // Phase 1: Replay committed prefix state (when scoped prefix cache is provided).
  if (scope) {
    if (isIncrementalTail) {
      for (const [slotKey, committed] of scope.slots.entries()) {
        if (currentSlotKeys.has(slotKey) || committed.status !== "included") {
          continue;
        }
        usedImages += 1;
        usedBytes += committed.byteLength;
        includedFileUniqueIds.add(committed.fileUniqueId);
      }
      for (const entries of scope.tailReattachmentsByMsgIndex.values()) {
        for (const entry of entries) {
          if (entry.status !== "included") {
            continue;
          }
          usedImages += 1;
          usedBytes += entry.byteLength ?? 0;
          includedFileUniqueIds.add(entry.attachment.fileUniqueId);
        }
      }
    }

    const committedIncludedToReplay: Array<{
      ref: ImagePartRef;
      committed: Extract<CommittedImageSlot, { status: "included" }>;
    }> = [];

    for (const ref of allImages) {
      const committed = scope.slots.get(ref.slotKey);
      if (!committed) {
        uncommittedRefs.push(ref);
        continue;
      }
      if (committed.status === "omitted") {
        resolvedOutcomes.set(ref.slotKey, {
          included: false,
          placeholder: "[image omitted]",
        });
      } else if (committed.status === "unavailable") {
        resolvedOutcomes.set(ref.slotKey, {
          included: false,
          placeholder: `[image unavailable: ${committed.reason}]`,
        });
      } else {
        committedIncludedToReplay.push({ ref, committed });
      }
    }

    for (let i = 0; i < committedIncludedToReplay.length; i += concurrency) {
      const batch = committedIncludedToReplay.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (item) => ({
          item,
          result: await getDownload(item.ref.attachment),
        })),
      );
      for (const { item, result } of results) {
        if (result.ok) {
          usedImages += 1;
          usedBytes += result.byteLength;
          includedFileUniqueIds.add(item.ref.attachment.fileUniqueId);
          resolvedOutcomes.set(item.ref.slotKey, {
            included: true,
            dataUrl: result.dataUrl,
          });
        } else {
          scope.slots.set(item.ref.slotKey, {
            status: "unavailable",
            reason: result.reason,
          });
          resolvedOutcomes.set(item.ref.slotKey, {
            included: false,
            placeholder: `[image unavailable: ${result.reason}]`,
          });
        }
      }
    }

    if (!isIncrementalTail) {
      for (const [msgIndex, entries] of scope.tailReattachmentsByMsgIndex) {
        if (
          msgIndex < 0 ||
          msgIndex >= messages.length ||
          messages[msgIndex]?.role !== "user"
        ) {
          continue;
        }
        const resolvedList: ResolvedTailReattachment[] = [];
        for (const entry of entries) {
          if (entry.status === "unavailable") {
            resolvedList.push({
              label: "[replied photo]",
              placeholder: `[image unavailable: ${entry.reason ?? "download failed"}]`,
            });
            continue;
          }
          const result = await getDownload(entry.attachment);
          if (result.ok) {
            usedImages += 1;
            usedBytes += result.byteLength;
            includedFileUniqueIds.add(entry.attachment.fileUniqueId);
            resolvedList.push({
              label: "[replied photo]",
              dataUrl: result.dataUrl,
            });
          } else {
            entry.status = "unavailable";
            entry.reason = result.reason;
            entry.byteLength = undefined;
            resolvedList.push({
              label: "[replied photo]",
              placeholder: `[image unavailable: ${result.reason}]`,
            });
          }
        }
        if (resolvedList.length > 0) {
          tailReattachments.set(msgIndex, resolvedList);
        }
      }
    }
  } else {
    uncommittedRefs.push(...allImages);
  }

  const earlierCommittedImages = usedImages;
  const maxTailBonus = Math.min(maxImages, 2);
  let usedTailBonus = isIncrementalTail
    ? 0
    : (tailReattachments.get(lastUserMsgIndex)?.length ?? 0);

  // Phase 2: Resolve uncommitted slots chronologically for earlier messages,
  // and pinned-first (chronological) for the tail user message.
  const earlierUncommitted: ImagePartRef[] = [];
  const tailUncommittedPinned: ImagePartRef[] = [];
  const tailUncommittedUnpinned: ImagePartRef[] = [];

  for (const ref of uncommittedRefs) {
    if (!isIncrementalTail && ref.msgIndex < lastUserMsgIndex) {
      earlierUncommitted.push(ref);
    } else if (ref.isPinned) {
      tailUncommittedPinned.push(ref);
    } else {
      tailUncommittedUnpinned.push(ref);
    }
  }

  const uncommittedQueue = [
    ...tailUncommittedPinned,
    ...earlierUncommitted,
    ...tailUncommittedUnpinned,
  ];

  let cursor = 0;
  if (maxTotalBytes > 0 && maxImages > 0) {
    while (
      cursor < uncommittedQueue.length &&
      usedImages < maxImages &&
      usedBytes < maxTotalBytes
    ) {
      const batchSize = Math.min(concurrency, maxImages - usedImages);
      const batch = uncommittedQueue.slice(cursor, cursor + batchSize);
      cursor += batch.length;

      const results = await Promise.all(
        batch.map(async (ref) => ({
          ref,
          result: await getDownload(ref.attachment),
        })),
      );

      for (const { ref, result } of results) {
        if (!result.ok) {
          resolvedOutcomes.set(ref.slotKey, {
            included: false,
            placeholder: `[image unavailable: ${result.reason}]`,
          });
          scope?.slots.set(ref.slotKey, {
            status: "unavailable",
            reason: result.reason,
          });
          continue;
        }

        if (
          usedImages >= maxImages ||
          usedBytes + result.byteLength > maxTotalBytes
        ) {
          resolvedOutcomes.set(ref.slotKey, {
            included: false,
            placeholder: "[image omitted]",
          });
          scope?.slots.set(ref.slotKey, { status: "omitted" });
          continue;
        }

        usedImages += 1;
        usedBytes += result.byteLength;
        includedFileUniqueIds.add(ref.attachment.fileUniqueId);
        resolvedOutcomes.set(ref.slotKey, {
          included: true,
          dataUrl: result.dataUrl,
        });
        scope?.slots.set(ref.slotKey, {
          status: "included",
          byteLength: result.byteLength,
          fileUniqueId: ref.attachment.fileUniqueId,
        });
      }
    }
  }

  if (
    earlierCommittedImages > 0 &&
    maxTotalBytes > 0 &&
    maxImages > 0 &&
    usedImages >= maxImages &&
    usedBytes < maxTotalBytes
  ) {
    while (
      cursor < tailUncommittedPinned.length &&
      usedTailBonus < maxTailBonus &&
      usedBytes < maxTotalBytes
    ) {
      const batchSize = Math.min(
        concurrency,
        maxTailBonus - usedTailBonus,
        tailUncommittedPinned.length - cursor,
      );
      const batch = uncommittedQueue.slice(cursor, cursor + batchSize);
      cursor += batch.length;

      const results = await Promise.all(
        batch.map(async (ref) => ({
          ref,
          result: await getDownload(ref.attachment),
        })),
      );

      for (const { ref, result } of results) {
        if (!result.ok) {
          resolvedOutcomes.set(ref.slotKey, {
            included: false,
            placeholder: `[image unavailable: ${result.reason}]`,
          });
          scope?.slots.set(ref.slotKey, {
            status: "unavailable",
            reason: result.reason,
          });
          continue;
        }

        if (
          usedTailBonus >= maxTailBonus ||
          usedBytes + result.byteLength > maxTotalBytes
        ) {
          resolvedOutcomes.set(ref.slotKey, {
            included: false,
            placeholder: "[image omitted]",
          });
          scope?.slots.set(ref.slotKey, { status: "omitted" });
          continue;
        }

        usedImages += 1;
        usedBytes += result.byteLength;
        usedTailBonus += 1;
        includedFileUniqueIds.add(ref.attachment.fileUniqueId);
        resolvedOutcomes.set(ref.slotKey, {
          included: true,
          dataUrl: result.dataUrl,
        });
        scope?.slots.set(ref.slotKey, {
          status: "included",
          byteLength: result.byteLength,
          fileUniqueId: ref.attachment.fileUniqueId,
        });
      }
    }
  }

  for (let i = cursor; i < uncommittedQueue.length; i += 1) {
    const ref = uncommittedQueue[i]!;
    resolvedOutcomes.set(ref.slotKey, {
      included: false,
      placeholder: "[image omitted]",
    });
    scope?.slots.set(ref.slotKey, { status: "omitted" });
  }

  // Phase 3: Re-attach reply-pinned earlier images that were not included at the tail message.
  if (
    !isIncrementalTail &&
    lastUserMsgIndex >= 0 &&
    maxImages > 0 &&
    maxTotalBytes > 0
  ) {
    const seenCandidateIds = new Set<string>();
    const candidates: ImagePartRef[] = [];

    for (const ref of allImages) {
      if (ref.msgIndex >= lastUserMsgIndex || !ref.isPinned) {
        continue;
      }
      if (resolvedOutcomes.get(ref.slotKey)?.included) {
        continue;
      }
      if (
        includedFileUniqueIds.has(ref.attachment.fileUniqueId) ||
        seenCandidateIds.has(ref.attachment.fileUniqueId)
      ) {
        continue;
      }
      seenCandidateIds.add(ref.attachment.fileUniqueId);
      candidates.push(ref);
    }

    for (const ref of candidates) {
      if (usedTailBonus >= maxTailBonus) {
        break;
      }
      const result = await getDownload(ref.attachment);
      if (result.ok && usedBytes + result.byteLength <= maxTotalBytes) {
        const list = tailReattachments.get(lastUserMsgIndex) ?? [];
        list.push({ label: "[replied photo]", dataUrl: result.dataUrl });
        tailReattachments.set(lastUserMsgIndex, list);

        usedImages += 1;
        usedBytes += result.byteLength;
        usedTailBonus += 1;
        includedFileUniqueIds.add(ref.attachment.fileUniqueId);

        if (scope) {
          const persisted =
            scope.tailReattachmentsByMsgIndex.get(lastUserMsgIndex) ?? [];
          persisted.push({
            attachment: ref.attachment,
            status: "included",
            byteLength: result.byteLength,
          });
          scope.tailReattachmentsByMsgIndex.set(lastUserMsgIndex, persisted);
        }
      }
    }
  }

  commitScope();

  // Phase 4: Assemble final AgentMessage[].
  const assembled = messages.map((message, msgIndex) => {
    const tailEntries = tailReattachments.get(msgIndex);
    const hasBaseParts =
      message.parts !== undefined && message.parts.length > 0;

    if (!hasBaseParts && (!tailEntries || tailEntries.length === 0)) {
      return {
        role: message.role,
        content: message.content,
      };
    }

    const parts: AgentContentPart[] = [];
    if (hasBaseParts) {
      for (const [partIndex, part] of message.parts!.entries()) {
        if (part.type === "text") {
          appendMergedTextPart(parts, part.text);
          continue;
        }

        const ref = refByPos.get(`${msgIndex}:${partIndex}`);
        const outcome = ref ? resolvedOutcomes.get(ref.slotKey) : undefined;
        if (outcome?.included) {
          parts.push({
            type: "image",
            imageUrl: outcome.dataUrl,
            detail: imageDetail,
          });
        } else {
          appendMergedTextPart(
            parts,
            outcome?.placeholder ?? "[image omitted]",
          );
        }
      }
    } else {
      appendMergedTextPart(parts, message.content);
    }

    if (tailEntries && tailEntries.length > 0) {
      for (const entry of tailEntries) {
        appendMergedTextPart(parts, entry.label);
        if ("dataUrl" in entry) {
          parts.push({
            type: "image",
            imageUrl: entry.dataUrl,
            detail: imageDetail,
          });
        } else {
          appendMergedTextPart(parts, entry.placeholder);
        }
      }
    }

    const hasRemainingImage = parts.some((part) => part.type === "image");
    if (!hasRemainingImage) {
      const mergedText = parts
        .filter(
          (part): part is { type: "text"; text: string } =>
            part.type === "text",
        )
        .map((part) => part.text)
        .join("\n");
      return {
        role: message.role,
        content: mergedText,
      };
    }

    return {
      role: message.role,
      content: parts,
    };
  });

  if (options.onStats) {
    let activeImageCount = 0;
    let serializedImageBytes = 0;
    for (const message of assembled) {
      if (!Array.isArray(message.content)) {
        continue;
      }
      for (const part of message.content) {
        if (part.type === "image") {
          activeImageCount += 1;
          serializedImageBytes += Buffer.byteLength(part.imageUrl, "utf8");
        }
      }
    }
    let omittedCount = 0;
    for (const outcome of resolvedOutcomes.values()) {
      if (!outcome.included && outcome.placeholder === "[image omitted]") {
        omittedCount += 1;
      }
    }
    options.onStats({
      activeImageCount,
      cacheHits,
      cacheMisses,
      negativeCacheHits,
      failedCount,
      omittedCount,
      serializedImageBytes,
    });
  }

  return assembled;
}

function appendMergedTextPart(parts: AgentContentPart[], text: string): void {
  const previous = parts.at(-1);
  if (previous?.type === "text") {
    previous.text = `${previous.text}\n${text}`;
  } else {
    parts.push({ type: "text", text });
  }
}
