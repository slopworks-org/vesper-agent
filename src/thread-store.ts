import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_DATABASE_PATH = "./data/vesper.sqlite";
export const DEFAULT_MAX_CONTEXT_CHARS = 120_000;
export const DEFAULT_MAX_RECENT_SUMMARIES = 4;
const DEFAULT_MAX_ACTIVE_IMAGES = 10;
const DEFAULT_IMAGE_CONTEXT_CHAR_WEIGHT = 4_000;

export type ChatEventKind = "message" | "edit" | "assistant";
export type ChatEventRole = "user" | "assistant";
export type CompactionTier = 1 | 2;
export type ImageAttachmentKind =
  "photo" | "document" | "document_thumbnail" | "sticker";

export interface ChatThreadStoreOptions {
  maxContextChars?: number | undefined;
  retainContextChars?: number | undefined;
  maxSummaryChars?: number | undefined;
  maxRecentSummaries?: number | undefined;
  maxActiveImages?: number | undefined;
  imageContextCharWeight?: number | undefined;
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
  createdAt?: number | undefined;
  attachments?: readonly AppendChatAttachmentInput[] | undefined;
}

export interface AppendChatEventResult {
  inserted: boolean;
  seq: number | null;
}

export interface StoredAttachment {
  id: number;
  eventSeq: number;
  telegramMessageId?: number | undefined;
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

interface EventRow {
  seq: number;
  role: ChatEventRole;
  content: string;
}

interface AttachmentRow {
  id: number;
  event_seq: number;
  telegram_message_id: number | null;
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
  private readonly maxContextChars: number;
  private readonly retainContextChars: number;
  private readonly maxSummaryChars: number;
  private readonly maxRecentSummaries: number;
  private readonly maxActiveImages: number;
  private readonly effectiveImageWeight: number;
  private readonly memoryOverheadChars: number;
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
    ]
  >;
  private readonly upsertThreadStmt: Statement<never, [string, number]>;
  private readonly selectEventExistsStmt: Statement<
    { found: number },
    [number]
  >;
  private readonly selectMaxAttachmentSortOrderStmt: Statement<
    { max_sort_order: number | null },
    [number]
  >;
  private readonly selectThreadStmt: Statement<ThreadRow, [string]>;
  private readonly selectEventsStmt: Statement<EventRow, [string, number]>;
  private readonly selectAttachmentsStmt: Statement<
    AttachmentRow,
    [string, number]
  >;
  private readonly hasActiveAttachmentStmt: Statement<
    { found: number },
    [string, number, number]
  >;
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

  constructor(
    databasePath = DEFAULT_DATABASE_PATH,
    options: ChatThreadStoreOptions = {},
  ) {
    const maxContextChars =
      options.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS;
    const retainContextChars =
      options.retainContextChars ?? Math.floor(maxContextChars * 0.5);
    const maxRecentSummaries =
      options.maxRecentSummaries ?? DEFAULT_MAX_RECENT_SUMMARIES;
    const maxActiveImages =
      options.maxActiveImages ?? DEFAULT_MAX_ACTIVE_IMAGES;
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

    this.maxContextChars = maxContextChars;
    this.retainContextChars = retainContextChars;
    this.maxSummaryChars = maxSummaryChars;
    this.maxRecentSummaries = maxRecentSummaries;
    this.maxActiveImages = maxActiveImages;
    this.effectiveImageWeight = effectiveImageWeight;
    this.memoryOverheadChars = memoryOverheadChars;

    if (
      databasePath !== ":memory:" &&
      !databasePath.startsWith("file::memory:")
    ) {
      mkdirSync(dirname(databasePath), { recursive: true });
    }

    this.db = new Database(databasePath);
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");

    this.db.run(`
      CREATE TABLE IF NOT EXISTS chat_threads (
        thread_key TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 1,
        start_seq INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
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
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_events_thread_seq
        ON chat_events (thread_key, seq);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_events_dedup_message
        ON chat_events (thread_key, telegram_message_id)
        WHERE kind = 'message' AND telegram_message_id IS NOT NULL;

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
        media_group_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_chat_event_attachments_event_seq
        ON chat_event_attachments (event_seq, sort_order);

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
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        media_group_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.upsertThreadStmt = this.db.prepare(`
      INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at)
      VALUES (?, 1, 1, ?)
      ON CONFLICT(thread_key) DO UPDATE SET updated_at = excluded.updated_at
    `);

    this.selectEventExistsStmt = this.db.prepare(
      "SELECT 1 AS found FROM chat_events WHERE seq = ? LIMIT 1",
    );

    this.selectMaxAttachmentSortOrderStmt = this.db.prepare(
      "SELECT MAX(sort_order) AS max_sort_order FROM chat_event_attachments WHERE event_seq = ?",
    );

    this.selectThreadStmt = this.db.prepare(
      "SELECT epoch, start_seq FROM chat_threads WHERE thread_key = ?",
    );

    this.selectEventsStmt = this.db.prepare(
      "SELECT seq, role, content FROM chat_events WHERE thread_key = ? AND seq >= ? ORDER BY seq ASC",
    );

    this.selectAttachmentsStmt = this.db.prepare(`
      SELECT
        a.id,
        a.event_seq,
        e.telegram_message_id,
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
      WHERE e.thread_key = ? AND e.seq >= ?
      ORDER BY a.event_seq ASC, a.sort_order ASC, a.id ASC
    `);

    this.hasActiveAttachmentStmt = this.db.prepare(`
      SELECT 1 AS found
      FROM chat_events e
      INNER JOIN chat_event_attachments a ON a.event_seq = e.seq
      WHERE e.thread_key = ? AND e.seq >= ? AND e.telegram_message_id = ?
      LIMIT 1
    `);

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
      );

      if (result.changes === 0) {
        return { inserted: false, seq: null };
      }

      const seq = Number(result.lastInsertRowid);
      if (input.attachments && input.attachments.length > 0) {
        this.insertAttachments(seq, input.attachments);
      }

      this.upsertThreadStmt.run(input.threadKey, createdAt);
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
      const eventExists = this.selectEventExistsStmt.get(eventSeq);
      if (!eventExists) {
        throw new Error(`Cannot attach to missing event seq ${eventSeq}.`);
      }

      const sortRow = this.selectMaxAttachmentSortOrderStmt.get(eventSeq);
      const startSortOrder = (sortRow?.max_sort_order ?? -1) + 1;
      this.insertAttachments(eventSeq, attachments, startSortOrder);
    })();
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
      );
    }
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
      const attachmentRows = this.selectAttachmentsStmt.all(
        threadKey,
        thread.start_seq,
      );
      const attachmentsByEventSeq = groupAttachmentsByEventSeq(attachmentRows);

      return {
        threadKey,
        epoch: thread.epoch,
        messages: buildSnapshotMessages(
          archive,
          episodes,
          rows,
          attachmentsByEventSeq,
        ),
      };
    })();
  }

  planCompaction(threadKey: string): CompactionPlan | null {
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
      const rows = this.selectEventsStmt.all(threadKey, thread.start_seq);
      const attachmentRows = this.selectAttachmentsStmt.all(
        threadKey,
        thread.start_seq,
      );
      const attachmentsByEventSeq = groupAttachmentsByEventSeq(attachmentRows);

      const renderedMessages = buildSnapshotMessages(
        activeArchive,
        activeEpisodes,
        rows,
        attachmentsByEventSeq,
      );
      let totalChars = 0;
      for (const message of renderedMessages) {
        totalChars += message.content.length;
      }

      let totalActiveImages = 0;
      for (const row of rows) {
        totalActiveImages += attachmentsByEventSeq.get(row.seq)?.length ?? 0;
      }
      totalChars += totalActiveImages * this.effectiveImageWeight;

      let activeSummaryChars = activeArchive?.content.length ?? 0;
      for (const episode of activeEpisodes) {
        activeSummaryChars += episode.content.length;
      }

      const hasActiveSummaries =
        activeArchive !== null || activeEpisodes.length > 0;
      const needsRawCompaction =
        (totalChars > this.maxContextChars ||
          totalActiveImages > this.maxActiveImages) &&
        rows.length > 1;
      const canFoldArchive =
        activeEpisodes.length >= 2 ||
        (activeEpisodes.length === 1 &&
          activeArchive !== null &&
          activeSummaryChars > this.maxSummaryChars);
      const needsArchiveFold =
        this.maxSummaryChars === 0
          ? hasActiveSummaries
          : (activeEpisodes.length > this.maxRecentSummaries ||
              activeSummaryChars > this.maxSummaryChars) &&
            canFoldArchive;

      if (!needsRawCompaction && !needsArchiveFold) {
        return null;
      }

      let evictedEvents: CompactionEvent[] = [];
      let nextStartSeq = thread.start_seq;

      if (needsRawCompaction) {
        const retainTarget =
          this.maxSummaryChars === 0
            ? Math.min(this.retainContextChars, this.maxContextChars)
            : Math.min(
                this.retainContextChars,
                Math.max(
                  0,
                  this.maxContextChars -
                    this.maxSummaryChars -
                    this.memoryOverheadChars,
                ),
              );
        const retainImageTarget = Math.max(
          1,
          Math.floor(this.maxActiveImages * 0.5),
        );
        const cutIndex = findCompactionCutIndex(
          rows,
          attachmentsByEventSeq,
          retainTarget,
          retainImageTarget,
          this.effectiveImageWeight,
        );
        evictedEvents = rows.slice(0, cutIndex);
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
          maxContextChars: this.maxContextChars,
          retainContextChars: this.retainContextChars,
          maxSummaryChars: this.maxSummaryChars,
          maxRecentSummaries: this.maxRecentSummaries,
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

  close(): void {
    this.db.close();
  }
}

function mapAttachmentRow(row: AttachmentRow): StoredAttachment {
  return {
    id: row.id,
    eventSeq: row.event_seq,
    telegramMessageId: row.telegram_message_id ?? undefined,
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
): PromptMessage[] {
  const messages = coalescePromptMessages(rows, attachmentsByEventSeq);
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

function findCompactionCutIndex(
  rows: readonly EventRow[],
  attachmentsByEventSeq: ReadonlyMap<number, readonly StoredAttachment[]>,
  retainTarget: number,
  retainImageTarget: number,
  effectiveImageWeight: number,
): number {
  const lastIndex = rows.length - 1;
  let minCutIndex = lastIndex;
  const lastRow = rows[lastIndex]!;
  let suffixImages = attachmentsByEventSeq.get(lastRow.seq)?.length ?? 0;
  let suffixChars =
    lastRow.content.length + suffixImages * effectiveImageWeight;

  if (suffixChars <= retainTarget && suffixImages <= retainImageTarget) {
    for (let i = lastIndex - 1; i >= 0; i -= 1) {
      const row = rows[i]!;
      const separatorChars =
        row.role === "user" && rows[i + 1]!.role === "user" ? 1 : 0;
      const imageCount = attachmentsByEventSeq.get(row.seq)?.length ?? 0;
      const len =
        row.content.length + separatorChars + imageCount * effectiveImageWeight;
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

function coalescePromptMessages(
  rows: readonly EventRow[],
  attachmentsByEventSeq: ReadonlyMap<number, readonly StoredAttachment[]>,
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
    const content = group.map((row) => row.content).join("\n");
    const hasAnyAttachments = group.some(
      (row) => (attachmentsByEventSeq.get(row.seq)?.length ?? 0) > 0,
    );
    if (!hasAnyAttachments) {
      return { role, content };
    }

    const parts: PromptMessagePart[] = [];
    for (const row of group) {
      if (row.content.length > 0) {
        const previousPart = parts.at(-1);
        if (previousPart?.type === "text") {
          previousPart.text = `${previousPart.text}\n${row.content}`;
        } else {
          parts.push({ type: "text", text: row.content });
        }
      }
      const attachments = attachmentsByEventSeq.get(row.seq);
      if (attachments) {
        for (const attachment of attachments) {
          parts.push({ type: "image", attachment });
        }
      }
    }

    return { role, content, parts };
  });
}
