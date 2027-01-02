import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SYNTHETIC_TELEGRAM_SENDER_IDS } from "./access-control.ts";
import {
  sanitizeSectionContent,
  sanitizeVoiceTranscript,
} from "./prompt-sanitize.ts";
import {
  clampInt,
  configureSqliteConnection,
  ensureColumns,
  groupBy,
  normalizeOptionalText,
  runReadTransaction,
  runWriteTransaction,
} from "./sqlite-helpers.ts";

export const DEFAULT_DATABASE_PATH = "./data/vesper.sqlite";
export const DEFAULT_MAX_CONTEXT_CHARS = 120_000;
export const DEFAULT_MAX_RECENT_SUMMARIES = 4;
export const DEFAULT_MAX_ACTIVE_IMAGES = 6;
export const VOICE_CAPTION_SKIP_REASON = "from_caption";
const DEFAULT_IMAGE_CONTEXT_CHAR_WEIGHT = 4_000;

type ChatEventKind = "message" | "edit" | "assistant";
type ChatEventRole = "user" | "assistant";
type CompactionTier = 1 | 2;
export type ImageAttachmentKind =
  "photo" | "document" | "document_thumbnail" | "sticker";
export type AttachmentSourceRole = "primary" | "reply" | "external_reply";
type VoiceTranscriptStatus =
  "pending" | "done" | "skipped" | "failed_permanent" | "failed_transient";

export interface ChatThreadStoreOptions {
  maxContextChars?: number | undefined;
  retainContextChars?: number | undefined;
  maxSummaryChars?: number | undefined;
  maxRecentSummaries?: number | undefined;
  maxActiveImages?: number | undefined;
  imageContextCharWeight?: number | undefined;
  getBudgets?: (() => Omit<ChatThreadStoreOptions, "getBudgets">) | undefined;
}

export interface StoreStats {
  threadCount: number;
  eventCount: number;
  attachmentCount: number;
  activeCompactionCount: number;
}

type GuestThreadScope = "dm" | "group";

interface ParsedThreadKey {
  chatId: number;
  topicId: number | null;
  isGuest: boolean;
  guestScope: GuestThreadScope | null;
  participantIds: [number, number] | null;
}

export interface ThreadSummary {
  threadKey: string;
  chatId: number;
  topicId: number | null;
  isGuest: boolean;
  guestScope: GuestThreadScope | null;
  chatTitle: string | null;
  epoch: number;
  startSeq: number;
  updatedAt: number;
  totalEvents: number;
  activeEvents: number;
  activeChars: number;
  maxContextChars: number;
  contextUsagePercent: number;
  activeImages: number;
  hasArchive: boolean;
  activeEpisodeCount: number;
}

interface ThreadRecentEvent {
  seq: number;
  kind: ChatEventKind;
  role: ChatEventRole;
  senderName: string | null;
  content: string;
  attachmentCount: number;
  createdAt: number;
}

export interface StoredProactiveWindowEvent {
  seq: number;
  kind: ChatEventKind;
  role: ChatEventRole;
  content: string;
  telegramMessageId: number | null;
  replyToMessageId: number | null;
  senderId: number | null;
  senderName: string | null;
  createdAt: number;
  primaryAttachmentKind: ImageAttachmentKind | null;
  hasPrimaryVoice: boolean;
  primaryVoiceFileUniqueId: string | null;
  primaryVoiceTranscript: string | null;
}

export interface ThreadDetail extends ThreadSummary {
  activeArchive: StoredCompaction | null;
  activeEpisodes: StoredCompaction[];
  recentEvents: ThreadRecentEvent[];
}

export interface ClearThreadResult {
  cleared: boolean;
  epoch: number;
}

export interface KnownUserSummary {
  userId: number;
  senderName: string | null;
  lastSeenAt: number;
}

export interface AppendChatAttachmentInput {
  kind: ImageAttachmentKind;
  fileId: string;
  fileUniqueId: string;
  mimeType?: string | undefined;
  fileName?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  fileSize?: number | undefined;
  hasSpoiler?: boolean | undefined;
  mediaGroupId?: string | undefined;
  originTelegramMessageId?: number | null | undefined;
  sourceRole?: AttachmentSourceRole | null | undefined;
}

export interface AppendChatVoiceInput {
  fileId: string;
  fileUniqueId: string;
  duration: number;
  fileSize?: number | undefined;
  mimeType?: string | undefined;
  originTelegramMessageId?: number | null | undefined;
  sourceRole?: AttachmentSourceRole | undefined;
  transcriptText?: string | null | undefined;
  transcriptStatus?: VoiceTranscriptStatus | undefined;
  transcriptError?: string | null | undefined;
  transcriptAttempts?: number | undefined;
  prefixRenderedLine?: string | null | undefined;
  prefixRenderedEpoch?: number | null | undefined;
}

export interface AppendChatEventInput {
  threadKey: string;
  kind: ChatEventKind;
  role: ChatEventRole;
  content: string;
  telegramMessageId?: number | undefined;
  replyToMessageId?: number | undefined;
  senderId?: number | undefined;
  senderName?: string | undefined;
  chatTitle?: string | undefined;
  createdAt?: number | undefined;
  isTrigger?: boolean | undefined;
  triggerGroup?: string | undefined;
  attachments?: readonly AppendChatAttachmentInput[] | undefined;
  supersedePriorMessageAttachments?: boolean | undefined;
  voices?: readonly AppendChatVoiceInput[] | undefined;
  supersedePriorMessageVoices?: boolean | undefined;
}

export interface AppendChatEventResult {
  inserted: boolean;
  seq: number | null;
}

export interface StoredVoice {
  id: number;
  eventSeq: number;
  threadKey: string;
  telegramMessageId?: number | undefined;
  eventCreatedAt: number;
  fileId: string;
  fileUniqueId: string;
  duration: number;
  fileSize?: number | undefined;
  mimeType?: string | undefined;
  originTelegramMessageId?: number | undefined;
  sourceRole: AttachmentSourceRole;
  supersededBySeq?: number | undefined;
  transcriptText: string | null;
  transcriptStatus: VoiceTranscriptStatus;
  transcriptError: string | null;
  transcriptAttempts: number;
  prefixRenderedLine?: string | null | undefined;
  prefixRenderedEpoch?: number | null | undefined;
  createdAt: number;
  updatedAt: number;
}

export interface UpdateVoiceTranscriptionInput {
  transcriptStatus: VoiceTranscriptStatus;
  transcriptText?: string | null | undefined;
  transcriptError?: string | null | undefined;
  incrementAttempts?: boolean | undefined;
  transcriptAttempts?: number | undefined;
  updatedAt?: number | undefined;
  preserveRenderedPrefixForEpoch?: number | undefined;
}

export interface StoredAttachment {
  id: number;
  eventSeq: number;
  telegramMessageId?: number | undefined;
  originTelegramMessageId?: number | undefined;
  sourceRole?: AttachmentSourceRole | undefined;
  kind: ImageAttachmentKind;
  fileId: string;
  fileUniqueId: string;
  mimeType?: string | undefined;
  fileName?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  fileSize?: number | undefined;
  hasSpoiler: boolean;
  mediaGroupId?: string | undefined;
}

type PromptMessagePart =
  | { type: "text"; text: string }
  | { type: "image"; attachment: StoredAttachment };

export interface PromptMessage {
  role: ChatEventRole;
  content: string;
  parts?: PromptMessagePart[] | undefined;
}

export interface PromptSnapshot {
  threadKey: string;
  epoch: number;
  messages: PromptMessage[];
}

interface StoredCompaction {
  id: number;
  tier: CompactionTier;
  seqFrom: number;
  seqTo: number;
  content: string;
  createdEpoch: number;
}

export interface CompactionEvent {
  seq: number;
  role: ChatEventRole;
  content: string;
}

export interface CompactionPlan {
  threadKey: string;
  expectedEpoch: number;
  expectedStartSeq: number;
  nextStartSeq: number;
  evictedEvents: CompactionEvent[];
  activeArchive: StoredCompaction | null;
  activeEpisodes: StoredCompaction[];
  budgets: {
    maxContextChars: number;
    retainContextChars: number;
    maxSummaryChars: number;
    maxRecentSummaries: number;
  };
}

export interface PlanCompactionOptions {
  thresholdRatio?: number | undefined;
  upToSeq?: number | undefined;
}

interface CompactionSummaryInsert {
  tier: CompactionTier;
  seqFrom: number;
  seqTo: number;
  content: string;
}

export interface CompactionCommit {
  threadKey: string;
  expectedEpoch: number;
  expectedStartSeq: number;
  nextStartSeq: number;
  supersedeIds: number[];
  insertSummaries: CompactionSummaryInsert[];
}

export interface CompactionCommitResult {
  committed: boolean;
  epoch: number;
}

interface ThreadRow {
  epoch: number;
  start_seq: number;
}

interface ThreadListRow extends ThreadRow {
  thread_key: string;
  updated_at: number;
  chat_title: string | null;
}

interface RecentEventRow {
  seq: number;
  kind: ChatEventKind;
  role: ChatEventRole;
  sender_name: string | null;
  content: string;
  created_at: number;
  attachment_count: number;
}

interface RecentWindowEventRow {
  seq: number;
  kind: ChatEventKind;
  role: ChatEventRole;
  content: string;
  telegram_message_id: number | null;
  reply_to_message_id: number | null;
  sender_id: number | null;
  sender_name: string | null;
  created_at: number;
  primary_attachment_kind: ImageAttachmentKind | null;
  has_primary_voice: number | null;
  primary_voice_file_unique_id: string | null;
  primary_voice_transcript: string | null;
}

interface KnownUserRow {
  user_id: number;
  sender_name: string | null;
  last_seen_at: number;
}

interface EventRow {
  seq: number;
  role: ChatEventRole;
  content: string;
  is_trigger: number;
  trigger_group: string | null;
}

interface ThreadEventRow extends EventRow {
  thread_key: string;
}

interface AttachmentRow {
  id: number;
  event_seq: number;
  telegram_message_id: number | null;
  origin_telegram_message_id: number | null;
  source_role: AttachmentSourceRole | null;
  kind: ImageAttachmentKind;
  file_id: string;
  file_unique_id: string;
  mime_type: string | null;
  file_name: string | null;
  width: number | null;
  height: number | null;
  file_size: number | null;
  has_spoiler: number;
  media_group_id: string | null;
}

interface ThreadAttachmentRow extends AttachmentRow {
  thread_key: string;
}

interface VoiceRow {
  id: number;
  event_seq: number;
  thread_key: string;
  telegram_message_id: number | null;
  event_created_at: number;
  file_id: string;
  file_unique_id: string;
  duration: number;
  file_size: number | null;
  mime_type: string | null;
  origin_telegram_message_id: number | null;
  source_role: AttachmentSourceRole;
  superseded_by_seq: number | null;
  transcript_text: string | null;
  transcript_status: VoiceTranscriptStatus;
  transcript_error: string | null;
  transcript_attempts: number;
  prefix_rendered_line: string | null;
  prefix_rendered_epoch: number | null;
  created_at: number;
  updated_at: number;
}

interface CompactionRow {
  id: number;
  tier: CompactionTier;
  seq_from: number;
  seq_to: number;
  content: string;
  created_epoch: number;
}

interface ThreadCompactionRow extends CompactionRow {
  thread_key: string;
}

interface ResolvedStoreBudgets {
  maxContextChars: number;
  retainContextChars: number;
  maxSummaryChars: number;
  maxRecentSummaries: number;
  maxActiveImages: number;
  effectiveImageWeight: number;
  memoryOverheadChars: number;
}

type InsertEventParams = [
  string,
  ChatEventKind,
  ChatEventRole,
  string,
  number | null,
  number | null,
  number | null,
  string | null,
  number,
  number,
  string | null,
];
type InsertAttachmentParams = [
  number,
  number,
  ImageAttachmentKind,
  string,
  string,
  string | null,
  string | null,
  number | null,
  number | null,
  number | null,
  number,
  string | null,
  number | null,
  AttachmentSourceRole | null,
];
type InsertVoiceParams = [
  number,
  string,
  string,
  string,
  number,
  number | null,
  string | null,
  number | null,
  AttachmentSourceRole,
  string | null,
  VoiceTranscriptStatus,
  string | null,
  number,
  string | null,
  number | null,
  number,
];
type SupersedeMediaParams = [
  number,
  number | null,
  number,
  string,
  number,
  number,
];
type UpdateVoiceParams = [
  VoiceTranscriptStatus,
  string | null,
  string | null,
  number | null,
  number,
  number,
  number | null,
  string | null,
  number,
];

const ATTACHMENT_SELECT = `
  SELECT
    a.id, a.event_seq, e.telegram_message_id, a.origin_telegram_message_id,
    a.source_role, a.kind, a.file_id, a.file_unique_id, a.mime_type,
    a.file_name, a.width, a.height, a.file_size, a.has_spoiler, a.media_group_id
  FROM chat_event_attachments a
  INNER JOIN chat_events e ON e.seq = a.event_seq`;

const VOICE_SELECT = `
  SELECT
    v.id, v.event_seq, v.thread_key, e.telegram_message_id,
    e.created_at AS event_created_at, v.file_id, v.file_unique_id, v.duration,
    v.file_size, v.mime_type, v.origin_telegram_message_id, v.source_role,
    v.superseded_by_seq, v.transcript_text, v.transcript_status,
    v.transcript_error, v.transcript_attempts, v.prefix_rendered_line,
    v.prefix_rendered_epoch, v.created_at, v.updated_at
  FROM chat_event_voices v
  INNER JOIN chat_events e ON e.seq = v.event_seq`;

function resolveStoreBudgets(
  options: Omit<ChatThreadStoreOptions, "getBudgets">,
): ResolvedStoreBudgets {
  const maxContextChars = options.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS;
  const retainContextChars =
    options.retainContextChars ?? Math.floor(maxContextChars * 0.5);
  const maxRecentSummaries =
    options.maxRecentSummaries ?? DEFAULT_MAX_RECENT_SUMMARIES;
  const maxActiveImages = options.maxActiveImages ?? DEFAULT_MAX_ACTIVE_IMAGES;
  const imageContextCharWeight = options.imageContextCharWeight;

  if (!Number.isFinite(maxContextChars) || maxContextChars <= 0) {
    throw new Error("maxContextChars must be a positive number.");
  }
  if (!Number.isFinite(retainContextChars) || retainContextChars < 0) {
    throw new Error("retainContextChars must be non-negative.");
  }
  if (!Number.isInteger(maxRecentSummaries) || maxRecentSummaries < 1) {
    throw new Error("maxRecentSummaries must be an integer >= 1.");
  }
  if (!Number.isInteger(maxActiveImages) || maxActiveImages < 1) {
    throw new Error("maxActiveImages must be an integer >= 1.");
  }
  if (
    imageContextCharWeight !== undefined &&
    (!Number.isFinite(imageContextCharWeight) || imageContextCharWeight < 0)
  ) {
    throw new Error("imageContextCharWeight must be non-negative.");
  }

  const effectiveImageWeight =
    imageContextCharWeight ??
    Math.min(
      DEFAULT_IMAGE_CONTEXT_CHAR_WEIGHT,
      Math.max(
        1,
        Math.floor(retainContextChars / Math.max(2, maxActiveImages)),
      ),
    );
  const memoryOverheadChars =
    computeMaxMemoryFormattingOverhead(maxRecentSummaries);
  const requestedMaxSummaryChars =
    options.maxSummaryChars ??
    Math.max(
      0,
      Math.min(
        Math.floor(maxContextChars * 0.25),
        maxContextChars - retainContextChars - memoryOverheadChars,
      ),
    );
  if (
    !Number.isFinite(requestedMaxSummaryChars) ||
    requestedMaxSummaryChars < 0
  ) {
    throw new Error("maxSummaryChars must be non-negative.");
  }

  // Ensure effective summary budget + formatting overhead always leaves room in maxContextChars.
  const maxSummaryChars =
    requestedMaxSummaryChars === 0 || maxContextChars <= memoryOverheadChars
      ? 0
      : Math.min(
          requestedMaxSummaryChars,
          Math.max(0, maxContextChars - memoryOverheadChars - 1),
        );

  return {
    maxContextChars,
    retainContextChars,
    maxSummaryChars,
    maxRecentSummaries,
    maxActiveImages,
    effectiveImageWeight,
    memoryOverheadChars,
  };
}

const GUEST_DM_THREAD_KEY_PATTERN = /^guest:dm:(\d+):(\d+)$/;
const GUEST_GROUP_THREAD_KEY_PATTERN = /^guest:group:(-?\d+)(?::(\d+))?$/;

export function isGuestThreadKey(threadKey: string): boolean {
  return threadKey.startsWith("guest:");
}

export function getGuestThreadKey(message: {
  chat: { id: number; type: string };
  from?: { id?: number | undefined } | undefined;
  is_topic_message?: boolean | undefined;
  message_thread_id?: number | undefined;
}): string | null {
  const { chat } = message;
  if (chat.type === "private") {
    const fromId = message.from?.id;
    const chatId = chat.id;
    if (
      typeof fromId !== "number" ||
      !Number.isSafeInteger(fromId) ||
      fromId <= 0 ||
      typeof chatId !== "number" ||
      !Number.isSafeInteger(chatId) ||
      chatId <= 0
    ) {
      return null;
    }
    const low = Math.min(fromId, chatId);
    const high = Math.max(fromId, chatId);
    return `guest:dm:${low}:${high}`;
  }

  if (chat.type === "group" || chat.type === "supergroup") {
    if (typeof chat.id !== "number" || !Number.isSafeInteger(chat.id)) {
      return null;
    }
    const topicId = message.message_thread_id;
    if (message.is_topic_message && topicId !== undefined) {
      if (
        typeof topicId !== "number" ||
        !Number.isSafeInteger(topicId) ||
        topicId < 0
      ) {
        return null;
      }
      return `guest:group:${chat.id}:${topicId}`;
    }
    return `guest:group:${chat.id}`;
  }

  return null;
}

export function parseThreadKey(threadKey: string): ParsedThreadKey {
  const dmMatch = GUEST_DM_THREAD_KEY_PATTERN.exec(threadKey);
  if (dmMatch) {
    const a = Number(dmMatch[1]!);
    const b = Number(dmMatch[2]!);
    return {
      chatId: 0,
      topicId: null,
      isGuest: true,
      guestScope: "dm",
      participantIds: [Math.min(a, b), Math.max(a, b)],
    };
  }

  const groupMatch = GUEST_GROUP_THREAD_KEY_PATTERN.exec(threadKey);
  if (groupMatch) {
    return {
      chatId: Number(groupMatch[1]!),
      topicId: groupMatch[2] !== undefined ? Number(groupMatch[2]) : null,
      isGuest: true,
      guestScope: "group",
      participantIds: null,
    };
  }

  if (isGuestThreadKey(threadKey)) {
    return {
      chatId: 0,
      topicId: null,
      isGuest: true,
      guestScope: null,
      participantIds: null,
    };
  }

  const colonIndex = threadKey.indexOf(":");
  return colonIndex === -1
    ? {
        chatId: Number(threadKey),
        topicId: null,
        isGuest: false,
        guestScope: null,
        participantIds: null,
      }
    : {
        chatId: Number(threadKey.slice(0, colonIndex)),
        topicId: Number(threadKey.slice(colonIndex + 1)),
        isGuest: false,
        guestScope: null,
        participantIds: null,
      };
}

export function getThreadKey(message: {
  chat: { id: number };
  is_topic_message?: boolean | undefined;
  message_thread_id?: number | undefined;
}): string {
  return message.is_topic_message && message.message_thread_id !== undefined
    ? `${message.chat.id}:${message.message_thread_id}`
    : `${message.chat.id}`;
}

export class ChatThreadStore {
  private readonly db: Database;
  private readonly staticBudgets: ResolvedStoreBudgets;
  private readonly getBudgetsFn:
    (() => Omit<ChatThreadStoreOptions, "getBudgets">) | undefined;
  private readonly stmts: ReturnType<ChatThreadStore["prepareStatements"]>;

  constructor(
    databasePath = DEFAULT_DATABASE_PATH,
    options: ChatThreadStoreOptions = {},
  ) {
    this.staticBudgets = resolveStoreBudgets(options);
    this.getBudgetsFn = options.getBudgets;

    if (
      databasePath !== ":memory:" &&
      !databasePath.startsWith("file::memory:")
    ) {
      mkdirSync(dirname(databasePath), { recursive: true });
    }

    this.db = new Database(databasePath);
    configureSqliteConnection(this.db);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS chat_threads (
        thread_key TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 1 CHECK(epoch >= 1),
        start_seq INTEGER NOT NULL DEFAULT 1 CHECK(start_seq >= 1),
        updated_at INTEGER NOT NULL,
        chat_title TEXT
      );
      CREATE TABLE IF NOT EXISTS chat_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('message', 'edit', 'assistant')),
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        telegram_message_id INTEGER,
        reply_to_message_id INTEGER,
        sender_id INTEGER,
        sender_name TEXT,
        created_at INTEGER NOT NULL,
        is_trigger INTEGER NOT NULL DEFAULT 0 CHECK(is_trigger IN (0, 1)),
        trigger_group TEXT,
        FOREIGN KEY (thread_key) REFERENCES chat_threads(thread_key) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_chat_events_thread_seq
        ON chat_events (thread_key, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_events_dedup_message
        ON chat_events (thread_key, telegram_message_id)
        WHERE kind = 'message' AND telegram_message_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_chat_events_known_users
        ON chat_events (sender_id, created_at DESC)
        WHERE role = 'user' AND sender_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS chat_event_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_seq INTEGER NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0 CHECK(sort_order >= 0),
        kind TEXT NOT NULL CHECK(kind IN ('photo', 'document', 'document_thumbnail', 'sticker')),
        file_id TEXT NOT NULL,
        file_unique_id TEXT NOT NULL,
        mime_type TEXT,
        file_name TEXT,
        width INTEGER,
        height INTEGER,
        file_size INTEGER,
        has_spoiler INTEGER NOT NULL DEFAULT 0 CHECK(has_spoiler IN (0, 1)),
        media_group_id TEXT,
        superseded_by_seq INTEGER,
        prefix_preserved_epoch INTEGER,
        origin_telegram_message_id INTEGER,
        source_role TEXT CHECK(source_role IN ('primary', 'reply', 'external_reply')),
        FOREIGN KEY (event_seq) REFERENCES chat_events(seq) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_chat_event_attachments_event_seq
        ON chat_event_attachments (event_seq, sort_order);
      CREATE TABLE IF NOT EXISTS chat_event_voices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_seq INTEGER NOT NULL,
        thread_key TEXT NOT NULL,
        file_id TEXT NOT NULL,
        file_unique_id TEXT NOT NULL,
        duration INTEGER NOT NULL CHECK(duration >= 0),
        file_size INTEGER,
        mime_type TEXT,
        origin_telegram_message_id INTEGER,
        source_role TEXT NOT NULL DEFAULT 'primary' CHECK(source_role IN ('primary', 'reply', 'external_reply')),
        superseded_by_seq INTEGER,
        prefix_preserved_epoch INTEGER,
        transcript_text TEXT,
        transcript_status TEXT NOT NULL DEFAULT 'pending' CHECK(transcript_status IN ('pending', 'done', 'skipped', 'failed_permanent', 'failed_transient')),
        transcript_error TEXT,
        transcript_attempts INTEGER NOT NULL DEFAULT 0 CHECK(transcript_attempts >= 0),
        prefix_rendered_line TEXT,
        prefix_rendered_epoch INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (event_seq) REFERENCES chat_events(seq) ON DELETE CASCADE,
        FOREIGN KEY (thread_key) REFERENCES chat_threads(thread_key) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_chat_event_voices_event_seq
        ON chat_event_voices (event_seq, id);
      CREATE INDEX IF NOT EXISTS idx_chat_event_voices_thread_status_seq
        ON chat_event_voices (thread_key, transcript_status, event_seq);
      CREATE INDEX IF NOT EXISTS idx_chat_event_voices_thread_unique
        ON chat_event_voices (thread_key, file_unique_id);
      CREATE TABLE IF NOT EXISTS chat_compactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_key TEXT NOT NULL,
        tier INTEGER NOT NULL CHECK(tier IN (1, 2)),
        seq_from INTEGER NOT NULL,
        seq_to INTEGER NOT NULL,
        content TEXT NOT NULL,
        created_epoch INTEGER NOT NULL CHECK(created_epoch >= 1),
        superseded_epoch INTEGER,
        created_at INTEGER NOT NULL,
        CHECK(seq_to >= seq_from),
        FOREIGN KEY (thread_key) REFERENCES chat_threads(thread_key) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_chat_compactions_thread
        ON chat_compactions (thread_key);
      CREATE INDEX IF NOT EXISTS idx_chat_compactions_active
        ON chat_compactions (thread_key, tier, seq_from)
        WHERE superseded_epoch IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_compactions_active_archive
        ON chat_compactions (thread_key)
        WHERE tier = 2 AND superseded_epoch IS NULL;
    `);

    ensureColumns(this.db, "chat_threads", [
      { name: "chat_title", definition: "TEXT" },
    ]);
    ensureColumns(this.db, "chat_events", [
      { name: "is_trigger", definition: "INTEGER NOT NULL DEFAULT 0" },
      { name: "trigger_group", definition: "TEXT" },
    ]);
    ensureColumns(this.db, "chat_event_attachments", [
      { name: "superseded_by_seq", definition: "INTEGER" },
      { name: "origin_telegram_message_id", definition: "INTEGER" },
      {
        name: "source_role",
        definition:
          "TEXT CHECK(source_role IN ('primary', 'reply', 'external_reply'))",
      },
      { name: "prefix_preserved_epoch", definition: "INTEGER" },
    ]);
    ensureColumns(this.db, "chat_event_voices", [
      { name: "prefix_preserved_epoch", definition: "INTEGER" },
      { name: "prefix_rendered_line", definition: "TEXT" },
      { name: "prefix_rendered_epoch", definition: "INTEGER" },
    ]);

    this.stmts = this.prepareStatements(this.db);
  }

  private prepareStatements(db: Database) {
    const syntheticIds = [...SYNTHETIC_TELEGRAM_SENDER_IDS];
    const syntheticFilter =
      syntheticIds.length > 0
        ? `AND e1.sender_id NOT IN (${syntheticIds.map(() => "?").join(", ")})`
        : "";

    return {
      insertEvent: db.prepare<never, InsertEventParams>(`
        INSERT INTO chat_events (
          thread_key, kind, role, content, telegram_message_id,
          reply_to_message_id, sender_id, sender_name, created_at,
          is_trigger, trigger_group
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_key, telegram_message_id)
          WHERE kind = 'message' AND telegram_message_id IS NOT NULL
          DO NOTHING
      `),
      insertAttachment: db.prepare<never, InsertAttachmentParams>(`
        INSERT INTO chat_event_attachments (
          event_seq, sort_order, kind, file_id, file_unique_id,
          mime_type, file_name, width, height, file_size,
          has_spoiler, media_group_id, origin_telegram_message_id, source_role
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertVoice: db.prepare<never, InsertVoiceParams>(`
        INSERT INTO chat_event_voices (
          event_seq, thread_key, file_id, file_unique_id, duration,
          file_size, mime_type, origin_telegram_message_id, source_role,
          transcript_text, transcript_status, transcript_error,
          transcript_attempts, prefix_rendered_line, prefix_rendered_epoch,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?16)
      `),
      insertThreadIfMissing: db.prepare<never, [string, number, string | null]>(
        "INSERT OR IGNORE INTO chat_threads (thread_key, epoch, start_seq, updated_at, chat_title) VALUES (?, 1, 1, ?, ?)",
      ),
      updateThreadMeta: db.prepare<never, [number, string | null, string]>(
        "UPDATE chat_threads SET updated_at = ?, chat_title = COALESCE(?, chat_title) WHERE thread_key = ?",
      ),
      selectEventThreadKey: db.prepare<{ thread_key: string }, [number]>(
        "SELECT thread_key FROM chat_events WHERE seq = ? LIMIT 1",
      ),
      selectMaxAttachmentSortOrder: db.prepare<
        { max_sort_order: number | null },
        [number]
      >(
        "SELECT MAX(sort_order) AS max_sort_order FROM chat_event_attachments WHERE event_seq = ?",
      ),
      selectThread: db.prepare<ThreadRow, [string]>(
        "SELECT epoch, start_seq FROM chat_threads WHERE thread_key = ?",
      ),
      selectLastAssistantSeq: db.prepare<
        { max_seq: number | null },
        [string, number]
      >(
        "SELECT MAX(seq) AS max_seq FROM chat_events WHERE thread_key = ? AND seq >= ? AND role = 'assistant'",
      ),
      selectLastAssistantTimestamp: db.prepare<
        { created_at: number },
        [string]
      >(
        "SELECT created_at FROM chat_events WHERE thread_key = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1",
      ),
      selectThreadsLimit: db.prepare<ThreadListRow, [number]>(
        "SELECT thread_key, epoch, start_seq, updated_at, chat_title FROM chat_threads ORDER BY updated_at DESC, thread_key ASC LIMIT ?",
      ),
      selectThreadMeta: db.prepare<ThreadListRow, [string]>(
        "SELECT thread_key, epoch, start_seq, updated_at, chat_title FROM chat_threads WHERE thread_key = ?",
      ),
      selectEvents: db.prepare<EventRow, [string, number]>(
        "SELECT seq, role, content, is_trigger, trigger_group FROM chat_events WHERE thread_key = ? AND seq >= ? ORDER BY seq ASC",
      ),
      selectThreadMaxSeq: db.prepare<
        { max_seq: number | null },
        [string, number]
      >(
        "SELECT MAX(seq) AS max_seq FROM chat_events WHERE thread_key = ? AND seq >= ?",
      ),
      selectTotalEventCount: db.prepare<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM chat_events WHERE thread_key = ?",
      ),
      selectRecentEvents: db.prepare<RecentEventRow, [string, number, number]>(`
        SELECT e.seq, e.kind, e.role, e.sender_name, e.content, e.created_at,
          (SELECT COUNT(*) FROM chat_event_attachments a
           WHERE a.event_seq = e.seq AND a.superseded_by_seq IS NULL) AS attachment_count
        FROM chat_events e
        WHERE e.thread_key = ? AND e.seq >= ?
        ORDER BY e.seq DESC LIMIT ?
      `),
      selectRecentWindowEvents: db.prepare<
        RecentWindowEventRow,
        [string, number, number]
      >(`
        SELECT
          e.seq, e.kind, e.role, e.content, e.telegram_message_id,
          e.reply_to_message_id, e.sender_id, e.sender_name, e.created_at,
          (SELECT a.kind FROM chat_event_attachments a
           WHERE a.event_seq = e.seq AND a.superseded_by_seq IS NULL
             AND (a.source_role IS NULL OR a.source_role = 'primary')
           ORDER BY a.sort_order ASC, a.id ASC LIMIT 1) AS primary_attachment_kind,
          (SELECT 1 FROM chat_event_voices v
           WHERE v.event_seq = e.seq AND v.superseded_by_seq IS NULL
             AND v.source_role = 'primary' LIMIT 1) AS has_primary_voice,
          (SELECT v.file_unique_id FROM chat_event_voices v
           WHERE v.event_seq = e.seq AND v.superseded_by_seq IS NULL
             AND v.source_role = 'primary'
             AND (v.transcript_status != 'skipped' OR COALESCE(v.transcript_error, '') != '${VOICE_CAPTION_SKIP_REASON}')
           ORDER BY v.id ASC LIMIT 1) AS primary_voice_file_unique_id,
          (SELECT v.transcript_text FROM chat_event_voices v
           WHERE v.event_seq = e.seq AND v.superseded_by_seq IS NULL
             AND v.source_role = 'primary' AND v.transcript_status = 'done'
             AND v.transcript_text IS NOT NULL
           ORDER BY v.id ASC LIMIT 1) AS primary_voice_transcript
        FROM chat_events e
        WHERE e.thread_key = ? AND e.seq >= ?
        ORDER BY e.seq DESC LIMIT ?
      `),
      selectAttachments: db.prepare<
        AttachmentRow,
        [string, number, number | null]
      >(`
        ${ATTACHMENT_SELECT}
        WHERE e.thread_key = ? AND e.seq >= ?
          AND (a.superseded_by_seq IS NULL OR a.prefix_preserved_epoch = ?)
        ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC
      `),
      selectActiveMessageAttachments: db.prepare<
        AttachmentRow,
        [string, number, number]
      >(`
        ${ATTACHMENT_SELECT}
        WHERE e.thread_key = ? AND e.seq >= ? AND e.telegram_message_id = ?
          AND a.superseded_by_seq IS NULL
          AND (a.source_role IS NULL OR a.source_role = 'primary')
        ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC
      `),
      supersedeMessageAttachments: db.prepare<never, SupersedeMediaParams>(`
        UPDATE chat_event_attachments
        SET superseded_by_seq = ?1,
            prefix_preserved_epoch = CASE
              WHEN ?2 IS NOT NULL AND event_seq < ?2 THEN ?3
              ELSE prefix_preserved_epoch
            END
        WHERE superseded_by_seq IS NULL
          AND (source_role IS NULL OR source_role = 'primary')
          AND event_seq IN (
            SELECT seq FROM chat_events
            WHERE thread_key = ?4 AND seq >= ?5 AND telegram_message_id = ?6 AND seq != ?1
          )
      `),
      hasActiveAttachment: db.prepare<
        { found: number },
        [string, number, number]
      >(`
        SELECT 1 AS found FROM chat_events e
        INNER JOIN chat_event_attachments a ON a.event_seq = e.seq
        WHERE e.thread_key = ? AND e.seq >= ? AND e.telegram_message_id = ?
          AND a.superseded_by_seq IS NULL
          AND (a.source_role IS NULL OR a.source_role = 'primary')
        LIMIT 1
      `),
      selectVoicesForThread: db.prepare<
        VoiceRow,
        [string, number, number | null]
      >(`
        ${VOICE_SELECT}
        WHERE v.thread_key = ? AND e.seq >= ?
          AND (v.superseded_by_seq IS NULL OR v.prefix_preserved_epoch = ?)
        ORDER BY v.event_seq ASC, v.id ASC
      `),
      selectVoiceById: db.prepare<VoiceRow, [number]>(
        `${VOICE_SELECT} WHERE v.id = ? LIMIT 1`,
      ),
      selectVoicesForEventSeq: db.prepare<VoiceRow, [number]>(
        `${VOICE_SELECT} WHERE v.event_seq = ? AND v.superseded_by_seq IS NULL ORDER BY v.id ASC`,
      ),
      selectActiveMessageVoices: db.prepare<VoiceRow, [string, number, number]>(
        `${VOICE_SELECT}
         WHERE v.thread_key = ? AND e.seq >= ? AND e.telegram_message_id = ?
           AND v.superseded_by_seq IS NULL AND v.source_role = 'primary'
         ORDER BY v.event_seq ASC, v.id ASC`,
      ),
      hasActiveVoice: db.prepare<{ found: number }, [string, number, number]>(`
        SELECT 1 AS found FROM chat_events e
        INNER JOIN chat_event_voices v ON v.event_seq = e.seq
        WHERE v.thread_key = ? AND e.seq >= ? AND e.telegram_message_id = ?
          AND v.superseded_by_seq IS NULL AND v.source_role = 'primary'
        LIMIT 1
      `),
      supersedeMessageVoices: db.prepare<never, SupersedeMediaParams>(`
        UPDATE chat_event_voices
        SET superseded_by_seq = ?1,
            prefix_preserved_epoch = CASE
              WHEN ?2 IS NOT NULL AND event_seq < ?2 THEN ?3
              ELSE prefix_preserved_epoch
            END
        WHERE superseded_by_seq IS NULL AND source_role = 'primary'
          AND event_seq IN (
            SELECT seq FROM chat_events
            WHERE thread_key = ?4 AND seq >= ?5 AND telegram_message_id = ?6 AND seq != ?1
          )
      `),
      selectCachedTranscript: db.prepare<
        { transcript_text: string },
        [string, string]
      >(`
        SELECT transcript_text FROM chat_event_voices
        WHERE thread_key = ? AND file_unique_id = ?
          AND transcript_status = 'done' AND transcript_text IS NOT NULL
        ORDER BY updated_at DESC, id DESC LIMIT 1
      `),
      updateVoiceTranscription: db.prepare<never, UpdateVoiceParams>(`
        UPDATE chat_event_voices
        SET
          transcript_status = ?1, transcript_text = ?2, transcript_error = ?3,
          transcript_attempts = CASE WHEN ?4 IS NOT NULL THEN ?4 ELSE transcript_attempts + ?5 END,
          updated_at = ?6,
          prefix_rendered_line = CASE
            WHEN ?7 IS NULL THEN prefix_rendered_line
            WHEN prefix_rendered_epoch = ?7 AND prefix_rendered_line IS NOT NULL THEN prefix_rendered_line
            ELSE ?8
          END,
          prefix_rendered_epoch = COALESCE(?7, prefix_rendered_epoch)
        WHERE id = ?9
      `),
      deleteThreadVoices: db.prepare<never, [string]>(
        "DELETE FROM chat_event_voices WHERE thread_key = ?",
      ),
      selectActiveCompactions: db.prepare<CompactionRow, [string]>(`
        SELECT id, tier, seq_from, seq_to, content, created_epoch
        FROM chat_compactions
        WHERE thread_key = ? AND superseded_epoch IS NULL
        ORDER BY tier DESC, seq_from ASC, id ASC
      `),
      updateThreadCompaction: db.prepare<
        never,
        [number, number, number, string]
      >(
        "UPDATE chat_threads SET epoch = ?, start_seq = ?, updated_at = ? WHERE thread_key = ?",
      ),
      supersedeCompaction: db.prepare<never, [number, number, string]>(
        "UPDATE chat_compactions SET superseded_epoch = ? WHERE id = ? AND thread_key = ? AND superseded_epoch IS NULL",
      ),
      insertCompaction: db.prepare<
        never,
        [string, CompactionTier, number, number, string, number, number]
      >(`
        INSERT INTO chat_compactions (
          thread_key, tier, seq_from, seq_to, content,
          created_epoch, superseded_epoch, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
      `),
      deleteThreadAttachments: db.prepare<never, [string]>(
        "DELETE FROM chat_event_attachments WHERE event_seq IN (SELECT seq FROM chat_events WHERE thread_key = ?)",
      ),
      deleteThreadEvents: db.prepare<never, [string]>(
        "DELETE FROM chat_events WHERE thread_key = ?",
      ),
      deleteThreadCompactions: db.prepare<never, [string]>(
        "DELETE FROM chat_compactions WHERE thread_key = ?",
      ),
      selectMaxSeq: db.prepare<{ max_seq: number | null }, []>(
        "SELECT MAX(seq) AS max_seq FROM chat_events",
      ),
      selectStats: db.prepare<
        {
          thread_count: number;
          event_count: number;
          attachment_count: number;
          active_compaction_count: number;
        },
        []
      >(`
        SELECT
          (SELECT COUNT(*) FROM chat_threads) AS thread_count,
          (SELECT COUNT(*) FROM chat_events) AS event_count,
          (SELECT COUNT(*) FROM chat_event_attachments) AS attachment_count,
          (SELECT COUNT(*) FROM chat_compactions WHERE superseded_epoch IS NULL) AS active_compaction_count
      `),
      selectKnownUsers: db.prepare<KnownUserRow, number[]>(`
        SELECT
          e1.sender_id AS user_id,
          (SELECT e2.sender_name FROM chat_events e2
           WHERE e2.role = 'user' AND e2.sender_id = e1.sender_id
             AND e2.thread_key NOT LIKE 'guest:%'
             AND e2.sender_name IS NOT NULL AND TRIM(e2.sender_name) != ''
           ORDER BY e2.created_at DESC, e2.seq DESC LIMIT 1) AS sender_name,
          MAX(e1.created_at) AS last_seen_at
        FROM chat_events e1
        WHERE e1.role = 'user' AND e1.sender_id IS NOT NULL AND e1.sender_id > 0
          AND e1.thread_key NOT LIKE 'guest:%'
          ${syntheticFilter}
        GROUP BY e1.sender_id
        ORDER BY last_seen_at DESC, user_id ASC LIMIT ?
      `),
    };
  }

  private getCurrentBudgets(): ResolvedStoreBudgets {
    return this.getBudgetsFn
      ? resolveStoreBudgets(this.getBudgetsFn())
      : this.staticBudgets;
  }

  private withThread<T>(
    threadKey: string,
    fallback: T,
    fn: (thread: ThreadRow) => T,
  ): T {
    return runReadTransaction(this.db, () => {
      const thread = this.stmts.selectThread.get(threadKey);
      return thread ? fn(thread) : fallback;
    });
  }

  private loadThreadContext(
    threadKey: string,
    startSeq: number,
    preserveEpoch: number | null = null,
  ) {
    const compactions = this.stmts.selectActiveCompactions
      .all(threadKey)
      .map(mapCompactionRow);
    const { archive, episodes } = partitionCompactions(compactions);
    const rows = this.stmts.selectEvents.all(threadKey, startSeq);
    const attachmentRows = this.stmts.selectAttachments.all(
      threadKey,
      startSeq,
      preserveEpoch,
    );
    const attachmentsByEventSeq = groupBy(
      attachmentRows.map(mapAttachmentRow),
      (a) => a.eventSeq,
    );
    const voicesByEventSeq = groupBy(
      this.stmts.selectVoicesForThread
        .all(threadKey, startSeq, preserveEpoch)
        .map(mapVoiceRow),
      (v) => v.eventSeq,
    );
    return {
      archive,
      episodes,
      rows,
      attachmentCount: attachmentRows.length,
      attachmentsByEventSeq,
      voicesByEventSeq,
    };
  }

  getDatabase(): Database {
    return this.db;
  }

  getStats(): StoreStats {
    const row = this.stmts.selectStats.get();
    return {
      threadCount: row?.thread_count ?? 0,
      eventCount: row?.event_count ?? 0,
      attachmentCount: row?.attachment_count ?? 0,
      activeCompactionCount: row?.active_compaction_count ?? 0,
    };
  }

  private assembleThreadSummary(
    thread: ThreadListRow,
    budgets: ResolvedStoreBudgets,
    totalEvents: number,
    ctx: {
      archive: StoredCompaction | null;
      episodes: StoredCompaction[];
      rows: readonly EventRow[];
      attachmentCount: number;
      attachmentsByEventSeq: ReadonlyMap<number, readonly StoredAttachment[]>;
      voicesByEventSeq: ReadonlyMap<number, readonly StoredVoice[]>;
    },
  ) {
    const renderedMessages = buildSnapshotMessages(
      ctx.archive,
      ctx.episodes,
      ctx.rows,
      ctx.attachmentsByEventSeq,
      ctx.voicesByEventSeq,
    );
    const activeChars =
      renderedMessages.reduce((sum, msg) => sum + msg.content.length, 0) +
      ctx.attachmentCount * budgets.effectiveImageWeight;
    const { chatId, topicId, isGuest, guestScope } = parseThreadKey(
      thread.thread_key,
    );

    return {
      summary: {
        threadKey: thread.thread_key,
        chatId,
        topicId,
        isGuest,
        guestScope,
        chatTitle: thread.chat_title,
        epoch: thread.epoch,
        startSeq: thread.start_seq,
        updatedAt: thread.updated_at,
        totalEvents,
        activeEvents: ctx.rows.length,
        activeChars,
        maxContextChars: budgets.maxContextChars,
        contextUsagePercent: Math.min(
          999,
          Math.round(
            (activeChars / Math.max(1, budgets.maxContextChars)) * 100,
          ),
        ),
        activeImages: ctx.attachmentCount,
        hasArchive: ctx.archive !== null,
        activeEpisodeCount: ctx.episodes.length,
      } satisfies ThreadSummary,
      activeArchive: ctx.archive,
      activeEpisodes: ctx.episodes,
      voicesByEventSeq: ctx.voicesByEventSeq,
    };
  }

  listThreads(limit = 200): ThreadSummary[] {
    const budgets = this.getCurrentBudgets();
    const safeLimit = clampInt(limit, 1, 1000, 200);
    return runReadTransaction(this.db, () => {
      const threads = this.stmts.selectThreadsLimit.all(safeLimit);
      if (threads.length === 0) return [];

      const threadKeys = threads.map((t) => t.thread_key);
      const placeholders = threadKeys.map(() => "?").join(", ");

      const totalCountByThread = new Map<string, number>();
      for (const row of this.db
        .query<{ thread_key: string; count: number }, string[]>(
          `SELECT thread_key, COUNT(*) AS count
           FROM chat_events
           WHERE thread_key IN (${placeholders})
           GROUP BY thread_key`,
        )
        .all(...threadKeys)) {
        totalCountByThread.set(row.thread_key, row.count);
      }

      const compactionsByThread = groupBy(
        this.db
          .query<ThreadCompactionRow, string[]>(
            `SELECT id, thread_key, tier, seq_from, seq_to, content, created_epoch
             FROM chat_compactions
             WHERE thread_key IN (${placeholders}) AND superseded_epoch IS NULL
             ORDER BY tier DESC, seq_from ASC, id ASC`,
          )
          .all(...threadKeys),
        (row) => row.thread_key,
      );

      const eventsByThread = groupBy(
        this.db
          .query<ThreadEventRow, string[]>(
            `SELECT e.thread_key, e.seq, e.role, e.content, e.is_trigger, e.trigger_group
             FROM chat_events e
             INNER JOIN chat_threads t ON t.thread_key = e.thread_key
             WHERE e.thread_key IN (${placeholders}) AND e.seq >= t.start_seq
             ORDER BY e.seq ASC`,
          )
          .all(...threadKeys),
        (row) => row.thread_key,
      );

      const attachmentsByThread = groupBy(
        this.db
          .query<ThreadAttachmentRow, string[]>(
            `SELECT
               e.thread_key, a.id, a.event_seq, e.telegram_message_id,
               a.origin_telegram_message_id, a.source_role, a.kind, a.file_id,
               a.file_unique_id, a.mime_type, a.file_name, a.width, a.height,
               a.file_size, a.has_spoiler, a.media_group_id
             FROM chat_event_attachments a
             INNER JOIN chat_events e ON e.seq = a.event_seq
             INNER JOIN chat_threads t ON t.thread_key = e.thread_key
             WHERE e.thread_key IN (${placeholders}) AND e.seq >= t.start_seq
               AND a.superseded_by_seq IS NULL
             ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC`,
          )
          .all(...threadKeys),
        (row) => row.thread_key,
      );

      const voicesByThread = groupBy(
        this.db
          .query<VoiceRow, string[]>(
            `${VOICE_SELECT}
             INNER JOIN chat_threads t ON t.thread_key = v.thread_key
             WHERE v.thread_key IN (${placeholders}) AND e.seq >= t.start_seq
               AND v.superseded_by_seq IS NULL
             ORDER BY v.event_seq ASC, v.id ASC`,
          )
          .all(...threadKeys),
        (row) => row.thread_key,
      );

      return threads.map((thread) => {
        const compactions = (
          compactionsByThread.get(thread.thread_key) ?? []
        ).map(mapCompactionRow);
        const { archive, episodes } = partitionCompactions(compactions);
        const rows = eventsByThread.get(thread.thread_key) ?? [];
        const attachmentRows = attachmentsByThread.get(thread.thread_key) ?? [];
        const attachmentsByEventSeq = groupBy(
          attachmentRows.map(mapAttachmentRow),
          (a) => a.eventSeq,
        );
        const voicesByEventSeq = groupBy(
          (voicesByThread.get(thread.thread_key) ?? []).map(mapVoiceRow),
          (v) => v.eventSeq,
        );
        return this.assembleThreadSummary(
          thread,
          budgets,
          totalCountByThread.get(thread.thread_key) ?? 0,
          {
            archive,
            episodes,
            rows,
            attachmentCount: attachmentRows.length,
            attachmentsByEventSeq,
            voicesByEventSeq,
          },
        ).summary;
      });
    });
  }

  listKnownUsers(limit = 200): KnownUserSummary[] {
    const safeLimit = clampInt(limit, 1, Number.MAX_SAFE_INTEGER, 200);
    return this.stmts.selectKnownUsers
      .all(...SYNTHETIC_TELEGRAM_SENDER_IDS, safeLimit)
      .filter(
        (row) =>
          Number.isSafeInteger(row.user_id) &&
          row.user_id > 0 &&
          !SYNTHETIC_TELEGRAM_SENDER_IDS.has(row.user_id),
      )
      .map((row) => ({
        userId: row.user_id,
        senderName: row.sender_name,
        lastSeenAt: row.last_seen_at,
      }));
  }

  getThreadDetail(threadKey: string, recentLimit = 30): ThreadDetail | null {
    const budgets = this.getCurrentBudgets();
    const safeLimit = clampInt(recentLimit, 1, Number.MAX_SAFE_INTEGER, 30);
    return runReadTransaction(this.db, () => {
      const thread = this.stmts.selectThreadMeta.get(threadKey);
      if (!thread) return null;

      const ctx = this.loadThreadContext(thread.thread_key, thread.start_seq);
      const totalEvents =
        this.stmts.selectTotalEventCount.get(thread.thread_key)?.count ?? 0;
      const { summary, activeArchive, activeEpisodes, voicesByEventSeq } =
        this.assembleThreadSummary(thread, budgets, totalEvents, ctx);
      const recentRows = this.stmts.selectRecentEvents
        .all(threadKey, thread.start_seq, safeLimit)
        .toReversed();

      return {
        ...summary,
        activeArchive,
        activeEpisodes,
        recentEvents: recentRows.map((row) => ({
          seq: row.seq,
          kind: row.kind,
          role: row.role,
          senderName: row.sender_name,
          content: renderEventContentWithVoices(
            row.content,
            voicesByEventSeq.get(row.seq) ?? [],
          ),
          attachmentCount: row.attachment_count,
          createdAt: row.created_at,
        })),
      };
    });
  }

  clearThread(threadKey: string): ClearThreadResult {
    return runWriteTransaction(this.db, (): ClearThreadResult => {
      const thread = this.stmts.selectThread.get(threadKey);
      if (!thread) return { cleared: false, epoch: 1 };

      this.stmts.deleteThreadVoices.run(threadKey);
      this.stmts.deleteThreadAttachments.run(threadKey);
      this.stmts.deleteThreadEvents.run(threadKey);
      this.stmts.deleteThreadCompactions.run(threadKey);

      const maxSeq = this.stmts.selectMaxSeq.get()?.max_seq ?? 0;
      const nextEpoch = thread.epoch + 1;
      this.stmts.updateThreadCompaction.run(
        nextEpoch,
        Math.max(thread.start_seq, maxSeq + 1),
        Date.now(),
        threadKey,
      );
      return { cleared: true, epoch: nextEpoch };
    });
  }

  appendEvent(input: AppendChatEventInput): AppendChatEventResult {
    const createdAt = input.createdAt ?? Date.now();
    const chatTitle = normalizeOptionalText(input.chatTitle);
    return runWriteTransaction(this.db, () => {
      this.stmts.insertThreadIfMissing.run(
        input.threadKey,
        createdAt,
        chatTitle,
      );
      const result = this.stmts.insertEvent.run(
        input.threadKey,
        input.kind,
        input.role,
        input.content,
        input.telegramMessageId ?? null,
        input.replyToMessageId ?? null,
        input.senderId ?? null,
        input.senderName ?? null,
        createdAt,
        input.isTrigger ? 1 : 0,
        input.triggerGroup ?? null,
      );
      if (result.changes === 0) return { inserted: false, seq: null };

      const seq = Number(result.lastInsertRowid);
      if (input.attachments?.length) {
        this.insertAttachments(seq, input.attachments);
      }
      if (input.voices?.length) {
        this.insertVoices(seq, input.threadKey, input.voices, createdAt);
      }

      this.stmts.updateThreadMeta.run(createdAt, chatTitle, input.threadKey);

      if (input.telegramMessageId !== undefined) {
        if (input.supersedePriorMessageAttachments) {
          this.supersedeMediaInTx(
            this.stmts.supersedeMessageAttachments,
            input.threadKey,
            input.telegramMessageId,
            seq,
          );
        }
        if (input.supersedePriorMessageVoices) {
          this.supersedeMediaInTx(
            this.stmts.supersedeMessageVoices,
            input.threadKey,
            input.telegramMessageId,
            seq,
          );
        }
      }

      return { inserted: true, seq };
    });
  }

  attachToEvent(
    eventSeq: number,
    attachments: readonly AppendChatAttachmentInput[],
  ): void {
    if (attachments.length === 0) return;
    runWriteTransaction(this.db, () => {
      if (!this.stmts.selectEventThreadKey.get(eventSeq)) {
        throw new Error(`Cannot attach to missing event seq ${eventSeq}.`);
      }
      const startSortOrder =
        (this.stmts.selectMaxAttachmentSortOrder.get(eventSeq)
          ?.max_sort_order ?? -1) + 1;
      this.insertAttachments(eventSeq, attachments, startSortOrder);
    });
  }

  attachVoicesToEvent(
    eventSeq: number,
    voices: readonly AppendChatVoiceInput[],
  ): void {
    if (voices.length === 0) return;
    const now = Date.now();
    runWriteTransaction(this.db, () => {
      const eventRow = this.stmts.selectEventThreadKey.get(eventSeq);
      if (!eventRow) {
        throw new Error(
          `Cannot attach voices to missing event seq ${eventSeq}.`,
        );
      }
      this.insertVoices(eventSeq, eventRow.thread_key, voices, now);
    });
  }

  private insertVoices(
    eventSeq: number,
    threadKey: string,
    voices: readonly AppendChatVoiceInput[],
    timestampMs: number,
  ): void {
    for (const v of voices) {
      this.stmts.insertVoice.run(
        eventSeq,
        threadKey,
        v.fileId,
        v.fileUniqueId,
        clampInt(v.duration, 0, Number.MAX_SAFE_INTEGER, 0),
        v.fileSize ?? null,
        v.mimeType ?? null,
        v.originTelegramMessageId ?? null,
        v.sourceRole ?? "primary",
        v.transcriptText ?? null,
        v.transcriptStatus ?? "pending",
        v.transcriptError ?? null,
        v.transcriptAttempts ?? 0,
        v.prefixRenderedLine ?? null,
        v.prefixRenderedEpoch ?? null,
        timestampMs,
      );
    }
  }

  private supersedeMediaInTx(
    stmt: Statement<never, SupersedeMediaParams>,
    threadKey: string,
    telegramMessageId: number,
    supersededBySeq: number,
  ): number {
    const thread = this.stmts.selectThread.get(threadKey);
    if (!thread) return 0;
    const lastAssistantSeq =
      this.stmts.selectLastAssistantSeq.get(threadKey, thread.start_seq)
        ?.max_seq ?? null;
    return stmt.run(
      supersededBySeq,
      lastAssistantSeq,
      thread.epoch,
      threadKey,
      thread.start_seq,
      telegramMessageId,
    ).changes;
  }

  getThreadEpoch(threadKey: string): number {
    return this.stmts.selectThread.get(threadKey)?.epoch ?? 1;
  }

  getRecentWindowEvents(
    threadKey: string,
    limit = 32,
  ): { epoch: number; events: StoredProactiveWindowEvent[] } {
    const safeLimit = clampInt(limit, 1, Number.MAX_SAFE_INTEGER, 32);
    return this.withThread(threadKey, { epoch: 1, events: [] }, (thread) => ({
      epoch: thread.epoch,
      events: this.stmts.selectRecentWindowEvents
        .all(threadKey, thread.start_seq, safeLimit)
        .toReversed()
        .map((row) => ({
          seq: row.seq,
          kind: row.kind,
          role: row.role,
          content: row.content,
          telegramMessageId: row.telegram_message_id,
          replyToMessageId: row.reply_to_message_id,
          senderId: row.sender_id,
          senderName: row.sender_name,
          createdAt: row.created_at,
          primaryAttachmentKind: row.primary_attachment_kind,
          hasPrimaryVoice: row.has_primary_voice !== null,
          primaryVoiceFileUniqueId: row.primary_voice_file_unique_id,
          primaryVoiceTranscript: row.primary_voice_transcript,
        })),
    }));
  }

  getLastAssistantSeqInEpoch(threadKey: string): number | null {
    return this.withThread(
      threadKey,
      null,
      (thread) =>
        this.stmts.selectLastAssistantSeq.get(threadKey, thread.start_seq)
          ?.max_seq ?? null,
    );
  }

  getLastAssistantTimestamp(threadKey: string): number | null {
    return (
      this.stmts.selectLastAssistantTimestamp.get(threadKey)?.created_at ?? null
    );
  }

  hasActiveEventWithVoice(
    threadKey: string,
    telegramMessageId: number,
  ): boolean {
    return this.withThread(
      threadKey,
      false,
      (thread) =>
        this.stmts.hasActiveVoice.get(
          threadKey,
          thread.start_seq,
          telegramMessageId,
        ) != null,
    );
  }

  getActiveVoicesForMessage(
    threadKey: string,
    telegramMessageId: number,
  ): StoredVoice[] {
    return this.withThread(threadKey, [], (thread) =>
      this.stmts.selectActiveMessageVoices
        .all(threadKey, thread.start_seq, telegramMessageId)
        .map(mapVoiceRow),
    );
  }

  getActivePrimaryVoiceForMessage(
    threadKey: string,
    telegramMessageId: number,
  ): StoredVoice | null {
    return (
      this.getActiveVoicesForMessage(threadKey, telegramMessageId).at(-1) ??
      null
    );
  }

  getVoicesForEventSeq(eventSeq: number): StoredVoice[] {
    return this.stmts.selectVoicesForEventSeq.all(eventSeq).map(mapVoiceRow);
  }

  getActiveVoicesForThread(threadKey: string): StoredVoice[] {
    return this.withThread(threadKey, [], (thread) =>
      this.stmts.selectVoicesForThread
        .all(threadKey, thread.start_seq, null)
        .map(mapVoiceRow),
    );
  }

  findCachedTranscriptInThread(
    threadKey: string,
    fileUniqueId: string,
  ): string | null {
    return (
      this.stmts.selectCachedTranscript.get(threadKey, fileUniqueId)
        ?.transcript_text ?? null
    );
  }

  updateVoiceTranscription(
    voiceId: number,
    update: UpdateVoiceTranscriptionInput,
  ): boolean {
    const updatedAt = update.updatedAt ?? Date.now();
    const explicitAttempts =
      update.transcriptAttempts !== undefined
        ? clampInt(update.transcriptAttempts, 0, Number.MAX_SAFE_INTEGER, 0)
        : null;
    const runUpdate = (
      preserveEpoch: number | null,
      frozenLine: string | null,
    ): boolean =>
      this.stmts.updateVoiceTranscription.run(
        update.transcriptStatus,
        update.transcriptText ?? null,
        update.transcriptError ?? null,
        explicitAttempts,
        update.incrementAttempts ? 1 : 0,
        updatedAt,
        preserveEpoch,
        frozenLine,
        voiceId,
      ).changes > 0;

    if (update.preserveRenderedPrefixForEpoch !== undefined) {
      const preserveEpoch = update.preserveRenderedPrefixForEpoch;
      return runWriteTransaction(this.db, () => {
        const current = this.stmts.selectVoiceById.get(voiceId);
        return current
          ? runUpdate(preserveEpoch, formatVoiceLine(mapVoiceRow(current)))
          : false;
      });
    }

    return runUpdate(null, null);
  }

  private insertAttachments(
    eventSeq: number,
    attachments: readonly AppendChatAttachmentInput[],
    startSortOrder = 0,
  ): void {
    for (const [index, a] of attachments.entries()) {
      this.stmts.insertAttachment.run(
        eventSeq,
        startSortOrder + index,
        a.kind,
        a.fileId,
        a.fileUniqueId,
        a.mimeType ?? null,
        a.fileName ?? null,
        a.width ?? null,
        a.height ?? null,
        a.fileSize ?? null,
        a.hasSpoiler ? 1 : 0,
        a.mediaGroupId ?? null,
        a.originTelegramMessageId ?? null,
        a.sourceRole ?? null,
      );
    }
  }

  getActiveAttachmentsForMessage(
    threadKey: string,
    telegramMessageId: number,
  ): StoredAttachment[] {
    return this.withThread(threadKey, [], (thread) =>
      this.stmts.selectActiveMessageAttachments
        .all(threadKey, thread.start_seq, telegramMessageId)
        .map(mapAttachmentRow),
    );
  }

  supersedeAttachmentsForMessage(
    threadKey: string,
    telegramMessageId: number,
    supersededBySeq: number,
  ): number {
    return runWriteTransaction(this.db, () =>
      this.supersedeMediaInTx(
        this.stmts.supersedeMessageAttachments,
        threadKey,
        telegramMessageId,
        supersededBySeq,
      ),
    );
  }

  hasActiveEventWithAttachments(
    threadKey: string,
    telegramMessageId: number,
  ): boolean {
    return this.withThread(
      threadKey,
      false,
      (thread) =>
        this.stmts.hasActiveAttachment.get(
          threadKey,
          thread.start_seq,
          telegramMessageId,
        ) != null,
    );
  }

  getMaxActiveEventSeq(threadKey: string): number | null {
    return this.withThread(
      threadKey,
      null,
      (thread) =>
        this.stmts.selectThreadMaxSeq.get(threadKey, thread.start_seq)
          ?.max_seq ?? null,
    );
  }

  getPromptSnapshot(threadKey: string): PromptSnapshot {
    return this.withThread(
      threadKey,
      { threadKey, epoch: 1, messages: [] },
      (thread) => {
        const ctx = this.loadThreadContext(
          threadKey,
          thread.start_seq,
          thread.epoch,
        );
        return {
          threadKey,
          epoch: thread.epoch,
          messages: buildSnapshotMessages(
            ctx.archive,
            ctx.episodes,
            ctx.rows,
            ctx.attachmentsByEventSeq,
            ctx.voicesByEventSeq,
            thread.epoch,
          ),
        };
      },
    );
  }

  getPromptMessageForEvents(
    eventSeqs: readonly number[],
    header: string,
  ): PromptMessage | null {
    const uniqueSeqs = Array.from(new Set(eventSeqs));
    if (uniqueSeqs.length === 0) return null;

    return runReadTransaction(this.db, () => {
      const placeholders = uniqueSeqs.map(() => "?").join(", ");
      const rows = this.db
        .query<EventRow, number[]>(
          `SELECT seq, role, content, is_trigger, trigger_group FROM chat_events
           WHERE seq IN (${placeholders}) ORDER BY seq ASC`,
        )
        .all(...uniqueSeqs);
      if (rows.length === 0) return null;

      const attachmentsByEventSeq = groupBy(
        this.db
          .query<AttachmentRow, number[]>(
            `${ATTACHMENT_SELECT} WHERE a.event_seq IN (${placeholders}) AND a.superseded_by_seq IS NULL
             ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC`,
          )
          .all(...uniqueSeqs)
          .map(mapAttachmentRow),
        (a) => a.eventSeq,
      );
      const voicesByEventSeq = groupBy(
        this.db
          .query<VoiceRow, number[]>(
            `${VOICE_SELECT} WHERE v.event_seq IN (${placeholders}) AND v.superseded_by_seq IS NULL
             ORDER BY v.event_seq ASC, v.id ASC`,
          )
          .all(...uniqueSeqs)
          .map(mapVoiceRow),
        (v) => v.eventSeq,
      );

      const eventThread = this.stmts.selectEventThreadKey.get(uniqueSeqs[0]!);
      const promptEpoch = eventThread
        ? this.stmts.selectThread.get(eventThread.thread_key)?.epoch
        : undefined;
      const lines = rows.map((row) =>
        sanitizeSectionContent(
          getRenderedRowContent(row, voicesByEventSeq, promptEpoch),
        ),
      );
      const content = `${header}\n${lines.join("\n")}`;
      const hasAnyAttachments = rows.some(
        (row) => (attachmentsByEventSeq.get(row.seq)?.length ?? 0) > 0,
      );
      if (!hasAnyAttachments) return { role: "user" as const, content };

      const parts: PromptMessagePart[] = [{ type: "text", text: header }];
      appendRowGroupToParts(
        parts,
        rows,
        attachmentsByEventSeq,
        voicesByEventSeq,
        true,
        promptEpoch,
      );
      return { role: "user" as const, content, parts };
    });
  }

  planCompaction(
    threadKey: string,
    options?: PlanCompactionOptions,
  ): CompactionPlan | null {
    const budgets = this.getCurrentBudgets();
    const ratio = options?.thresholdRatio;
    const useSoft =
      ratio !== undefined && Number.isFinite(ratio) && ratio > 0 && ratio < 1;
    const useEmergency =
      ratio !== undefined && Number.isFinite(ratio) && ratio > 1;

    return this.withThread(threadKey, null, (thread) => {
      const ctx = this.loadThreadContext(threadKey, thread.start_seq);
      const rows =
        options?.upToSeq !== undefined
          ? ctx.rows.filter((row) => row.seq <= options.upToSeq!)
          : ctx.rows;
      const { archive: activeArchive, episodes: activeEpisodes } = ctx;
      const renderedMessages = buildSnapshotMessages(
        activeArchive,
        activeEpisodes,
        rows,
        ctx.attachmentsByEventSeq,
        ctx.voicesByEventSeq,
      );
      const totalActiveImages = rows.reduce(
        (sum, row) =>
          sum + (ctx.attachmentsByEventSeq.get(row.seq)?.length ?? 0),
        0,
      );
      const totalChars =
        renderedMessages.reduce((sum, msg) => sum + msg.content.length, 0) +
        totalActiveImages * budgets.effectiveImageWeight;
      const activeSummaryChars =
        (activeArchive?.content.length ?? 0) +
        activeEpisodes.reduce((sum, ep) => sum + ep.content.length, 0);

      const softCharThreshold = useSoft
        ? Math.max(1, Math.floor(budgets.maxContextChars * ratio))
        : null;
      const softImageThreshold = useSoft
        ? Math.min(
            budgets.maxActiveImages + 1,
            Math.max(2, Math.ceil(budgets.maxActiveImages * ratio)),
          )
        : null;
      const exceedsRawThreshold =
        softCharThreshold !== null && softImageThreshold !== null
          ? totalChars >= softCharThreshold ||
            totalActiveImages >= softImageThreshold
          : useEmergency
            ? totalChars > Math.floor(budgets.maxContextChars * ratio) ||
              (budgets.maxActiveImages > 0 &&
                totalActiveImages > Math.ceil(budgets.maxActiveImages * ratio))
            : totalChars > budgets.maxContextChars ||
              totalActiveImages > budgets.maxActiveImages;
      const needsRawCompaction = exceedsRawThreshold && rows.length > 1;
      const canFoldArchive =
        activeEpisodes.length >= 2 ||
        (activeEpisodes.length === 1 &&
          activeArchive !== null &&
          activeSummaryChars > budgets.maxSummaryChars);
      const needsArchiveFold =
        budgets.maxSummaryChars === 0
          ? activeArchive !== null || activeEpisodes.length > 0
          : (activeEpisodes.length > budgets.maxRecentSummaries ||
              activeSummaryChars > budgets.maxSummaryChars) &&
            canFoldArchive;

      if (!needsRawCompaction && !needsArchiveFold) return null;

      let evictedEvents: CompactionEvent[] = [];
      let nextStartSeq = thread.start_seq;

      if (needsRawCompaction) {
        const effectiveCharLimit =
          softCharThreshold !== null
            ? Math.max(0, softCharThreshold - 1)
            : budgets.maxContextChars;
        const retainTarget =
          budgets.maxSummaryChars === 0
            ? Math.min(budgets.retainContextChars, effectiveCharLimit)
            : Math.min(
                budgets.retainContextChars,
                Math.max(
                  0,
                  effectiveCharLimit -
                    budgets.maxSummaryChars -
                    budgets.memoryOverheadChars,
                ),
              );
        const baseRetainImages = Math.max(
          1,
          Math.floor(budgets.maxActiveImages * 0.5),
        );
        const retainImageTarget =
          softImageThreshold !== null
            ? Math.max(0, Math.min(baseRetainImages, softImageThreshold - 1))
            : baseRetainImages;
        const cutIndex = findCompactionCutIndex(
          rows,
          ctx.attachmentsByEventSeq,
          ctx.voicesByEventSeq,
          retainTarget,
          retainImageTarget,
          budgets.effectiveImageWeight,
        );
        evictedEvents = rows.slice(0, cutIndex).map((row) => ({
          seq: row.seq,
          role: row.role,
          content: renderEventContentWithVoices(
            row.content,
            ctx.voicesByEventSeq.get(row.seq) ?? [],
          ),
        }));
        nextStartSeq = rows[cutIndex]!.seq;
      }

      return {
        threadKey,
        expectedEpoch: thread.epoch,
        expectedStartSeq: thread.start_seq,
        nextStartSeq,
        evictedEvents,
        activeArchive,
        activeEpisodes,
        budgets: {
          maxContextChars: budgets.maxContextChars,
          retainContextChars: budgets.retainContextChars,
          maxSummaryChars: budgets.maxSummaryChars,
          maxRecentSummaries: budgets.maxRecentSummaries,
        },
      };
    });
  }

  commitCompaction(commit: CompactionCommit): CompactionCommitResult {
    return runWriteTransaction(this.db, () => {
      const thread = this.stmts.selectThread.get(commit.threadKey);
      if (
        !thread ||
        thread.epoch !== commit.expectedEpoch ||
        thread.start_seq !== commit.expectedStartSeq
      ) {
        return { committed: false, epoch: thread?.epoch ?? 1 };
      }

      const nextEpoch = thread.epoch + 1;
      const now = Date.now();
      this.stmts.updateThreadCompaction.run(
        nextEpoch,
        commit.nextStartSeq,
        now,
        commit.threadKey,
      );
      for (const id of commit.supersedeIds) {
        this.stmts.supersedeCompaction.run(nextEpoch, id, commit.threadKey);
      }
      for (const s of commit.insertSummaries) {
        this.stmts.insertCompaction.run(
          commit.threadKey,
          s.tier,
          s.seqFrom,
          s.seqTo,
          s.content,
          nextEpoch,
          now,
        );
      }
      return { committed: true, epoch: nextEpoch };
    });
  }

  ping(): boolean {
    try {
      return (
        this.db.query<{ ok: number }, []>("SELECT 1 AS ok").get()?.ok === 1
      );
    } catch {
      return false;
    }
  }

  close(): void {
    this.db.close();
  }
}

function mapAttachmentRow(row: AttachmentRow): StoredAttachment {
  return {
    id: row.id,
    eventSeq: row.event_seq,
    telegramMessageId: row.telegram_message_id ?? undefined,
    originTelegramMessageId: row.origin_telegram_message_id ?? undefined,
    sourceRole: row.source_role ?? undefined,
    kind: row.kind,
    fileId: row.file_id,
    fileUniqueId: row.file_unique_id,
    mimeType: row.mime_type ?? undefined,
    fileName: row.file_name ?? undefined,
    width: row.width ?? undefined,
    height: row.height ?? undefined,
    fileSize: row.file_size ?? undefined,
    hasSpoiler: row.has_spoiler !== 0,
    mediaGroupId: row.media_group_id ?? undefined,
  };
}

function mapVoiceRow(row: VoiceRow): StoredVoice {
  return {
    id: row.id,
    eventSeq: row.event_seq,
    threadKey: row.thread_key,
    telegramMessageId: row.telegram_message_id ?? undefined,
    eventCreatedAt: row.event_created_at,
    fileId: row.file_id,
    fileUniqueId: row.file_unique_id,
    duration: row.duration,
    fileSize: row.file_size ?? undefined,
    mimeType: row.mime_type ?? undefined,
    originTelegramMessageId: row.origin_telegram_message_id ?? undefined,
    sourceRole: row.source_role,
    supersededBySeq: row.superseded_by_seq ?? undefined,
    transcriptText: row.transcript_text,
    transcriptStatus: row.transcript_status,
    transcriptError: row.transcript_error,
    transcriptAttempts: row.transcript_attempts,
    prefixRenderedLine: row.prefix_rendered_line,
    prefixRenderedEpoch: row.prefix_rendered_epoch,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function formatVoiceDuration(durationSec: number): string {
  const totalSeconds =
    Number.isFinite(durationSec) && durationSec > 0
      ? Math.floor(durationSec)
      : 0;
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

const VOICE_ROLE_LABELS: Record<AttachmentSourceRole, string> = {
  primary: "voice",
  reply: "replied voice",
  external_reply: "quoted voice",
};

function formatSkippedVoiceReason(transcriptError: string | null): string {
  const normalized = transcriptError?.trim().toLowerCase() ?? "";
  if (
    !normalized ||
    normalized === "no_speech" ||
    normalized.includes("no speech") ||
    normalized.includes("empty")
  ) {
    return "no speech";
  }
  if (
    normalized === "too_long" ||
    normalized.includes("too long") ||
    normalized.includes("duration")
  ) {
    return "too long to transcribe";
  }
  if (
    normalized === "too_large" ||
    normalized.includes("too large") ||
    normalized.includes("size") ||
    normalized.includes("bytes")
  ) {
    return "too large to transcribe";
  }
  return "not transcribed";
}

type VoiceFormatFields = Pick<
  StoredVoice,
  | "duration"
  | "sourceRole"
  | "transcriptStatus"
  | "transcriptText"
  | "transcriptError"
>;

function formatVoiceLine(voice: VoiceFormatFields): string {
  const prefix = `${VOICE_ROLE_LABELS[voice.sourceRole]} ${formatVoiceDuration(voice.duration)}`;
  switch (voice.transcriptStatus) {
    case "pending":
      return `[${prefix}]`;
    case "done": {
      const sanitized = sanitizeVoiceTranscript(voice.transcriptText ?? "");
      return sanitized
        ? `[${prefix}]: ${sanitized}`
        : `[${prefix} (no speech)]`;
    }
    case "skipped": {
      if (voice.transcriptError === VOICE_CAPTION_SKIP_REASON) {
        const sanitized = sanitizeVoiceTranscript(voice.transcriptText ?? "");
        return sanitized ? `[${prefix}]: ${sanitized}` : `[${prefix}]`;
      }
      return `[${prefix} (${formatSkippedVoiceReason(voice.transcriptError)})]`;
    }
    case "failed_permanent":
    case "failed_transient":
      return `[${prefix} (transcription unavailable)]`;
  }
}

export function renderEventContentWithVoices(
  baseContent: string,
  voices: readonly (VoiceFormatFields &
    Pick<StoredVoice, "prefixRenderedLine" | "prefixRenderedEpoch">)[],
  promptEpoch?: number,
): string {
  if (voices.length === 0) return baseContent;
  const voiceLines = voices.map((voice) =>
    promptEpoch !== undefined &&
    voice.prefixRenderedLine != null &&
    voice.prefixRenderedEpoch === promptEpoch
      ? voice.prefixRenderedLine
      : formatVoiceLine(voice),
  );
  if (!baseContent) return voiceLines.join("\n");
  if (baseContent.endsWith(":")) {
    const first = `${baseContent} ${voiceLines[0]!}`;
    return voiceLines.length > 1
      ? `${first}\n${voiceLines.slice(1).join("\n")}`
      : first;
  }
  return `${baseContent}\n${voiceLines.join("\n")}`;
}

function mapCompactionRow(row: CompactionRow): StoredCompaction {
  return {
    id: row.id,
    tier: row.tier,
    seqFrom: row.seq_from,
    seqTo: row.seq_to,
    content: row.content,
    createdEpoch: row.created_epoch,
  };
}

function partitionCompactions(compactions: readonly StoredCompaction[]): {
  archive: StoredCompaction | null;
  episodes: StoredCompaction[];
} {
  let archive: StoredCompaction | null = null;
  const episodes: StoredCompaction[] = [];
  for (const c of compactions) {
    if (c.tier === 2) archive ??= c;
    else episodes.push(c);
  }
  return { archive, episodes };
}

function formatMemoryBlock(
  archive: StoredCompaction | null,
  episodes: readonly StoredCompaction[],
): string {
  if (!archive && episodes.length === 0) return "";
  const sections: string[] = [];
  if (archive) sections.push(`[Earlier background]\n${archive.content}`);
  if (episodes.length > 0) {
    const formatted = episodes
      .map((ep, i) => `(Episode ${i + 1})\n${ep.content}`)
      .join("\n\n");
    sections.push(`[Recent episodes (oldest to newest)]\n${formatted}`);
  }
  return [
    "[Conversation memory — earlier messages compacted for context]",
    sections.join("\n\n"),
    "[End of conversation memory]",
  ].join("\n");
}

function makeEmptyCompaction(
  id: number,
  tier: CompactionTier,
): StoredCompaction {
  return { id, tier, seqFrom: 0, seqTo: 0, content: "", createdEpoch: 0 };
}

function computeMaxMemoryFormattingOverhead(
  maxRecentSummaries: number,
): number {
  // +2 accounts for the "\n\n" separator before the first retained raw user message.
  return (
    formatMemoryBlock(
      makeEmptyCompaction(0, 2),
      Array.from({ length: maxRecentSummaries }, (_, i) =>
        makeEmptyCompaction(i + 1, 1),
      ),
    ).length + 2
  );
}

function buildSnapshotMessages(
  archive: StoredCompaction | null,
  episodes: readonly StoredCompaction[],
  rows: readonly EventRow[],
  attachmentsByEventSeq: ReadonlyMap<number, readonly StoredAttachment[]>,
  voicesByEventSeq: ReadonlyMap<number, readonly StoredVoice[]>,
  promptEpoch?: number,
): PromptMessage[] {
  const messages = coalescePromptMessages(
    rows,
    attachmentsByEventSeq,
    voicesByEventSeq,
    promptEpoch,
  );
  const memoryBlock = formatMemoryBlock(archive, episodes);
  if (!memoryBlock) return messages;

  const first = messages[0];
  if (first?.role === "user") {
    first.content = `${memoryBlock}\n\n${first.content}`;
    if (first.parts !== undefined) {
      const firstPart = first.parts[0];
      if (firstPart?.type === "text") {
        firstPart.text = `${memoryBlock}\n\n${firstPart.text}`;
      } else {
        first.parts.unshift({ type: "text", text: memoryBlock });
      }
    }
  } else {
    messages.unshift({ role: "user", content: memoryBlock });
  }
  return messages;
}

function getRenderedRowContent(
  row: Pick<EventRow, "seq" | "content">,
  voicesByEventSeq: ReadonlyMap<number, readonly StoredVoice[]>,
  promptEpoch?: number,
): string {
  const voices = voicesByEventSeq.get(row.seq);
  return voices?.length
    ? renderEventContentWithVoices(row.content, voices, promptEpoch)
    : row.content;
}

function findCompactionCutIndex(
  rows: readonly EventRow[],
  attachmentsByEventSeq: ReadonlyMap<number, readonly StoredAttachment[]>,
  voicesByEventSeq: ReadonlyMap<number, readonly StoredVoice[]>,
  retainTarget: number,
  retainImageTarget: number,
  effectiveImageWeight: number,
): number {
  const lastIndex = rows.length - 1;
  let minCutIndex = lastIndex;
  const lastRow = rows[lastIndex]!;
  let suffixImages = attachmentsByEventSeq.get(lastRow.seq)?.length ?? 0;
  let suffixChars =
    getRenderedRowContent(lastRow, voicesByEventSeq).length +
    suffixImages * effectiveImageWeight;

  if (suffixChars <= retainTarget && suffixImages <= retainImageTarget) {
    for (let i = lastIndex - 1; i >= 0; i -= 1) {
      const row = rows[i]!;
      const separatorChars =
        row.role === "user" && rows[i + 1]!.role === "user" ? 1 : 0;
      const imageCount = attachmentsByEventSeq.get(row.seq)?.length ?? 0;
      const len =
        getRenderedRowContent(row, voicesByEventSeq).length +
        separatorChars +
        imageCount * effectiveImageWeight;
      if (
        suffixChars + len > retainTarget ||
        suffixImages + imageCount > retainImageTarget
      ) {
        break;
      }
      suffixChars += len;
      suffixImages += imageCount;
      minCutIndex = i;
    }
  }

  if (minCutIndex === 0) minCutIndex = 1;
  for (let j = minCutIndex; j <= lastIndex; j += 1) {
    if (rows[j]!.role === "user") return j;
  }
  return minCutIndex;
}

function appendTextToParts(
  parts: PromptMessagePart[],
  text: string,
  separator = "\n",
): void {
  if (text.length === 0) return;
  const previousPart = parts.at(-1);
  if (previousPart?.type === "text") {
    previousPart.text = `${previousPart.text}${separator}${text}`;
  } else {
    parts.push({ type: "text", text });
  }
}

function appendRowGroupToParts(
  parts: PromptMessagePart[],
  rows: readonly EventRow[],
  attachmentsByEventSeq: ReadonlyMap<number, readonly StoredAttachment[]>,
  voicesByEventSeq: ReadonlyMap<number, readonly StoredVoice[]>,
  sanitize = false,
  promptEpoch?: number,
): void {
  for (const row of rows) {
    const rendered = getRenderedRowContent(row, voicesByEventSeq, promptEpoch);
    appendTextToParts(
      parts,
      sanitize ? sanitizeSectionContent(rendered) : rendered,
      "\n",
    );
    for (const attachment of attachmentsByEventSeq.get(row.seq) ?? []) {
      parts.push({ type: "image", attachment });
    }
  }
}

function coalescePromptMessages(
  rows: readonly EventRow[],
  attachmentsByEventSeq: ReadonlyMap<number, readonly StoredAttachment[]>,
  voicesByEventSeq: ReadonlyMap<number, readonly StoredVoice[]>,
  promptEpoch?: number,
): PromptMessage[] {
  const groups: EventRow[][] = [];
  for (const row of rows) {
    const lastGroup = groups.at(-1);
    if (row.role === "user" && lastGroup?.[0]!.role === "user") {
      lastGroup.push(row);
    } else {
      groups.push([row]);
    }
  }

  const renderRows = (list: readonly EventRow[], sanitize: boolean): string =>
    list
      .map((row) => {
        const rendered = getRenderedRowContent(
          row,
          voicesByEventSeq,
          promptEpoch,
        );
        return sanitize ? sanitizeSectionContent(rendered) : rendered;
      })
      .join("\n");

  return groups.map((group) => {
    const role = group[0]!.role;
    const hasAnyAttachments = group.some(
      (row) => (attachmentsByEventSeq.get(row.seq)?.length ?? 0) > 0,
    );
    const lastRow = group.at(-1);

    if (role === "user" && lastRow?.is_trigger === 1) {
      const backgroundRows: EventRow[] = [];
      const triggerRows: EventRow[] = [];
      if (lastRow.trigger_group !== null) {
        for (const row of group) {
          if (
            row.is_trigger === 1 &&
            row.trigger_group === lastRow.trigger_group
          ) {
            triggerRows.push(row);
          } else {
            backgroundRows.push(row);
          }
        }
      } else {
        backgroundRows.push(...group.slice(0, -1));
        triggerRows.push(lastRow);
      }

      const triggerLines = renderRows(triggerRows, true);
      const content =
        backgroundRows.length > 0
          ? `[Background group chat]\n${renderRows(backgroundRows, true)}\n\n[Triggering message]\n${triggerLines}`
          : `[Triggering message]\n${triggerLines}`;
      if (!hasAnyAttachments) return { role, content };

      const parts: PromptMessagePart[] = [];
      if (backgroundRows.length > 0) {
        parts.push({ type: "text", text: "[Background group chat]" });
        appendRowGroupToParts(
          parts,
          backgroundRows,
          attachmentsByEventSeq,
          voicesByEventSeq,
          true,
          promptEpoch,
        );
      }
      appendTextToParts(parts, "[Triggering message]", "\n\n");
      appendRowGroupToParts(
        parts,
        triggerRows,
        attachmentsByEventSeq,
        voicesByEventSeq,
        true,
        promptEpoch,
      );
      return { role, content, parts };
    }

    const shouldSanitize = role === "user";
    const content = renderRows(group, shouldSanitize);
    if (!hasAnyAttachments) return { role, content };

    const parts: PromptMessagePart[] = [];
    appendRowGroupToParts(
      parts,
      group,
      attachmentsByEventSeq,
      voicesByEventSeq,
      shouldSanitize,
      promptEpoch,
    );
    return { role, content, parts };
  });
}
