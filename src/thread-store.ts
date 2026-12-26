import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SYNTHETIC_TELEGRAM_SENDER_IDS } from "./access-control.ts";
import {
  sanitizeSectionContent,
  sanitizeVoiceTranscript,
} from "./prompt-sanitize.ts";

export const DEFAULT_DATABASE_PATH = "./data/vesper.sqlite";
export const DEFAULT_MAX_CONTEXT_CHARS = 120_000;
export const DEFAULT_MAX_RECENT_SUMMARIES = 4;
export const DEFAULT_MAX_ACTIVE_IMAGES = 6;
const DEFAULT_IMAGE_CONTEXT_CHAR_WEIGHT = 4_000;

export type ChatEventKind = "message" | "edit" | "assistant";
export type ChatEventRole = "user" | "assistant";
export type CompactionTier = 1 | 2;
export type ImageAttachmentKind =
  "photo" | "document" | "document_thumbnail" | "sticker";
export type AttachmentSourceRole = "primary" | "reply" | "external_reply";
export type VoiceTranscriptStatus =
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

export interface ThreadSummary {
  threadKey: string;
  chatId: number;
  topicId: number | null;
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

export interface StoredCompaction {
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

interface ThreadListRow {
  thread_key: string;
  epoch: number;
  start_seq: number;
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

interface ResolvedStoreBudgets {
  maxContextChars: number;
  retainContextChars: number;
  maxSummaryChars: number;
  maxRecentSummaries: number;
  maxActiveImages: number;
  effectiveImageWeight: number;
  memoryOverheadChars: number;
}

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
    imageContextCharWeight !== undefined
      ? imageContextCharWeight
      : Math.min(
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

export function parseThreadKey(threadKey: string): {
  chatId: number;
  topicId: number | null;
} {
  const colonIndex = threadKey.indexOf(":");
  if (colonIndex === -1) {
    return { chatId: Number(threadKey), topicId: null };
  }
  return {
    chatId: Number(threadKey.slice(0, colonIndex)),
    topicId: Number(threadKey.slice(colonIndex + 1)),
  };
}

interface EventRow {
  seq: number;
  role: ChatEventRole;
  content: string;
  is_trigger: number;
  trigger_group: string | null;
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

export function getThreadKey(message: {
  chat: { id: number };
  is_topic_message?: boolean | undefined;
  message_thread_id?: number | undefined;
}): string {
  if (message.is_topic_message && message.message_thread_id !== undefined) {
    return `${message.chat.id}:${message.message_thread_id}`;
  }
  return `${message.chat.id}`;
}

export class ChatThreadStore {
  private readonly db: Database;
  private readonly staticBudgets: ResolvedStoreBudgets;
  private readonly getBudgetsFn:
    (() => Omit<ChatThreadStoreOptions, "getBudgets">) | undefined;
  private readonly insertEventStmt: Statement<
    never,
    [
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
    ]
  >;
  private readonly insertAttachmentStmt: Statement<
    never,
    [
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
    ]
  >;
  private readonly insertVoiceStmt: Statement<
    never,
    [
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
      number,
    ]
  >;
  private readonly upsertThreadStmt: Statement<
    never,
    [string, number, string | null]
  >;
  private readonly selectEventThreadKeyStmt: Statement<
    { thread_key: string },
    [number]
  >;
  private readonly selectMaxAttachmentSortOrderStmt: Statement<
    { max_sort_order: number | null },
    [number]
  >;
  private readonly selectThreadStmt: Statement<ThreadRow, [string]>;
  private readonly selectLastAssistantSeqStmt: Statement<
    { max_seq: number | null },
    [string, number]
  >;
  private readonly selectLastAssistantTimestampStmt: Statement<
    { created_at: number },
    [string]
  >;
  private readonly selectAllThreadsStmt: Statement<ThreadListRow, []>;
  private readonly selectThreadMetaStmt: Statement<ThreadListRow, [string]>;
  private readonly selectEventsStmt: Statement<EventRow, [string, number]>;
  private readonly selectTotalEventCountStmt: Statement<
    { count: number },
    [string]
  >;
  private readonly selectRecentEventsStmt: Statement<
    RecentEventRow,
    [string, number, number]
  >;
  private readonly selectRecentWindowEventsStmt: Statement<
    RecentWindowEventRow,
    [string, number, number]
  >;
  private readonly selectAttachmentsStmt: Statement<
    AttachmentRow,
    [string, number]
  >;
  private readonly selectPromptAttachmentsStmt: Statement<
    AttachmentRow,
    [string, number, number]
  >;
  private readonly selectActiveMessageAttachmentsStmt: Statement<
    AttachmentRow,
    [string, number, number]
  >;
  private readonly supersedeMessageAttachmentsStmt: Statement<
    never,
    [
      number,
      number | null,
      number | null,
      number,
      string,
      number,
      number,
      number,
    ]
  >;
  private readonly hasActiveAttachmentStmt: Statement<
    { found: number },
    [string, number, number]
  >;
  private readonly selectVoicesForThreadStmt: Statement<
    VoiceRow,
    [string, number]
  >;
  private readonly selectPromptVoicesStmt: Statement<
    VoiceRow,
    [string, number, number]
  >;
  private readonly selectVoiceByIdStmt: Statement<VoiceRow, [number]>;
  private readonly selectVoicesForEventSeqStmt: Statement<VoiceRow, [number]>;
  private readonly selectActiveMessageVoicesStmt: Statement<
    VoiceRow,
    [string, number, number]
  >;
  private readonly hasActiveVoiceStmt: Statement<
    { found: number },
    [string, number, number]
  >;
  private readonly supersedeMessageVoicesStmt: Statement<
    never,
    [
      number,
      number | null,
      number | null,
      number,
      string,
      number,
      number,
      number,
    ]
  >;
  private readonly selectCachedTranscriptStmt: Statement<
    { transcript_text: string },
    [string, string]
  >;
  private readonly updateVoiceTranscriptionExplicitStmt: Statement<
    never,
    [
      VoiceTranscriptStatus,
      string | null,
      string | null,
      number,
      number,
      number,
    ]
  >;
  private readonly updateVoiceTranscriptionIncrementStmt: Statement<
    never,
    [
      VoiceTranscriptStatus,
      string | null,
      string | null,
      number,
      number,
      number,
    ]
  >;
  private readonly updateVoiceTranscriptionPreserveExplicitStmt: Statement<
    never,
    [
      VoiceTranscriptStatus,
      string | null,
      string | null,
      number,
      number,
      number,
      string,
      number,
      number,
    ]
  >;
  private readonly updateVoiceTranscriptionPreserveIncrementStmt: Statement<
    never,
    [
      VoiceTranscriptStatus,
      string | null,
      string | null,
      number,
      number,
      number,
      string,
      number,
      number,
    ]
  >;
  private readonly deleteThreadVoicesStmt: Statement<never, [string]>;
  private readonly selectActiveCompactionsStmt: Statement<
    CompactionRow,
    [string]
  >;
  private readonly updateThreadCompactionStmt: Statement<
    never,
    [number, number, number, string]
  >;
  private readonly supersedeCompactionStmt: Statement<
    never,
    [number, number, string]
  >;
  private readonly insertCompactionStmt: Statement<
    never,
    [string, CompactionTier, number, number, string, number, number]
  >;
  private readonly deleteThreadAttachmentsStmt: Statement<never, [string]>;
  private readonly deleteThreadEventsStmt: Statement<never, [string]>;
  private readonly deleteThreadCompactionsStmt: Statement<never, [string]>;
  private readonly selectMaxSeqStmt: Statement<{ max_seq: number | null }, []>;
  private readonly selectStatsStmt: Statement<
    {
      thread_count: number;
      event_count: number;
      attachment_count: number;
      active_compaction_count: number;
    },
    []
  >;
  private readonly selectKnownUsersStmt: Statement<KnownUserRow, number[]>;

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
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.db.run("PRAGMA busy_timeout = 5000;");

    this.db.run(`
      CREATE TABLE IF NOT EXISTS chat_threads (
        thread_key TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 1,
        start_seq INTEGER NOT NULL DEFAULT 1,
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
        is_trigger INTEGER NOT NULL DEFAULT 0,
        trigger_group TEXT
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
        sort_order INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL CHECK(kind IN ('photo', 'document', 'document_thumbnail', 'sticker')),
        file_id TEXT NOT NULL,
        file_unique_id TEXT NOT NULL,
        mime_type TEXT,
        file_name TEXT,
        width INTEGER,
        height INTEGER,
        file_size INTEGER,
        has_spoiler INTEGER NOT NULL DEFAULT 0,
        media_group_id TEXT,
        superseded_by_seq INTEGER,
        prefix_preserved_epoch INTEGER,
        origin_telegram_message_id INTEGER,
        source_role TEXT CHECK(source_role IN ('primary', 'reply', 'external_reply'))
      );

      CREATE INDEX IF NOT EXISTS idx_chat_event_attachments_event_seq
        ON chat_event_attachments (event_seq, sort_order);

      CREATE TABLE IF NOT EXISTS chat_event_voices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_seq INTEGER NOT NULL,
        thread_key TEXT NOT NULL,
        file_id TEXT NOT NULL,
        file_unique_id TEXT NOT NULL,
        duration INTEGER NOT NULL,
        file_size INTEGER,
        mime_type TEXT,
        origin_telegram_message_id INTEGER,
        source_role TEXT NOT NULL DEFAULT 'primary' CHECK(source_role IN ('primary', 'reply', 'external_reply')),
        superseded_by_seq INTEGER,
        prefix_preserved_epoch INTEGER,
        transcript_text TEXT,
        transcript_status TEXT NOT NULL DEFAULT 'pending' CHECK(transcript_status IN ('pending', 'done', 'skipped', 'failed_permanent', 'failed_transient')),
        transcript_error TEXT,
        transcript_attempts INTEGER NOT NULL DEFAULT 0,
        prefix_rendered_line TEXT,
        prefix_rendered_epoch INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (event_seq) REFERENCES chat_events(seq) ON DELETE CASCADE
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
        created_epoch INTEGER NOT NULL,
        superseded_epoch INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_compactions_active
        ON chat_compactions (thread_key, tier, seq_from)
        WHERE superseded_epoch IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_compactions_active_archive
        ON chat_compactions (thread_key)
        WHERE tier = 2 AND superseded_epoch IS NULL;
    `);

    // Additive migration for databases created before `chat_title` existed.
    const threadColumns = this.db
      .prepare<{ name: string }, []>("PRAGMA table_info(chat_threads)")
      .all();
    if (!threadColumns.some((column) => column.name === "chat_title")) {
      this.db.run("ALTER TABLE chat_threads ADD COLUMN chat_title TEXT;");
    }

    // Additive migration for databases created before `is_trigger` existed.
    const eventColumns = this.db
      .prepare<{ name: string }, []>("PRAGMA table_info(chat_events)")
      .all();
    if (!eventColumns.some((column) => column.name === "is_trigger")) {
      this.db.run(
        "ALTER TABLE chat_events ADD COLUMN is_trigger INTEGER NOT NULL DEFAULT 0;",
      );
    }

    // Additive migration for databases created before `trigger_group` existed.
    if (!eventColumns.some((column) => column.name === "trigger_group")) {
      this.db.run("ALTER TABLE chat_events ADD COLUMN trigger_group TEXT;");
    }

    // Additive migrations for attachment provenance and superseding columns.
    const attachmentColumns = this.db
      .prepare<{ name: string }, []>(
        "PRAGMA table_info(chat_event_attachments)",
      )
      .all();
    if (
      !attachmentColumns.some((column) => column.name === "superseded_by_seq")
    ) {
      this.db.run(
        "ALTER TABLE chat_event_attachments ADD COLUMN superseded_by_seq INTEGER;",
      );
    }
    if (
      !attachmentColumns.some(
        (column) => column.name === "origin_telegram_message_id",
      )
    ) {
      this.db.run(
        "ALTER TABLE chat_event_attachments ADD COLUMN origin_telegram_message_id INTEGER;",
      );
    }
    if (!attachmentColumns.some((column) => column.name === "source_role")) {
      this.db.run(
        "ALTER TABLE chat_event_attachments ADD COLUMN source_role TEXT CHECK(source_role IN ('primary', 'reply', 'external_reply'));",
      );
    }
    if (
      !attachmentColumns.some(
        (column) => column.name === "prefix_preserved_epoch",
      )
    ) {
      this.db.run(
        "ALTER TABLE chat_event_attachments ADD COLUMN prefix_preserved_epoch INTEGER;",
      );
    }

    // Additive migrations for prompt-prefix preservation columns on voices.
    const voiceColumns = this.db
      .prepare<{ name: string }, []>("PRAGMA table_info(chat_event_voices)")
      .all();
    if (
      !voiceColumns.some((column) => column.name === "prefix_preserved_epoch")
    ) {
      this.db.run(
        "ALTER TABLE chat_event_voices ADD COLUMN prefix_preserved_epoch INTEGER;",
      );
    }
    if (
      !voiceColumns.some((column) => column.name === "prefix_rendered_line")
    ) {
      this.db.run(
        "ALTER TABLE chat_event_voices ADD COLUMN prefix_rendered_line TEXT;",
      );
    }
    if (
      !voiceColumns.some((column) => column.name === "prefix_rendered_epoch")
    ) {
      this.db.run(
        "ALTER TABLE chat_event_voices ADD COLUMN prefix_rendered_epoch INTEGER;",
      );
    }

    this.insertEventStmt = this.db.prepare(`
      INSERT OR IGNORE INTO chat_events (
        thread_key,
        kind,
        role,
        content,
        telegram_message_id,
        reply_to_message_id,
        sender_id,
        sender_name,
        created_at,
        is_trigger,
        trigger_group
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.insertAttachmentStmt = this.db.prepare(`
      INSERT INTO chat_event_attachments (
        event_seq,
        sort_order,
        kind,
        file_id,
        file_unique_id,
        mime_type,
        file_name,
        width,
        height,
        file_size,
        has_spoiler,
        media_group_id,
        origin_telegram_message_id,
        source_role
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.insertVoiceStmt = this.db.prepare(`
      INSERT INTO chat_event_voices (
        event_seq,
        thread_key,
        file_id,
        file_unique_id,
        duration,
        file_size,
        mime_type,
        origin_telegram_message_id,
        source_role,
        transcript_text,
        transcript_status,
        transcript_error,
        transcript_attempts,
        prefix_rendered_line,
        prefix_rendered_epoch,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.upsertThreadStmt = this.db.prepare(`
      INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at, chat_title)
      VALUES (?, 1, 1, ?, ?)
      ON CONFLICT(thread_key) DO UPDATE SET
        updated_at = excluded.updated_at,
        chat_title = COALESCE(excluded.chat_title, chat_threads.chat_title)
    `);

    this.selectEventThreadKeyStmt = this.db.prepare(
      "SELECT thread_key FROM chat_events WHERE seq = ? LIMIT 1",
    );

    this.selectMaxAttachmentSortOrderStmt = this.db.prepare(
      "SELECT MAX(sort_order) AS max_sort_order FROM chat_event_attachments WHERE event_seq = ?",
    );

    this.selectThreadStmt = this.db.prepare(
      "SELECT epoch, start_seq FROM chat_threads WHERE thread_key = ?",
    );

    this.selectLastAssistantSeqStmt = this.db.prepare(`
      SELECT MAX(seq) AS max_seq
      FROM chat_events
      WHERE thread_key = ? AND seq >= ? AND role = 'assistant'
    `);

    this.selectLastAssistantTimestampStmt = this.db.prepare(`
      SELECT created_at
      FROM chat_events
      WHERE thread_key = ? AND role = 'assistant'
      ORDER BY seq DESC
      LIMIT 1
    `);

    this.selectAllThreadsStmt = this.db.prepare(`
      SELECT thread_key, epoch, start_seq, updated_at, chat_title
      FROM chat_threads
      ORDER BY updated_at DESC, thread_key ASC
    `);

    this.selectThreadMetaStmt = this.db.prepare(`
      SELECT thread_key, epoch, start_seq, updated_at, chat_title
      FROM chat_threads
      WHERE thread_key = ?
    `);

    this.selectEventsStmt = this.db.prepare(
      "SELECT seq, role, content, is_trigger, trigger_group FROM chat_events WHERE thread_key = ? AND seq >= ? ORDER BY seq ASC",
    );

    this.selectTotalEventCountStmt = this.db.prepare(
      "SELECT COUNT(*) AS count FROM chat_events WHERE thread_key = ?",
    );

    this.selectRecentEventsStmt = this.db.prepare(`
      SELECT
        e.seq,
        e.kind,
        e.role,
        e.sender_name,
        e.content,
        e.created_at,
        (
          SELECT COUNT(*)
          FROM chat_event_attachments a
          WHERE a.event_seq = e.seq AND a.superseded_by_seq IS NULL
        ) AS attachment_count
      FROM chat_events e
      WHERE e.thread_key = ? AND e.seq >= ?
      ORDER BY e.seq DESC
      LIMIT ?
    `);

    this.selectRecentWindowEventsStmt = this.db.prepare(`
      SELECT
        e.seq,
        e.kind,
        e.role,
        e.content,
        e.telegram_message_id,
        e.reply_to_message_id,
        e.sender_id,
        e.sender_name,
        e.created_at,
        (
          SELECT a.kind
          FROM chat_event_attachments a
          WHERE a.event_seq = e.seq
            AND a.superseded_by_seq IS NULL
            AND (a.source_role IS NULL OR a.source_role = 'primary')
          ORDER BY a.sort_order ASC, a.id ASC
          LIMIT 1
        ) AS primary_attachment_kind,
        (
          SELECT 1
          FROM chat_event_voices v
          WHERE v.event_seq = e.seq
            AND v.superseded_by_seq IS NULL
            AND v.source_role = 'primary'
          LIMIT 1
        ) AS has_primary_voice,
        (
          SELECT v.file_unique_id
          FROM chat_event_voices v
          WHERE v.event_seq = e.seq
            AND v.superseded_by_seq IS NULL
            AND v.source_role = 'primary'
          ORDER BY v.id ASC
          LIMIT 1
        ) AS primary_voice_file_unique_id,
        (
          SELECT v.transcript_text
          FROM chat_event_voices v
          WHERE v.event_seq = e.seq
            AND v.superseded_by_seq IS NULL
            AND v.source_role = 'primary'
            AND v.transcript_status = 'done'
            AND v.transcript_text IS NOT NULL
          ORDER BY v.id ASC
          LIMIT 1
        ) AS primary_voice_transcript
      FROM chat_events e
      WHERE e.thread_key = ? AND e.seq >= ?
      ORDER BY e.seq DESC
      LIMIT ?
    `);

    this.selectAttachmentsStmt = this.db.prepare(`
      SELECT
        a.id,
        a.event_seq,
        e.telegram_message_id,
        a.origin_telegram_message_id,
        a.source_role,
        a.kind,
        a.file_id,
        a.file_unique_id,
        a.mime_type,
        a.file_name,
        a.width,
        a.height,
        a.file_size,
        a.has_spoiler,
        a.media_group_id
      FROM chat_event_attachments a
      INNER JOIN chat_events e ON e.seq = a.event_seq
      WHERE e.thread_key = ? AND e.seq >= ? AND a.superseded_by_seq IS NULL
      ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC
    `);

    this.selectPromptAttachmentsStmt = this.db.prepare(`
      SELECT
        a.id,
        a.event_seq,
        e.telegram_message_id,
        a.origin_telegram_message_id,
        a.source_role,
        a.kind,
        a.file_id,
        a.file_unique_id,
        a.mime_type,
        a.file_name,
        a.width,
        a.height,
        a.file_size,
        a.has_spoiler,
        a.media_group_id
      FROM chat_event_attachments a
      INNER JOIN chat_events e ON e.seq = a.event_seq
      WHERE e.thread_key = ?
        AND e.seq >= ?
        AND (a.superseded_by_seq IS NULL OR a.prefix_preserved_epoch = ?)
      ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC
    `);

    this.selectActiveMessageAttachmentsStmt = this.db.prepare(`
      SELECT
        a.id,
        a.event_seq,
        e.telegram_message_id,
        a.origin_telegram_message_id,
        a.source_role,
        a.kind,
        a.file_id,
        a.file_unique_id,
        a.mime_type,
        a.file_name,
        a.width,
        a.height,
        a.file_size,
        a.has_spoiler,
        a.media_group_id
      FROM chat_event_attachments a
      INNER JOIN chat_events e ON e.seq = a.event_seq
      WHERE e.thread_key = ?
        AND e.seq >= ?
        AND e.telegram_message_id = ?
        AND a.superseded_by_seq IS NULL
        AND (a.source_role IS NULL OR a.source_role = 'primary')
      ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC
    `);

    this.supersedeMessageAttachmentsStmt = this.db.prepare(`
      UPDATE chat_event_attachments
      SET
        superseded_by_seq = ?,
        prefix_preserved_epoch = CASE
          WHEN ? IS NOT NULL AND event_seq < ? THEN ?
          ELSE prefix_preserved_epoch
        END
      WHERE superseded_by_seq IS NULL
        AND (source_role IS NULL OR source_role = 'primary')
        AND event_seq IN (
          SELECT seq
          FROM chat_events
          WHERE thread_key = ?
            AND seq >= ?
            AND telegram_message_id = ?
            AND seq != ?
        )
    `);

    this.hasActiveAttachmentStmt = this.db.prepare(`
      SELECT 1 AS found
      FROM chat_events e
      INNER JOIN chat_event_attachments a ON a.event_seq = e.seq
      WHERE e.thread_key = ?
        AND e.seq >= ?
        AND e.telegram_message_id = ?
        AND a.superseded_by_seq IS NULL
        AND (a.source_role IS NULL OR a.source_role = 'primary')
      LIMIT 1
    `);

    this.selectVoicesForThreadStmt = this.db.prepare(`
      SELECT
        v.id,
        v.event_seq,
        v.thread_key,
        e.telegram_message_id,
        e.created_at AS event_created_at,
        v.file_id,
        v.file_unique_id,
        v.duration,
        v.file_size,
        v.mime_type,
        v.origin_telegram_message_id,
        v.source_role,
        v.superseded_by_seq,
        v.transcript_text,
        v.transcript_status,
        v.transcript_error,
        v.transcript_attempts,
        v.prefix_rendered_line,
        v.prefix_rendered_epoch,
        v.created_at,
        v.updated_at
      FROM chat_event_voices v
      INNER JOIN chat_events e ON e.seq = v.event_seq
      WHERE v.thread_key = ? AND e.seq >= ? AND v.superseded_by_seq IS NULL
      ORDER BY v.event_seq ASC, v.id ASC
    `);

    this.selectPromptVoicesStmt = this.db.prepare(`
      SELECT
        v.id,
        v.event_seq,
        v.thread_key,
        e.telegram_message_id,
        e.created_at AS event_created_at,
        v.file_id,
        v.file_unique_id,
        v.duration,
        v.file_size,
        v.mime_type,
        v.origin_telegram_message_id,
        v.source_role,
        v.superseded_by_seq,
        v.transcript_text,
        v.transcript_status,
        v.transcript_error,
        v.transcript_attempts,
        v.prefix_rendered_line,
        v.prefix_rendered_epoch,
        v.created_at,
        v.updated_at
      FROM chat_event_voices v
      INNER JOIN chat_events e ON e.seq = v.event_seq
      WHERE v.thread_key = ?
        AND e.seq >= ?
        AND (v.superseded_by_seq IS NULL OR v.prefix_preserved_epoch = ?)
      ORDER BY v.event_seq ASC, v.id ASC
    `);

    this.selectVoiceByIdStmt = this.db.prepare(`
      SELECT
        v.id,
        v.event_seq,
        v.thread_key,
        e.telegram_message_id,
        e.created_at AS event_created_at,
        v.file_id,
        v.file_unique_id,
        v.duration,
        v.file_size,
        v.mime_type,
        v.origin_telegram_message_id,
        v.source_role,
        v.superseded_by_seq,
        v.transcript_text,
        v.transcript_status,
        v.transcript_error,
        v.transcript_attempts,
        v.prefix_rendered_line,
        v.prefix_rendered_epoch,
        v.created_at,
        v.updated_at
      FROM chat_event_voices v
      INNER JOIN chat_events e ON e.seq = v.event_seq
      WHERE v.id = ?
      LIMIT 1
    `);

    this.selectVoicesForEventSeqStmt = this.db.prepare(`
      SELECT
        v.id,
        v.event_seq,
        v.thread_key,
        e.telegram_message_id,
        e.created_at AS event_created_at,
        v.file_id,
        v.file_unique_id,
        v.duration,
        v.file_size,
        v.mime_type,
        v.origin_telegram_message_id,
        v.source_role,
        v.superseded_by_seq,
        v.transcript_text,
        v.transcript_status,
        v.transcript_error,
        v.transcript_attempts,
        v.prefix_rendered_line,
        v.prefix_rendered_epoch,
        v.created_at,
        v.updated_at
      FROM chat_event_voices v
      INNER JOIN chat_events e ON e.seq = v.event_seq
      WHERE v.event_seq = ? AND v.superseded_by_seq IS NULL
      ORDER BY v.id ASC
    `);

    this.selectActiveMessageVoicesStmt = this.db.prepare(`
      SELECT
        v.id,
        v.event_seq,
        v.thread_key,
        e.telegram_message_id,
        e.created_at AS event_created_at,
        v.file_id,
        v.file_unique_id,
        v.duration,
        v.file_size,
        v.mime_type,
        v.origin_telegram_message_id,
        v.source_role,
        v.superseded_by_seq,
        v.transcript_text,
        v.transcript_status,
        v.transcript_error,
        v.transcript_attempts,
        v.prefix_rendered_line,
        v.prefix_rendered_epoch,
        v.created_at,
        v.updated_at
      FROM chat_event_voices v
      INNER JOIN chat_events e ON e.seq = v.event_seq
      WHERE v.thread_key = ?
        AND e.seq >= ?
        AND e.telegram_message_id = ?
        AND v.superseded_by_seq IS NULL
        AND v.source_role = 'primary'
      ORDER BY v.event_seq ASC, v.id ASC
    `);

    this.hasActiveVoiceStmt = this.db.prepare(`
      SELECT 1 AS found
      FROM chat_events e
      INNER JOIN chat_event_voices v ON v.event_seq = e.seq
      WHERE v.thread_key = ?
        AND e.seq >= ?
        AND e.telegram_message_id = ?
        AND v.superseded_by_seq IS NULL
        AND v.source_role = 'primary'
      LIMIT 1
    `);

    this.supersedeMessageVoicesStmt = this.db.prepare(`
      UPDATE chat_event_voices
      SET
        superseded_by_seq = ?,
        prefix_preserved_epoch = CASE
          WHEN ? IS NOT NULL AND event_seq < ? THEN ?
          ELSE prefix_preserved_epoch
        END
      WHERE superseded_by_seq IS NULL
        AND source_role = 'primary'
        AND event_seq IN (
          SELECT seq
          FROM chat_events
          WHERE thread_key = ?
            AND seq >= ?
            AND telegram_message_id = ?
            AND seq != ?
        )
    `);

    this.selectCachedTranscriptStmt = this.db.prepare(`
      SELECT transcript_text
      FROM chat_event_voices
      WHERE thread_key = ?
        AND file_unique_id = ?
        AND transcript_status = 'done'
        AND transcript_text IS NOT NULL
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `);

    this.updateVoiceTranscriptionExplicitStmt = this.db.prepare(`
      UPDATE chat_event_voices
      SET
        transcript_status = ?,
        transcript_text = ?,
        transcript_error = ?,
        transcript_attempts = ?,
        updated_at = ?
      WHERE id = ?
    `);

    this.updateVoiceTranscriptionIncrementStmt = this.db.prepare(`
      UPDATE chat_event_voices
      SET
        transcript_status = ?,
        transcript_text = ?,
        transcript_error = ?,
        transcript_attempts = transcript_attempts + ?,
        updated_at = ?
      WHERE id = ?
    `);

    this.updateVoiceTranscriptionPreserveExplicitStmt = this.db.prepare(`
      UPDATE chat_event_voices
      SET
        transcript_status = ?,
        transcript_text = ?,
        transcript_error = ?,
        transcript_attempts = ?,
        updated_at = ?,
        prefix_rendered_line = CASE
          WHEN prefix_rendered_epoch = ? AND prefix_rendered_line IS NOT NULL THEN prefix_rendered_line
          ELSE ?
        END,
        prefix_rendered_epoch = ?
      WHERE id = ?
    `);

    this.updateVoiceTranscriptionPreserveIncrementStmt = this.db.prepare(`
      UPDATE chat_event_voices
      SET
        transcript_status = ?,
        transcript_text = ?,
        transcript_error = ?,
        transcript_attempts = transcript_attempts + ?,
        updated_at = ?,
        prefix_rendered_line = CASE
          WHEN prefix_rendered_epoch = ? AND prefix_rendered_line IS NOT NULL THEN prefix_rendered_line
          ELSE ?
        END,
        prefix_rendered_epoch = ?
      WHERE id = ?
    `);

    this.deleteThreadVoicesStmt = this.db.prepare(
      "DELETE FROM chat_event_voices WHERE thread_key = ?",
    );

    this.selectActiveCompactionsStmt = this.db.prepare(`
      SELECT id, tier, seq_from, seq_to, content, created_epoch
      FROM chat_compactions
      WHERE thread_key = ? AND superseded_epoch IS NULL
      ORDER BY tier DESC, seq_from ASC, id ASC
    `);

    this.updateThreadCompactionStmt = this.db.prepare(
      "UPDATE chat_threads SET epoch = ?, start_seq = ?, updated_at = ? WHERE thread_key = ?",
    );

    this.supersedeCompactionStmt = this.db.prepare(`
      UPDATE chat_compactions
      SET superseded_epoch = ?
      WHERE id = ? AND thread_key = ? AND superseded_epoch IS NULL
    `);

    this.insertCompactionStmt = this.db.prepare(`
      INSERT INTO chat_compactions (
        thread_key,
        tier,
        seq_from,
        seq_to,
        content,
        created_epoch,
        superseded_epoch,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
    `);

    this.deleteThreadAttachmentsStmt = this.db.prepare(`
      DELETE FROM chat_event_attachments
      WHERE event_seq IN (SELECT seq FROM chat_events WHERE thread_key = ?)
    `);

    this.deleteThreadEventsStmt = this.db.prepare(
      "DELETE FROM chat_events WHERE thread_key = ?",
    );

    this.deleteThreadCompactionsStmt = this.db.prepare(
      "DELETE FROM chat_compactions WHERE thread_key = ?",
    );

    this.selectMaxSeqStmt = this.db.prepare(
      "SELECT MAX(seq) AS max_seq FROM chat_events",
    );

    this.selectStatsStmt = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM chat_threads) AS thread_count,
        (SELECT COUNT(*) FROM chat_events) AS event_count,
        (SELECT COUNT(*) FROM chat_event_attachments) AS attachment_count,
        (SELECT COUNT(*) FROM chat_compactions WHERE superseded_epoch IS NULL) AS active_compaction_count
    `);

    const syntheticIds = [...SYNTHETIC_TELEGRAM_SENDER_IDS];
    const syntheticPlaceholders = syntheticIds.map(() => "?").join(", ");
    const syntheticFilter =
      syntheticIds.length > 0
        ? `AND e1.sender_id NOT IN (${syntheticPlaceholders})`
        : "";

    this.selectKnownUsersStmt = this.db.prepare(`
      SELECT
        e1.sender_id AS user_id,
        (
          SELECT e2.sender_name
          FROM chat_events e2
          WHERE e2.role = 'user'
            AND e2.sender_id = e1.sender_id
            AND e2.sender_name IS NOT NULL
            AND TRIM(e2.sender_name) != ''
          ORDER BY e2.created_at DESC, e2.seq DESC
          LIMIT 1
        ) AS sender_name,
        MAX(e1.created_at) AS last_seen_at
      FROM chat_events e1
      WHERE e1.role = 'user'
        AND e1.sender_id IS NOT NULL
        AND e1.sender_id > 0
        ${syntheticFilter}
      GROUP BY e1.sender_id
      ORDER BY last_seen_at DESC, user_id ASC
      LIMIT ?
    `);
  }

  private getCurrentBudgets(): ResolvedStoreBudgets {
    if (!this.getBudgetsFn) {
      return this.staticBudgets;
    }
    return resolveStoreBudgets(this.getBudgetsFn());
  }

  getDatabase(): Database {
    return this.db;
  }

  getStats(): StoreStats {
    const row = this.selectStatsStmt.get();
    return {
      threadCount: row?.thread_count ?? 0,
      eventCount: row?.event_count ?? 0,
      attachmentCount: row?.attachment_count ?? 0,
      activeCompactionCount: row?.active_compaction_count ?? 0,
    };
  }

  private buildThreadSummary(
    thread: ThreadListRow,
    budgets: ResolvedStoreBudgets,
  ): {
    summary: ThreadSummary;
    activeArchive: StoredCompaction | null;
    activeEpisodes: StoredCompaction[];
  } {
    const compactions = this.selectActiveCompactionsStmt
      .all(thread.thread_key)
      .map(mapCompactionRow);
    const { archive: activeArchive, episodes: activeEpisodes } =
      partitionCompactions(compactions);
    const rows = this.selectEventsStmt.all(thread.thread_key, thread.start_seq);
    const attachmentRows = this.selectAttachmentsStmt.all(
      thread.thread_key,
      thread.start_seq,
    );
    const attachmentsByEventSeq = groupAttachmentsByEventSeq(attachmentRows);
    const voiceRows = this.selectVoicesForThreadStmt.all(
      thread.thread_key,
      thread.start_seq,
    );
    const voicesByEventSeq = groupVoicesByEventSeq(voiceRows);
    const renderedMessages = buildSnapshotMessages(
      activeArchive,
      activeEpisodes,
      rows,
      attachmentsByEventSeq,
      voicesByEventSeq,
    );

    let activeChars = 0;
    for (const message of renderedMessages) {
      activeChars += message.content.length;
    }
    const activeImages = attachmentRows.length;
    activeChars += activeImages * budgets.effectiveImageWeight;

    const totalEvents =
      this.selectTotalEventCountStmt.get(thread.thread_key)?.count ?? 0;
    const { chatId, topicId } = parseThreadKey(thread.thread_key);
    const contextUsagePercent = Math.min(
      999,
      Math.round((activeChars / Math.max(1, budgets.maxContextChars)) * 100),
    );

    return {
      summary: {
        threadKey: thread.thread_key,
        chatId,
        topicId,
        chatTitle: thread.chat_title,
        epoch: thread.epoch,
        startSeq: thread.start_seq,
        updatedAt: thread.updated_at,
        totalEvents,
        activeEvents: rows.length,
        activeChars,
        maxContextChars: budgets.maxContextChars,
        contextUsagePercent,
        activeImages,
        hasArchive: activeArchive !== null,
        activeEpisodeCount: activeEpisodes.length,
      },
      activeArchive,
      activeEpisodes,
    };
  }

  listThreads(): ThreadSummary[] {
    const budgets = this.getCurrentBudgets();
    return this.db.transaction(() => {
      const threads = this.selectAllThreadsStmt.all();
      return threads.map(
        (thread) => this.buildThreadSummary(thread, budgets).summary,
      );
    })();
  }

  listKnownUsers(limit = 200): KnownUserSummary[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const syntheticIds = [...SYNTHETIC_TELEGRAM_SENDER_IDS];
    const rows = this.selectKnownUsersStmt.all(...syntheticIds, safeLimit);
    return rows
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
    return this.db.transaction(() => {
      const thread = this.selectThreadMetaStmt.get(threadKey);
      if (!thread) {
        return null;
      }

      const { summary, activeArchive, activeEpisodes } =
        this.buildThreadSummary(thread, budgets);
      const recentRows = this.selectRecentEventsStmt
        .all(threadKey, thread.start_seq, Math.max(1, recentLimit))
        .toReversed();
      const voiceRows = this.selectVoicesForThreadStmt.all(
        threadKey,
        thread.start_seq,
      );
      const voicesByEventSeq = groupVoicesByEventSeq(voiceRows);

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
    })();
  }

  clearThread(threadKey: string): ClearThreadResult {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return { cleared: false, epoch: 1 };
      }

      this.deleteThreadVoicesStmt.run(threadKey);
      this.deleteThreadAttachmentsStmt.run(threadKey);
      this.deleteThreadEventsStmt.run(threadKey);
      this.deleteThreadCompactionsStmt.run(threadKey);

      const maxSeqRow = this.selectMaxSeqStmt.get();
      const nextStartSeq = Math.max(
        thread.start_seq,
        (maxSeqRow?.max_seq ?? 0) + 1,
      );
      const nextEpoch = thread.epoch + 1;

      this.updateThreadCompactionStmt.run(
        nextEpoch,
        nextStartSeq,
        Date.now(),
        threadKey,
      );

      return { cleared: true, epoch: nextEpoch };
    })();
  }

  appendEvent(input: AppendChatEventInput): AppendChatEventResult {
    const createdAt = input.createdAt ?? Date.now();
    return this.db.transaction(() => {
      const result = this.insertEventStmt.run(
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

      if (result.changes === 0) {
        return { inserted: false, seq: null };
      }

      const seq = Number(result.lastInsertRowid);
      if (input.attachments && input.attachments.length > 0) {
        this.insertAttachments(seq, input.attachments);
      }
      if (input.voices && input.voices.length > 0) {
        this.insertVoices(seq, input.threadKey, input.voices, createdAt);
      }

      this.upsertThreadStmt.run(
        input.threadKey,
        createdAt,
        input.chatTitle?.trim() || null,
      );

      if (
        input.supersedePriorMessageAttachments &&
        input.telegramMessageId !== undefined
      ) {
        this.supersedeAttachmentsInTx(
          input.threadKey,
          input.telegramMessageId,
          seq,
        );
      }

      if (
        input.supersedePriorMessageVoices &&
        input.telegramMessageId !== undefined
      ) {
        this.supersedeVoicesInTx(input.threadKey, input.telegramMessageId, seq);
      }

      return { inserted: true, seq };
    })();
  }

  attachToEvent(
    eventSeq: number,
    attachments: readonly AppendChatAttachmentInput[],
  ): void {
    if (attachments.length === 0) {
      return;
    }

    this.db.transaction(() => {
      const eventRow = this.selectEventThreadKeyStmt.get(eventSeq);
      if (!eventRow) {
        throw new Error(`Cannot attach to missing event seq ${eventSeq}.`);
      }

      const sortRow = this.selectMaxAttachmentSortOrderStmt.get(eventSeq);
      const startSortOrder = (sortRow?.max_sort_order ?? -1) + 1;
      this.insertAttachments(eventSeq, attachments, startSortOrder);
    })();
  }

  attachVoicesToEvent(
    eventSeq: number,
    voices: readonly AppendChatVoiceInput[],
  ): void {
    if (voices.length === 0) {
      return;
    }

    const now = Date.now();
    this.db.transaction(() => {
      const eventRow = this.selectEventThreadKeyStmt.get(eventSeq);
      if (!eventRow) {
        throw new Error(
          `Cannot attach voices to missing event seq ${eventSeq}.`,
        );
      }

      this.insertVoices(eventSeq, eventRow.thread_key, voices, now);
    })();
  }

  private insertVoices(
    eventSeq: number,
    threadKey: string,
    voices: readonly AppendChatVoiceInput[],
    timestampMs: number,
  ): void {
    for (const voice of voices) {
      this.insertVoiceStmt.run(
        eventSeq,
        threadKey,
        voice.fileId,
        voice.fileUniqueId,
        Math.max(0, Math.floor(voice.duration)),
        voice.fileSize ?? null,
        voice.mimeType ?? null,
        voice.originTelegramMessageId ?? null,
        voice.sourceRole ?? "primary",
        voice.transcriptText ?? null,
        voice.transcriptStatus ?? "pending",
        voice.transcriptError ?? null,
        voice.transcriptAttempts ?? 0,
        voice.prefixRenderedLine ?? null,
        voice.prefixRenderedEpoch ?? null,
        timestampMs,
        timestampMs,
      );
    }
  }

  private supersedeVoicesInTx(
    threadKey: string,
    telegramMessageId: number,
    supersededBySeq: number,
  ): number {
    const thread = this.selectThreadStmt.get(threadKey);
    if (!thread) {
      return 0;
    }
    const lastAssistantSeq =
      this.selectLastAssistantSeqStmt.get(threadKey, thread.start_seq)
        ?.max_seq ?? null;
    const result = this.supersedeMessageVoicesStmt.run(
      supersededBySeq,
      lastAssistantSeq,
      lastAssistantSeq,
      thread.epoch,
      threadKey,
      thread.start_seq,
      telegramMessageId,
      supersededBySeq,
    );
    return result.changes;
  }

  getThreadEpoch(threadKey: string): number {
    const thread = this.selectThreadStmt.get(threadKey);
    return thread?.epoch ?? 1;
  }

  getRecentWindowEvents(
    threadKey: string,
    limit = 32,
  ): { epoch: number; events: StoredProactiveWindowEvent[] } {
    const safeLimit = Math.max(1, Math.floor(limit));
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return { epoch: 1, events: [] };
      }
      const rows = this.selectRecentWindowEventsStmt
        .all(threadKey, thread.start_seq, safeLimit)
        .toReversed();
      return {
        epoch: thread.epoch,
        events: rows.map((row) => ({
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
      };
    })();
  }

  getLastAssistantSeqInEpoch(threadKey: string): number | null {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return null;
      }
      const row = this.selectLastAssistantSeqStmt.get(
        threadKey,
        thread.start_seq,
      );
      return row?.max_seq ?? null;
    })();
  }

  getLastAssistantTimestamp(threadKey: string): number | null {
    const row = this.selectLastAssistantTimestampStmt.get(threadKey);
    return row?.created_at ?? null;
  }

  hasActiveEventWithVoice(
    threadKey: string,
    telegramMessageId: number,
  ): boolean {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return false;
      }
      const row = this.hasActiveVoiceStmt.get(
        threadKey,
        thread.start_seq,
        telegramMessageId,
      );
      return row !== null && row !== undefined;
    })();
  }

  getActiveVoicesForMessage(
    threadKey: string,
    telegramMessageId: number,
  ): StoredVoice[] {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return [];
      }
      return this.selectActiveMessageVoicesStmt
        .all(threadKey, thread.start_seq, telegramMessageId)
        .map(mapVoiceRow);
    })();
  }

  getActivePrimaryVoiceForMessage(
    threadKey: string,
    telegramMessageId: number,
  ): StoredVoice | null {
    const voices = this.getActiveVoicesForMessage(threadKey, telegramMessageId);
    return voices.at(-1) ?? null;
  }

  getVoicesForEventSeq(eventSeq: number): StoredVoice[] {
    return this.selectVoicesForEventSeqStmt.all(eventSeq).map(mapVoiceRow);
  }

  getActiveVoicesForThread(threadKey: string): StoredVoice[] {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return [];
      }
      return this.selectVoicesForThreadStmt
        .all(threadKey, thread.start_seq)
        .map(mapVoiceRow);
    })();
  }

  findCachedTranscriptInThread(
    threadKey: string,
    fileUniqueId: string,
  ): string | null {
    const row = this.selectCachedTranscriptStmt.get(threadKey, fileUniqueId);
    return row?.transcript_text ?? null;
  }

  updateVoiceTranscription(
    voiceId: number,
    update: UpdateVoiceTranscriptionInput,
  ): boolean {
    const updatedAt = update.updatedAt ?? Date.now();
    const transcriptText =
      update.transcriptText === undefined ? null : update.transcriptText;
    const transcriptError =
      update.transcriptError === undefined ? null : update.transcriptError;

    if (update.preserveRenderedPrefixForEpoch !== undefined) {
      const preserveEpoch = update.preserveRenderedPrefixForEpoch;
      return this.db.transaction(() => {
        const current = this.selectVoiceByIdStmt.get(voiceId);
        if (!current) {
          return false;
        }
        const frozenLine = formatVoiceLine(mapVoiceRow(current));
        const result =
          update.transcriptAttempts !== undefined
            ? this.updateVoiceTranscriptionPreserveExplicitStmt.run(
                update.transcriptStatus,
                transcriptText,
                transcriptError,
                Math.max(0, Math.floor(update.transcriptAttempts)),
                updatedAt,
                preserveEpoch,
                frozenLine,
                preserveEpoch,
                voiceId,
              )
            : this.updateVoiceTranscriptionPreserveIncrementStmt.run(
                update.transcriptStatus,
                transcriptText,
                transcriptError,
                update.incrementAttempts ? 1 : 0,
                updatedAt,
                preserveEpoch,
                frozenLine,
                preserveEpoch,
                voiceId,
              );
        return result.changes > 0;
      })();
    }

    const result =
      update.transcriptAttempts !== undefined
        ? this.updateVoiceTranscriptionExplicitStmt.run(
            update.transcriptStatus,
            transcriptText,
            transcriptError,
            Math.max(0, Math.floor(update.transcriptAttempts)),
            updatedAt,
            voiceId,
          )
        : this.updateVoiceTranscriptionIncrementStmt.run(
            update.transcriptStatus,
            transcriptText,
            transcriptError,
            update.incrementAttempts ? 1 : 0,
            updatedAt,
            voiceId,
          );
    return result.changes > 0;
  }

  private insertAttachments(
    eventSeq: number,
    attachments: readonly AppendChatAttachmentInput[],
    startSortOrder = 0,
  ): void {
    for (const [index, attachment] of attachments.entries()) {
      this.insertAttachmentStmt.run(
        eventSeq,
        startSortOrder + index,
        attachment.kind,
        attachment.fileId,
        attachment.fileUniqueId,
        attachment.mimeType ?? null,
        attachment.fileName ?? null,
        attachment.width ?? null,
        attachment.height ?? null,
        attachment.fileSize ?? null,
        attachment.hasSpoiler ? 1 : 0,
        attachment.mediaGroupId ?? null,
        attachment.originTelegramMessageId ?? null,
        attachment.sourceRole ?? null,
      );
    }
  }

  private supersedeAttachmentsInTx(
    threadKey: string,
    telegramMessageId: number,
    supersededBySeq: number,
  ): number {
    const thread = this.selectThreadStmt.get(threadKey);
    if (!thread) {
      return 0;
    }
    const lastAssistantSeq =
      this.selectLastAssistantSeqStmt.get(threadKey, thread.start_seq)
        ?.max_seq ?? null;
    const result = this.supersedeMessageAttachmentsStmt.run(
      supersededBySeq,
      lastAssistantSeq,
      lastAssistantSeq,
      thread.epoch,
      threadKey,
      thread.start_seq,
      telegramMessageId,
      supersededBySeq,
    );
    return result.changes;
  }

  getActiveAttachmentsForMessage(
    threadKey: string,
    telegramMessageId: number,
  ): StoredAttachment[] {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return [];
      }
      return this.selectActiveMessageAttachmentsStmt
        .all(threadKey, thread.start_seq, telegramMessageId)
        .map(mapAttachmentRow);
    })();
  }

  supersedeAttachmentsForMessage(
    threadKey: string,
    telegramMessageId: number,
    supersededBySeq: number,
  ): number {
    return this.db.transaction(() =>
      this.supersedeAttachmentsInTx(
        threadKey,
        telegramMessageId,
        supersededBySeq,
      ),
    )();
  }

  hasActiveEventWithAttachments(
    threadKey: string,
    telegramMessageId: number,
  ): boolean {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return false;
      }
      const row = this.hasActiveAttachmentStmt.get(
        threadKey,
        thread.start_seq,
        telegramMessageId,
      );
      return row !== null && row !== undefined;
    })();
  }

  getPromptSnapshot(threadKey: string): PromptSnapshot {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return { threadKey, epoch: 1, messages: [] };
      }

      const compactions = this.selectActiveCompactionsStmt
        .all(threadKey)
        .map(mapCompactionRow);
      const { archive, episodes } = partitionCompactions(compactions);
      const rows = this.selectEventsStmt.all(threadKey, thread.start_seq);
      const attachmentRows = this.selectPromptAttachmentsStmt.all(
        threadKey,
        thread.start_seq,
        thread.epoch,
      );
      const attachmentsByEventSeq = groupAttachmentsByEventSeq(attachmentRows);
      const voiceRows = this.selectPromptVoicesStmt.all(
        threadKey,
        thread.start_seq,
        thread.epoch,
      );
      const voicesByEventSeq = groupVoicesByEventSeq(voiceRows);

      return {
        threadKey,
        epoch: thread.epoch,
        messages: buildSnapshotMessages(
          archive,
          episodes,
          rows,
          attachmentsByEventSeq,
          voicesByEventSeq,
          thread.epoch,
        ),
      };
    })();
  }

  getPromptMessageForEvents(
    eventSeqs: readonly number[],
    header: string,
  ): PromptMessage | null {
    const uniqueSeqs = Array.from(new Set(eventSeqs));
    if (uniqueSeqs.length === 0) {
      return null;
    }

    return this.db.transaction(() => {
      const placeholders = uniqueSeqs.map(() => "?").join(", ");
      const rows = this.db
        .query<EventRow, number[]>(
          `SELECT seq, role, content, is_trigger, trigger_group
           FROM chat_events
           WHERE seq IN (${placeholders})
           ORDER BY seq ASC`,
        )
        .all(...uniqueSeqs);

      if (rows.length === 0) {
        return null;
      }

      const attachmentRows = this.db
        .query<AttachmentRow, number[]>(
          `SELECT
             a.id,
             a.event_seq,
             e.telegram_message_id,
             a.origin_telegram_message_id,
             a.source_role,
             a.kind,
             a.file_id,
             a.file_unique_id,
             a.mime_type,
             a.file_name,
             a.width,
             a.height,
             a.file_size,
             a.has_spoiler,
             a.media_group_id
           FROM chat_event_attachments a
           INNER JOIN chat_events e ON e.seq = a.event_seq
           WHERE a.event_seq IN (${placeholders}) AND a.superseded_by_seq IS NULL
           ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC`,
        )
        .all(...uniqueSeqs);
      const attachmentsByEventSeq = groupAttachmentsByEventSeq(attachmentRows);

      const voiceRows = this.db
        .query<VoiceRow, number[]>(
          `SELECT
             v.id,
             v.event_seq,
             v.thread_key,
             e.telegram_message_id,
             e.created_at AS event_created_at,
             v.file_id,
             v.file_unique_id,
             v.duration,
             v.file_size,
             v.mime_type,
             v.origin_telegram_message_id,
             v.source_role,
             v.superseded_by_seq,
             v.transcript_text,
             v.transcript_status,
             v.transcript_error,
             v.transcript_attempts,
             v.prefix_rendered_line,
             v.prefix_rendered_epoch,
             v.created_at,
             v.updated_at
           FROM chat_event_voices v
           INNER JOIN chat_events e ON e.seq = v.event_seq
           WHERE v.event_seq IN (${placeholders}) AND v.superseded_by_seq IS NULL
           ORDER BY v.event_seq ASC, v.id ASC`,
        )
        .all(...uniqueSeqs);
      const voicesByEventSeq = groupVoicesByEventSeq(voiceRows);
      const eventThread = this.selectEventThreadKeyStmt.get(uniqueSeqs[0]!);
      const promptEpoch = eventThread
        ? this.selectThreadStmt.get(eventThread.thread_key)?.epoch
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

      if (!hasAnyAttachments) {
        return { role: "user" as const, content };
      }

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
    })();
  }

  planCompaction(
    threadKey: string,
    options?: PlanCompactionOptions,
  ): CompactionPlan | null {
    const budgets = this.getCurrentBudgets();
    const ratio = options?.thresholdRatio;
    const useSoftThreshold =
      ratio !== undefined && Number.isFinite(ratio) && ratio > 0 && ratio < 1;
    const useEmergencyThreshold =
      ratio !== undefined && Number.isFinite(ratio) && ratio > 1;
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(threadKey);
      if (!thread) {
        return null;
      }

      const compactions = this.selectActiveCompactionsStmt
        .all(threadKey)
        .map(mapCompactionRow);
      const { archive: activeArchive, episodes: activeEpisodes } =
        partitionCompactions(compactions);
      const allRows = this.selectEventsStmt.all(threadKey, thread.start_seq);
      const rows =
        options?.upToSeq !== undefined
          ? allRows.filter((row) => row.seq <= options.upToSeq!)
          : allRows;
      const attachmentRows = this.selectAttachmentsStmt.all(
        threadKey,
        thread.start_seq,
      );
      const attachmentsByEventSeq = groupAttachmentsByEventSeq(attachmentRows);
      const voiceRows = this.selectVoicesForThreadStmt.all(
        threadKey,
        thread.start_seq,
      );
      const voicesByEventSeq = groupVoicesByEventSeq(voiceRows);

      const renderedMessages = buildSnapshotMessages(
        activeArchive,
        activeEpisodes,
        rows,
        attachmentsByEventSeq,
        voicesByEventSeq,
      );
      let totalChars = 0;
      for (const message of renderedMessages) {
        totalChars += message.content.length;
      }

      let totalActiveImages = 0;
      for (const row of rows) {
        totalActiveImages += attachmentsByEventSeq.get(row.seq)?.length ?? 0;
      }
      totalChars += totalActiveImages * budgets.effectiveImageWeight;

      let activeSummaryChars = activeArchive?.content.length ?? 0;
      for (const episode of activeEpisodes) {
        activeSummaryChars += episode.content.length;
      }

      const hasActiveSummaries =
        activeArchive !== null || activeEpisodes.length > 0;
      const softCharThreshold = useSoftThreshold
        ? Math.max(1, Math.floor(budgets.maxContextChars * ratio))
        : null;
      const softImageThreshold = useSoftThreshold
        ? Math.min(
            budgets.maxActiveImages + 1,
            Math.max(2, Math.ceil(budgets.maxActiveImages * ratio)),
          )
        : null;
      const emergencyCharThreshold = useEmergencyThreshold
        ? Math.floor(budgets.maxContextChars * ratio)
        : null;
      const emergencyImageThreshold =
        useEmergencyThreshold && budgets.maxActiveImages > 0
          ? Math.ceil(budgets.maxActiveImages * ratio)
          : null;
      const exceedsRawThreshold =
        softCharThreshold !== null && softImageThreshold !== null
          ? totalChars >= softCharThreshold ||
            totalActiveImages >= softImageThreshold
          : emergencyCharThreshold !== null
            ? totalChars > emergencyCharThreshold ||
              (emergencyImageThreshold !== null &&
                totalActiveImages > emergencyImageThreshold)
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
          ? hasActiveSummaries
          : (activeEpisodes.length > budgets.maxRecentSummaries ||
              activeSummaryChars > budgets.maxSummaryChars) &&
            canFoldArchive;

      if (!needsRawCompaction && !needsArchiveFold) {
        return null;
      }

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
        const baseRetainImageTarget = Math.max(
          1,
          Math.floor(budgets.maxActiveImages * 0.5),
        );
        const retainImageTarget =
          softImageThreshold !== null
            ? Math.max(
                0,
                Math.min(baseRetainImageTarget, softImageThreshold - 1),
              )
            : baseRetainImageTarget;
        const cutIndex = findCompactionCutIndex(
          rows,
          attachmentsByEventSeq,
          voicesByEventSeq,
          retainTarget,
          retainImageTarget,
          budgets.effectiveImageWeight,
        );
        evictedEvents = rows.slice(0, cutIndex).map((row) => ({
          seq: row.seq,
          role: row.role,
          content: renderEventContentWithVoices(
            row.content,
            voicesByEventSeq.get(row.seq) ?? [],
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
    })();
  }

  commitCompaction(commit: CompactionCommit): CompactionCommitResult {
    return this.db.transaction(() => {
      const thread = this.selectThreadStmt.get(commit.threadKey);
      if (
        !thread ||
        thread.epoch !== commit.expectedEpoch ||
        thread.start_seq !== commit.expectedStartSeq
      ) {
        return { committed: false, epoch: thread?.epoch ?? 1 };
      }

      const nextEpoch = thread.epoch + 1;
      const now = Date.now();

      this.updateThreadCompactionStmt.run(
        nextEpoch,
        commit.nextStartSeq,
        now,
        commit.threadKey,
      );

      for (const id of commit.supersedeIds) {
        this.supersedeCompactionStmt.run(nextEpoch, id, commit.threadKey);
      }

      for (const summary of commit.insertSummaries) {
        this.insertCompactionStmt.run(
          commit.threadKey,
          summary.tier,
          summary.seqFrom,
          summary.seqTo,
          summary.content,
          nextEpoch,
          now,
        );
      }

      return { committed: true, epoch: nextEpoch };
    })();
  }

  ping(): boolean {
    try {
      const row = this.db.query<{ ok: number }, []>("SELECT 1 AS ok").get();
      return row?.ok === 1;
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

function groupAttachmentsByEventSeq(
  attachmentRows: readonly AttachmentRow[],
): Map<number, StoredAttachment[]> {
  const bySeq = new Map<number, StoredAttachment[]>();
  for (const row of attachmentRows) {
    const attachment = mapAttachmentRow(row);
    const list = bySeq.get(attachment.eventSeq);
    if (list) {
      list.push(attachment);
    } else {
      bySeq.set(attachment.eventSeq, [attachment]);
    }
  }
  return bySeq;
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

function groupVoicesByEventSeq(
  voiceRows: readonly VoiceRow[],
): Map<number, StoredVoice[]> {
  const bySeq = new Map<number, StoredVoice[]>();
  for (const row of voiceRows) {
    const voice = mapVoiceRow(row);
    const list = bySeq.get(voice.eventSeq);
    if (list) {
      list.push(voice);
    } else {
      bySeq.set(voice.eventSeq, [voice]);
    }
  }
  return bySeq;
}

export function formatVoiceDuration(durationSec: number): string {
  const totalSeconds =
    Number.isFinite(durationSec) && durationSec > 0
      ? Math.floor(durationSec)
      : 0;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function getVoiceRoleLabel(sourceRole: AttachmentSourceRole): string {
  switch (sourceRole) {
    case "primary":
      return "voice";
    case "reply":
      return "replied voice";
    case "external_reply":
      return "quoted voice";
  }
}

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

function formatVoiceLine(
  voice: Pick<
    StoredVoice,
    | "duration"
    | "sourceRole"
    | "transcriptStatus"
    | "transcriptText"
    | "transcriptError"
  >,
): string {
  const label = getVoiceRoleLabel(voice.sourceRole);
  const duration = formatVoiceDuration(voice.duration);

  switch (voice.transcriptStatus) {
    case "pending":
      return `[${label} ${duration}]`;
    case "done": {
      const sanitized = sanitizeVoiceTranscript(voice.transcriptText ?? "");
      return sanitized
        ? `[${label} ${duration}]: ${sanitized}`
        : `[${label} ${duration} (no speech)]`;
    }
    case "skipped": {
      const reason = formatSkippedVoiceReason(voice.transcriptError);
      return `[${label} ${duration} (${reason})]`;
    }
    case "failed_permanent":
    case "failed_transient":
      return `[${label} ${duration} (transcription unavailable)]`;
  }
}

function formatVoiceLineForPrompt(
  voice: Pick<
    StoredVoice,
    | "duration"
    | "sourceRole"
    | "transcriptStatus"
    | "transcriptText"
    | "transcriptError"
    | "prefixRenderedLine"
    | "prefixRenderedEpoch"
  >,
  promptEpoch: number | undefined,
): string {
  if (
    promptEpoch !== undefined &&
    voice.prefixRenderedLine !== null &&
    voice.prefixRenderedLine !== undefined &&
    voice.prefixRenderedEpoch === promptEpoch
  ) {
    return voice.prefixRenderedLine;
  }
  return formatVoiceLine(voice);
}

export function renderEventContentWithVoices(
  baseContent: string,
  voices: readonly Pick<
    StoredVoice,
    | "duration"
    | "sourceRole"
    | "transcriptStatus"
    | "transcriptText"
    | "transcriptError"
    | "prefixRenderedLine"
    | "prefixRenderedEpoch"
  >[],
  promptEpoch?: number,
): string {
  if (voices.length === 0) {
    return baseContent;
  }

  const voiceLines = voices.map((voice) =>
    formatVoiceLineForPrompt(voice, promptEpoch),
  );
  if (!baseContent) {
    return voiceLines.join("\n");
  }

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

  for (const compaction of compactions) {
    if (compaction.tier === 2) {
      if (archive === null) {
        archive = compaction;
      }
    } else {
      episodes.push(compaction);
    }
  }

  return { archive, episodes };
}

function formatMemoryBlock(
  archive: StoredCompaction | null,
  episodes: readonly StoredCompaction[],
): string {
  if (!archive && episodes.length === 0) {
    return "";
  }

  const sections: string[] = [];
  if (archive) {
    sections.push(`[Earlier background]\n${archive.content}`);
  }
  if (episodes.length > 0) {
    const formattedEpisodes = episodes
      .map((episode, index) => `(Episode ${index + 1})\n${episode.content}`)
      .join("\n\n");
    sections.push(`[Recent episodes (oldest to newest)]\n${formattedEpisodes}`);
  }

  return [
    "[Conversation memory — earlier messages compacted for context]",
    sections.join("\n\n"),
    "[End of conversation memory]",
  ].join("\n");
}

function computeMaxMemoryFormattingOverhead(
  maxRecentSummaries: number,
): number {
  const emptyArchive: StoredCompaction = {
    id: 0,
    tier: 2,
    seqFrom: 0,
    seqTo: 0,
    content: "",
    createdEpoch: 0,
  };
  const emptyEpisodes: StoredCompaction[] = Array.from(
    { length: maxRecentSummaries },
    (_, index) => ({
      id: index + 1,
      tier: 1,
      seqFrom: 0,
      seqTo: 0,
      content: "",
      createdEpoch: 0,
    }),
  );
  // +2 accounts for the "\n\n" separator before the first retained raw user message.
  return formatMemoryBlock(emptyArchive, emptyEpisodes).length + 2;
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
  if (!memoryBlock) {
    return messages;
  }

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
  return voices && voices.length > 0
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

  if (minCutIndex === 0) {
    minCutIndex = 1;
  }

  for (let j = minCutIndex; j <= lastIndex; j += 1) {
    if (rows[j]!.role === "user") {
      return j;
    }
  }

  return minCutIndex;
}

function appendTextToParts(
  parts: PromptMessagePart[],
  text: string,
  separator = "\n",
): void {
  if (text.length === 0) {
    return;
  }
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
    const text = sanitize ? sanitizeSectionContent(rendered) : rendered;
    appendTextToParts(parts, text, "\n");
    const attachments = attachmentsByEventSeq.get(row.seq);
    if (attachments) {
      for (const attachment of attachments) {
        parts.push({ type: "image", attachment });
      }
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
    if (
      row.role === "user" &&
      lastGroup !== undefined &&
      lastGroup[0]!.role === "user"
    ) {
      lastGroup.push(row);
    } else {
      groups.push([row]);
    }
  }

  return groups.map((group) => {
    const role = group[0]!.role;
    const hasAnyAttachments = group.some(
      (row) => (attachmentsByEventSeq.get(row.seq)?.length ?? 0) > 0,
    );
    const lastRow = group.at(-1);

    if (role === "user" && lastRow?.is_trigger === 1) {
      let backgroundRows: EventRow[];
      let triggerRows: EventRow[];
      if (lastRow.trigger_group !== null) {
        backgroundRows = [];
        triggerRows = [];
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
        backgroundRows = group.slice(0, -1);
        triggerRows = [lastRow];
      }
      const triggerLines = triggerRows
        .map((row) =>
          sanitizeSectionContent(
            getRenderedRowContent(row, voicesByEventSeq, promptEpoch),
          ),
        )
        .join("\n");
      const content =
        backgroundRows.length > 0
          ? `[Background group chat]\n${backgroundRows.map((row) => sanitizeSectionContent(getRenderedRowContent(row, voicesByEventSeq, promptEpoch))).join("\n")}\n\n[Triggering message]\n${triggerLines}`
          : `[Triggering message]\n${triggerLines}`;

      if (!hasAnyAttachments) {
        return { role, content };
      }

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
        appendTextToParts(parts, "[Triggering message]", "\n\n");
      } else {
        parts.push({ type: "text", text: "[Triggering message]" });
      }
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
    const content = group
      .map((row) => {
        const rendered = getRenderedRowContent(
          row,
          voicesByEventSeq,
          promptEpoch,
        );
        return shouldSanitize ? sanitizeSectionContent(rendered) : rendered;
      })
      .join("\n");
    if (!hasAnyAttachments) {
      return { role, content };
    }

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
