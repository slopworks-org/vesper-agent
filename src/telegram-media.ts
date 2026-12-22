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
import type {
  AppendChatAttachmentInput,
  ImageAttachmentKind,
  PromptMessage,
  StoredAttachment,
} from "./thread-store.ts";

export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_IMAGES_PER_REQUEST = 10;
export const DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST = 12 * 1024 * 1024;
export const DEFAULT_MAX_PHOTO_DIMENSION = 1280;
export const DEFAULT_IMAGE_CACHE_MAX_ENTRIES = 50;
export const DEFAULT_IMAGE_CACHE_MAX_BYTES = 30 * 1024 * 1024;
export const TELEGRAM_STANDARD_API_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_TELEGRAM_API_ROOT = "https://api.telegram.org";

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

export interface TelegramImageDownloaderOptions {
  botApi: TelegramFileApi;
  token: string;
  apiRoot?: string | undefined;
  fetchImpl?: FetchLike | undefined;
  maxImageBytes?: number | (() => number) | undefined;
  timeoutMs?: number | undefined;
  cacheMaxEntries?: number | undefined;
  cacheMaxBytes?: number | undefined;
  maxConcurrentDownloads?: number | undefined;
}

type ImageDownloadResult =
  | {
      ok: true;
      dataUrl: string;
      mimeType: string;
      byteLength: number;
    }
  | {
      ok: false;
      reason: string;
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
}

interface CachedImageEntry {
  dataUrl: string;
  mimeType: string;
  byteLength: number;
  heapBytes: number;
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

/**
 * Creates a lazy Telegram file downloader with magic-byte verification,
 * streaming size limits, secret redaction, and bounded LRU caching.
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS;
  const cacheMaxEntries =
    options.cacheMaxEntries ?? DEFAULT_IMAGE_CACHE_MAX_ENTRIES;
  const cacheMaxBytes = options.cacheMaxBytes ?? DEFAULT_IMAGE_CACHE_MAX_BYTES;
  const semaphore = createSemaphore(
    options.maxConcurrentDownloads ?? DEFAULT_DOWNLOADER_MAX_CONCURRENT,
  );

  const cache = new Map<string, CachedImageEntry>();
  let cacheBytes = 0;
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
    if (cacheMaxEntries <= 0 || entry.heapBytes > cacheMaxBytes) {
      return;
    }

    const previous = cache.get(fileUniqueId);
    if (previous) {
      cacheBytes -= previous.heapBytes;
      cache.delete(fileUniqueId);
    }

    while (
      cache.size > 0 &&
      (cache.size >= cacheMaxEntries ||
        cacheBytes + entry.heapBytes > cacheMaxBytes)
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

    cache.set(fileUniqueId, entry);
    cacheBytes += entry.heapBytes;
  };

  const downloadUncached = async (
    attachment: Pick<StoredAttachment, "fileId" | "fileUniqueId" | "fileSize">,
  ): Promise<ImageDownloadResult> => {
    let filePath: string | undefined;
    let fileSize: number | undefined;
    try {
      const file = await options.botApi.getFile(attachment.fileId);
      filePath = file.file_path;
      fileSize = file.file_size;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error ?? "unknown");
      console.warn(
        `Failed to resolve Telegram file metadata (${attachment.fileUniqueId}): ${sanitizeSecret(message, options.token)}`,
      );
      return { ok: false, reason: "download failed" };
    }

    if (!filePath) {
      return { ok: false, reason: "missing file path" };
    }

    const maxImageBytes = getEffectiveMaxImageBytes();

    if (fileSize !== undefined && fileSize > maxImageBytes) {
      return { ok: false, reason: "file too large" };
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
      return { ok: false, reason: isTimeout ? "timeout" : "download failed" };
    }

    if (!response.ok) {
      await cancelResponseBodySafely(
        response,
        "Telegram error response",
        attachment.fileUniqueId,
        options.token,
      );
      return { ok: false, reason: `HTTP ${response.status}` };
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
        return { ok: false, reason: "file too large" };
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
          return streamed;
        }
        bytes = streamed.bytes;
      } else {
        const raw = new Uint8Array(await response.arrayBuffer());
        if (raw.byteLength > maxImageBytes) {
          return { ok: false, reason: "file too large" };
        }
        bytes = raw;
      }
    } catch (error) {
      const { isTimeout, message } = getErrorDetails(error);
      console.warn(
        `Failed to read Telegram image (${attachment.fileUniqueId}): ${sanitizeSecret(message, options.token)}`,
      );
      return { ok: false, reason: isTimeout ? "timeout" : "download failed" };
    }

    const mimeType = detectImageMimeType(bytes);
    if (!mimeType) {
      return { ok: false, reason: "unsupported format" };
    }

    const dataUrl = `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
    const entry: CachedImageEntry = {
      dataUrl,
      mimeType,
      byteLength: bytes.byteLength,
      heapBytes: dataUrl.length * 2,
    };
    putCached(attachment.fileUniqueId, entry);
    return {
      ok: true,
      dataUrl: entry.dataUrl,
      mimeType: entry.mimeType,
      byteLength: entry.byteLength,
    };
  };

  return async (attachment) => {
    const maxImageBytes = getEffectiveMaxImageBytes();
    const cached = getCached(attachment.fileUniqueId);
    if (cached && cached.byteLength <= maxImageBytes) {
      return {
        ok: true,
        dataUrl: cached.dataUrl,
        mimeType: cached.mimeType,
        byteLength: cached.byteLength,
      };
    }

    if (
      attachment.fileSize !== undefined &&
      attachment.fileSize > maxImageBytes
    ) {
      return { ok: false, reason: "file too large" };
    }

    const pending = inFlight.get(attachment.fileUniqueId);
    if (pending) {
      return pending;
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

interface ImagePartRef {
  key: string;
  msgIndex: number;
  partIndex: number;
  attachment: StoredAttachment;
  isPinned: boolean;
}

/**
 * Resolves stored prompt messages into multimodal `AgentMessage[]` while enforcing
 * per-request image count and byte caps, prioritizing pinned reply targets and newest images.
 */
export async function resolvePromptMessagesForAgent(
  messages: readonly PromptMessage[],
  options: ResolvePromptMessagesOptions,
): Promise<AgentMessage[]> {
  if (options.imagesEnabled === false) {
    return messages.map((message) => ({
      role: message.role,
      content: message.content,
    }));
  }

  const maxImages =
    options.maxImagesPerRequest ?? DEFAULT_MAX_IMAGES_PER_REQUEST;
  const maxTotalBytes =
    options.maxTotalImageBytesPerRequest ??
    DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST;
  const imageDetail: AgentImageDetail = options.imageDetail ?? "auto";

  const allImages: ImagePartRef[] = [];
  for (const [msgIndex, message] of messages.entries()) {
    if (!message.parts) {
      continue;
    }
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type !== "image") {
        continue;
      }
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
      allImages.push({
        key: `${msgIndex}:${partIndex}`,
        msgIndex,
        partIndex,
        attachment: part.attachment,
        isPinned,
      });
    }
  }

  if (allImages.length === 0) {
    return messages.map((message) => ({
      role: message.role,
      content: message.content,
    }));
  }

  // Select up to `maxImages`: pinned attachments first (newest first), then remaining newest first.
  const pinnedReversed = allImages.filter((ref) => ref.isPinned).toReversed();
  const unpinnedReversed = allImages
    .filter((ref) => !ref.isPinned)
    .toReversed();
  const priorityQueue: ImagePartRef[] = [];

  for (const ref of pinnedReversed) {
    if (priorityQueue.length >= maxImages) {
      break;
    }
    priorityQueue.push(ref);
  }
  for (const ref of unpinnedReversed) {
    if (priorityQueue.length >= maxImages) {
      break;
    }
    priorityQueue.push(ref);
  }

  const downloadCache = new Map<string, Promise<ImageDownloadResult>>();
  const getDownload = (attachment: StoredAttachment) => {
    const existing = downloadCache.get(attachment.fileUniqueId);
    if (existing) {
      return existing;
    }
    const promise = options.downloader(attachment);
    downloadCache.set(attachment.fileUniqueId, promise);
    return promise;
  };

  const resolvedOutcomes = new Map<
    string,
    | { included: true; dataUrl: string }
    | { included: false; placeholder: string }
  >();
  let usedBytes = 0;

  const concurrency = Math.max(
    1,
    Math.floor(
      options.maxConcurrentDownloads ?? DEFAULT_RESOLVE_MAX_CONCURRENT,
    ),
  );

  if (maxTotalBytes > 0) {
    for (let i = 0; i < priorityQueue.length; i += concurrency) {
      if (usedBytes >= maxTotalBytes) {
        break;
      }

      const batch = priorityQueue.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (ref) => ({
          ref,
          result: await getDownload(ref.attachment),
        })),
      );

      for (const { ref, result } of results) {
        if (!result.ok) {
          resolvedOutcomes.set(ref.key, {
            included: false,
            placeholder: `[image unavailable: ${result.reason}]`,
          });
          continue;
        }

        if (usedBytes + result.byteLength > maxTotalBytes) {
          resolvedOutcomes.set(ref.key, {
            included: false,
            placeholder: "[image omitted]",
          });
          continue;
        }

        usedBytes += result.byteLength;
        resolvedOutcomes.set(ref.key, {
          included: true,
          dataUrl: result.dataUrl,
        });
      }
    }
  }

  return messages.map((message, msgIndex) => {
    if (!message.parts || message.parts.length === 0) {
      return {
        role: message.role,
        content: message.content,
      };
    }

    const parts: AgentContentPart[] = [];
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type === "text") {
        appendMergedTextPart(parts, part.text);
        continue;
      }

      const outcome = resolvedOutcomes.get(`${msgIndex}:${partIndex}`);
      if (outcome?.included) {
        parts.push({
          type: "image",
          imageUrl: outcome.dataUrl,
          detail: imageDetail,
        });
      } else {
        appendMergedTextPart(parts, outcome?.placeholder ?? "[image omitted]");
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
}

function appendMergedTextPart(parts: AgentContentPart[], text: string): void {
  const previous = parts.at(-1);
  if (previous?.type === "text") {
    previous.text = `${previous.text}\n${text}`;
  } else {
    parts.push({ type: "text", text });
  }
}
