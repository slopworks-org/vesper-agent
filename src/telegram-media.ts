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

function pickPhoto(
  photos: readonly PhotoSize[],
  preferLarger: boolean,
): PhotoSize {
  return photos.reduce((best, candidate) => {
    const cmp = comparePhotoSizes(candidate, best);
    return (preferLarger ? cmp >= 0 : cmp < 0) ? candidate : best;
  });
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
  const fitsBytes = photos.filter(
    (p) => p.file_size === undefined || p.file_size <= maxBytes,
  );
  const fitsBoth = fitsBytes.filter(
    (p) => Math.max(p.width, p.height) <= maxDimension,
  );
  if (fitsBoth.length > 0) {
    return pickPhoto(fitsBoth, true);
  }
  return pickPhoto(fitsBytes.length > 0 ? fitsBytes : photos, false);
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

    if (
      classification.kind === "supported_image" &&
      (document.file_size === undefined || document.file_size <= maxBytes)
    ) {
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
    } else if (
      classification.kind === "supported_image" ||
      classification.kind === "unsupported_image"
    ) {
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
      } else if (classification.kind === "supported_image") {
        placeholders.push(
          fileName ? `[image too large: ${fileName}]` : "[image too large]",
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
    const nonImageLabel = source.video
      ? "[video]"
      : source.animation
        ? "[GIF]"
        : source.audio
          ? "[audio]"
          : source.voice
            ? "[voice message]"
            : source.video_note
              ? "[video note]"
              : source.sticker
                ? "[sticker]"
                : undefined;
    if (nonImageLabel) {
      placeholders.push(nonImageLabel);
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

function hasMagicBytes(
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

/**
 * Identifies JPEG, PNG, GIF, and WebP payloads by magic bytes rather than declared headers.
 */
export function detectImageMimeType(bytes: Uint8Array): string | null {
  if (hasMagicBytes(bytes, 0, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (
    hasMagicBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 6 &&
    hasMagicBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38]) &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    hasMagicBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    hasMagicBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])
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

export function getTelegramErrorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  for (const key of ["error_code", "status", "statusCode"] as const) {
    if (typeof record[key] === "number") {
      return record[key];
    }
  }
  return undefined;
}

function touchLruEntry<K, V>(map: Map<K, V>, key: K): V | undefined {
  const existing = map.get(key);
  if (existing === undefined) {
    return undefined;
  }
  map.delete(key);
  map.set(key, existing);
  return existing;
}

function evictOldestLruEntry<K, V>(map: Map<K, V>): V | undefined {
  const oldestKey = map.keys().next().value;
  if (oldestKey === undefined) {
    return undefined;
  }
  const oldest = map.get(oldestKey);
  map.delete(oldestKey);
  return oldest;
}

function evictLruEntries<K, V>(map: Map<K, V>, maxEntries: number): void {
  const limit = Math.max(0, maxEntries);
  while (map.size > limit) {
    if (evictOldestLruEntry(map) === undefined) {
      break;
    }
  }
}

function resolveNumberOption(
  option: number | (() => number) | undefined,
  fallback: number,
): number {
  return typeof option === "function" ? option() : (option ?? fallback);
}

function getPositiveLimit(
  option: number | (() => number) | undefined,
  fallback: number,
  floor = false,
): number {
  const raw = resolveNumberOption(option, fallback);
  return Number.isFinite(raw) && raw > 0 ? (floor ? Math.floor(raw) : raw) : 0;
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
  const getEffectiveMaxImageBytes = (): number => {
    const configured = resolveNumberOption(
      options.maxImageBytes,
      DEFAULT_MAX_IMAGE_BYTES,
    );
    return isStandardTelegramApi
      ? Math.min(configured, TELEGRAM_STANDARD_API_MAX_FILE_BYTES)
      : configured;
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS;
  const getCacheMaxEntries = (): number =>
    options.cacheMaxEntries ??
    Math.max(
      DEFAULT_IMAGE_CACHE_MAX_ENTRIES,
      getPositiveLimit(
        options.maxImagesPerRequest,
        DEFAULT_MAX_IMAGES_PER_REQUEST,
        true,
      ) * 4,
    );
  const getCacheMaxBytes = (): number =>
    options.cacheMaxBytes ??
    Math.min(
      MAX_AUTO_IMAGE_CACHE_BYTES,
      Math.max(
        DEFAULT_IMAGE_CACHE_MAX_BYTES,
        estimateImageDataUrlHeapBytes(
          getPositiveLimit(
            options.maxTotalImageBytesPerRequest,
            DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST,
          ),
        ) * 2,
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

  const putCached = (fileUniqueId: string, entry: CachedImageEntry): void => {
    const cacheMaxEntries = getCacheMaxEntries();
    const cacheMaxBytes = getCacheMaxBytes();

    const evictToFit = (incomingBytes: number, reserveSlot: boolean): void => {
      const entryLimit = Math.max(
        0,
        reserveSlot ? cacheMaxEntries - 1 : cacheMaxEntries,
      );
      while (
        cache.size > 0 &&
        (cache.size > entryLimit || cacheBytes + incomingBytes > cacheMaxBytes)
      ) {
        const evicted = evictOldestLruEntry(cache);
        if (!evicted) {
          break;
        }
        cacheBytes -= evicted.heapBytes;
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
    touchLruEntry(negativeCache, fileUniqueId);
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
        evictLruEntries(negativeCache, negativeCacheMaxEntries - 1);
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

  const putTooLarge = (
    fileUniqueId: string,
    maxImageBytes: number,
    knownFileSize?: number,
    observedMaxImageBytes?: number,
  ): Extract<ImageDownloadResult, { ok: false }> => {
    const resolvedObservedMax =
      observedMaxImageBytes ??
      (isStandardTelegramApi &&
      knownFileSize !== undefined &&
      knownFileSize > TELEGRAM_STANDARD_API_MAX_FILE_BYTES
        ? Number.POSITIVE_INFINITY
        : maxImageBytes);
    return putNegativeCached(fileUniqueId, {
      kind: "too_large",
      reason: "file too large",
      observedMaxImageBytes: resolvedObservedMax,
      ...(knownFileSize !== undefined ? { knownFileSize } : {}),
    });
  };

  const putTransientIoError = (
    fileUniqueId: string,
    action: string,
    error: unknown,
  ): Extract<ImageDownloadResult, { ok: false }> => {
    const { isTimeout, message } = getErrorDetails(error);
    console.warn(
      `Failed to ${action} (${fileUniqueId}): ${sanitizeSecret(message, options.token)}`,
    );
    return putNegativeCached(fileUniqueId, {
      kind: "transient",
      reason: isTimeout ? "timeout" : "download failed",
    });
  };

  const downloadUncached = async (
    attachment: Pick<StoredAttachment, "fileId" | "fileUniqueId" | "fileSize">,
  ): Promise<ImageDownloadResult> => {
    const maxImageBytes = getEffectiveMaxImageBytes();
    const fail = (kind: ImageDownloadErrorKind, reason: string) =>
      putNegativeCached(attachment.fileUniqueId, { kind, reason });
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
        return putTooLarge(
          attachment.fileUniqueId,
          maxImageBytes,
          attachment.fileSize,
          Number.POSITIVE_INFINITY,
        );
      }
      return fail(
        errorCode === 400 || errorCode === 404 ? "permanent" : "transient",
        "download failed",
      );
    }

    if (!filePath) {
      return fail("permanent", "missing file path");
    }
    if (fileSize !== undefined && fileSize > maxImageBytes) {
      return putTooLarge(attachment.fileUniqueId, maxImageBytes, fileSize);
    }

    const downloadUrl = `${baseApiRoot}/file/bot${options.token}/${filePath.replace(/^\/+/, "")}`;
    let response: Response;
    try {
      response = await fetchImpl(downloadUrl, {
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return putTransientIoError(
        attachment.fileUniqueId,
        "fetch Telegram image",
        error,
      );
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
      return fail(
        permanentStatus ? "permanent" : "transient",
        `HTTP ${response.status}`,
      );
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
        return putTooLarge(
          attachment.fileUniqueId,
          maxImageBytes,
          contentLength,
        );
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
          return putTooLarge(
            attachment.fileUniqueId,
            maxImageBytes,
            undefined,
            maxImageBytes,
          );
        }
        bytes = streamed.bytes;
      } else {
        const raw = new Uint8Array(await response.arrayBuffer());
        if (raw.byteLength > maxImageBytes) {
          return putTooLarge(
            attachment.fileUniqueId,
            maxImageBytes,
            raw.byteLength,
          );
        }
        bytes = raw;
      }
    } catch (error) {
      return putTransientIoError(
        attachment.fileUniqueId,
        "read Telegram image",
        error,
      );
    }

    const mimeType = detectImageMimeType(bytes);
    if (!mimeType) {
      return fail("permanent", "unsupported format");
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
    const cached = touchLruEntry(cache, attachment.fileUniqueId);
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
      return putTooLarge(
        attachment.fileUniqueId,
        maxImageBytes,
        attachment.fileSize,
      );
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
  return {
    slots: new Map(
      Array.from(scope.slots, ([key, slot]) => [key, { ...slot }]),
    ),
    tailReattachmentsByMsgIndex: new Map(
      Array.from(scope.tailReattachmentsByMsgIndex, ([idx, entries]) => [
        idx,
        entries.map((entry) => ({ ...entry })),
      ]),
    ),
  };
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

  getScope(scopeKey: string): ImagePromptPrefixScope | undefined {
    return touchLruEntry(this.scopes, scopeKey);
  }

  snapshotScope(scopeKey: string): ImagePromptPrefixScope | undefined {
    const existing = this.scopes.get(scopeKey);
    return existing ? cloneImagePromptPrefixScope(existing) : undefined;
  }

  cloneOrCreateScope(scopeKey: string): ImagePromptPrefixScope {
    const existing = this.scopes.get(scopeKey);
    return existing
      ? cloneImagePromptPrefixScope(existing)
      : { slots: new Map(), tailReattachmentsByMsgIndex: new Map() };
  }

  setScope(scopeKey: string, scope: ImagePromptPrefixScope): void {
    if (this.scopes.has(scopeKey)) {
      this.scopes.delete(scopeKey);
    } else {
      evictLruEntries(this.scopes, this.maxScopes - 1);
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
  const toTextOnlyMessages = (): AgentMessage[] =>
    messages.map(({ role, content }) => ({ role, content }));

  const emitZeroStats = (omittedCount: number): void => {
    options.onStats?.({
      activeImageCount: 0,
      cacheHits: 0,
      cacheMisses: 0,
      negativeCacheHits: 0,
      failedCount: 0,
      omittedCount,
      serializedImageBytes: 0,
    });
  };

  if (options.imagesEnabled === false) {
    if (options.onStats) {
      let omittedCount = 0;
      for (const message of messages) {
        for (const part of message.parts ?? []) {
          if (part.type === "image") {
            omittedCount += 1;
          }
        }
      }
      emitZeroStats(omittedCount);
    }
    return toTextOnlyMessages();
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
  const { prefixCache, prefixScopeKey } = options;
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

  const pinnedMessageIds = new Set<number>(options.pinnedTelegramMessageIds);
  if (options.pinnedTelegramMessageId !== undefined) {
    pinnedMessageIds.add(options.pinnedTelegramMessageId);
  }
  const pinnedEventSeqs = new Set<number>(options.pinnedEventSeqs);
  if (options.pinnedEventSeq !== undefined) {
    pinnedEventSeqs.add(options.pinnedEventSeq);
  }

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
      const { attachment } = part;
      const baseKey = `${attachment.id}:${attachment.eventSeq}:${attachment.fileUniqueId}`;
      const occurrence = slotOccurrences.get(baseKey) ?? 0;
      slotOccurrences.set(baseKey, occurrence + 1);
      const slotKey = `${baseKey}:${occurrence}`;
      currentSlotKeys.add(slotKey);

      const isPinned =
        pinnedEventSeqs.has(attachment.eventSeq) ||
        (attachment.telegramMessageId !== undefined &&
          pinnedMessageIds.has(attachment.telegramMessageId)) ||
        (attachment.sourceRole !== "external_reply" &&
          attachment.originTelegramMessageId !== undefined &&
          pinnedMessageIds.has(attachment.originTelegramMessageId));

      const ref: ImagePartRef = {
        slotKey,
        msgIndex,
        partIndex,
        attachment,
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
    emitZeroStats(0);
    return toTextOnlyMessages();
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

  const trackIncluded = (fileUniqueId: string, byteLength: number): void => {
    usedImages += 1;
    usedBytes += byteLength;
    includedFileUniqueIds.add(fileUniqueId);
  };

  const markOmitted = (slotKey: string): void => {
    resolvedOutcomes.set(slotKey, {
      included: false,
      placeholder: "[image omitted]",
    });
    scope?.slots.set(slotKey, { status: "omitted" });
  };

  const markUnavailable = (slotKey: string, reason: string): void => {
    resolvedOutcomes.set(slotKey, {
      included: false,
      placeholder: `[image unavailable: ${reason}]`,
    });
    scope?.slots.set(slotKey, { status: "unavailable", reason });
  };

  const markIncluded = (
    ref: ImagePartRef,
    result: Extract<ImageDownloadResult, { ok: true }>,
  ): void => {
    trackIncluded(ref.attachment.fileUniqueId, result.byteLength);
    resolvedOutcomes.set(ref.slotKey, {
      included: true,
      dataUrl: result.dataUrl,
    });
    scope?.slots.set(ref.slotKey, {
      status: "included",
      byteLength: result.byteLength,
      fileUniqueId: ref.attachment.fileUniqueId,
    });
  };

  const uncommittedRefs: ImagePartRef[] = [];

  // Phase 1: Replay committed prefix state (when scoped prefix cache is provided).
  if (scope) {
    if (isIncrementalTail) {
      for (const [slotKey, committed] of scope.slots.entries()) {
        if (!currentSlotKeys.has(slotKey) && committed.status === "included") {
          trackIncluded(committed.fileUniqueId, committed.byteLength);
        }
      }
      for (const entries of scope.tailReattachmentsByMsgIndex.values()) {
        for (const entry of entries) {
          if (entry.status === "included") {
            trackIncluded(entry.attachment.fileUniqueId, entry.byteLength ?? 0);
          }
        }
      }
    }

    const committedIncludedToReplay: ImagePartRef[] = [];
    for (const ref of allImages) {
      const committed = scope.slots.get(ref.slotKey);
      if (!committed) {
        uncommittedRefs.push(ref);
      } else if (committed.status === "omitted") {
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
        committedIncludedToReplay.push(ref);
      }
    }

    for (let i = 0; i < committedIncludedToReplay.length; i += concurrency) {
      const batch = committedIncludedToReplay.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (ref) => ({
          ref,
          result: await getDownload(ref.attachment),
        })),
      );
      for (const { ref, result } of results) {
        if (result.ok) {
          trackIncluded(ref.attachment.fileUniqueId, result.byteLength);
          resolvedOutcomes.set(ref.slotKey, {
            included: true,
            dataUrl: result.dataUrl,
          });
        } else {
          markUnavailable(ref.slotKey, result.reason);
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
            trackIncluded(entry.attachment.fileUniqueId, result.byteLength);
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
  const hasByteBudget = (): boolean => usedBytes < maxTotalBytes;
  const resolveBatchLoop = async (
    limitCursor: number,
    getRemainingSlots: () => number,
    onIncluded?: () => void,
  ): Promise<void> => {
    while (cursor < limitCursor && getRemainingSlots() > 0 && hasByteBudget()) {
      const batchSize = Math.min(
        concurrency,
        getRemainingSlots(),
        limitCursor - cursor,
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
          markUnavailable(ref.slotKey, result.reason);
          continue;
        }
        if (
          getRemainingSlots() <= 0 ||
          usedBytes + result.byteLength > maxTotalBytes
        ) {
          markOmitted(ref.slotKey);
          continue;
        }
        markIncluded(ref, result);
        onIncluded?.();
      }
    }
  };

  if (maxTotalBytes > 0 && maxImages > 0) {
    await resolveBatchLoop(
      uncommittedQueue.length,
      () => maxImages - usedImages,
    );
    if (earlierCommittedImages > 0 && usedImages >= maxImages) {
      await resolveBatchLoop(
        tailUncommittedPinned.length,
        () => maxTailBonus - usedTailBonus,
        () => {
          usedTailBonus += 1;
        },
      );
    }
  }

  for (let i = cursor; i < uncommittedQueue.length; i += 1) {
    markOmitted(uncommittedQueue[i]!.slotKey);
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

        trackIncluded(ref.attachment.fileUniqueId, result.byteLength);
        usedTailBonus += 1;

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
