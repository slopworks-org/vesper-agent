import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_DATABASE_PATH = "./data/vesper.sqlite";
export const DEFAULT_MAX_CONTEXT_CHARS = 120_000;
export const DEFAULT_MAX_RECENT_SUMMARIES = 4;

export type ChatEventKind = "message" | "edit" | "assistant";
export type ChatEventRole = "user" | "assistant";
export type CompactionTier = 1 | 2;

export interface ChatThreadStoreOptions {
  maxContextChars?: number | undefined;
  retainContextChars?: number | undefined;
  maxSummaryChars?: number | undefined;
  maxRecentSummaries?: number | undefined;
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
}

export interface AppendChatEventResult {
  inserted: boolean;
  seq: number | null;
}

interface PromptMessage {
  role: ChatEventRole;
  content: string;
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
  private readonly upsertThreadStmt: Statement<never, [string, number]>;
  private readonly selectThreadStmt: Statement<ThreadRow, [string]>;
  private readonly selectEventsStmt: Statement<EventRow, [string, number]>;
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

    if (!Number.isFinite(maxContextChars) || maxContextChars <= 0) {
      throw new Error("maxContextChars must be a positive number.");
    }
    if (!Number.isFinite(retainContextChars) || retainContextChars < 0) {
      throw new Error("retainContextChars must be non-negative.");
    }
    if (!Number.isInteger(maxRecentSummaries) || maxRecentSummaries < 1) {
      throw new Error("maxRecentSummaries must be an integer >= 1.");
    }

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

    this.upsertThreadStmt = this.db.prepare(`
      INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at)
      VALUES (?, 1, 1, ?)
      ON CONFLICT(thread_key) DO UPDATE SET updated_at = excluded.updated_at
    `);

    this.selectThreadStmt = this.db.prepare(
      "SELECT epoch, start_seq FROM chat_threads WHERE thread_key = ?",
    );

    this.selectEventsStmt = this.db.prepare(
      "SELECT seq, role, content FROM chat_events WHERE thread_key = ? AND seq >= ? ORDER BY seq ASC",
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

      this.upsertThreadStmt.run(input.threadKey, createdAt);
      return { inserted: true, seq: Number(result.lastInsertRowid) };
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

      return {
        threadKey,
        epoch: thread.epoch,
        messages: buildSnapshotMessages(archive, episodes, rows),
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

      const renderedMessages = buildSnapshotMessages(
        activeArchive,
        activeEpisodes,
        rows,
      );
      let totalChars = 0;
      for (const message of renderedMessages) {
        totalChars += message.content.length;
      }

      let activeSummaryChars = activeArchive?.content.length ?? 0;
      for (const episode of activeEpisodes) {
        activeSummaryChars += episode.content.length;
      }

      const hasActiveSummaries =
        activeArchive !== null || activeEpisodes.length > 0;
      const needsRawCompaction =
        totalChars > this.maxContextChars && rows.length > 1;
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
        const cutIndex = findCompactionCutIndex(rows, retainTarget);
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
): PromptMessage[] {
  const messages = coalescePromptMessages(rows);
  const memoryBlock = formatMemoryBlock(archive, episodes);
  if (!memoryBlock) {
    return messages;
  }

  const first = messages[0];
  if (first?.role === "user") {
    first.content = `${memoryBlock}\n\n${first.content}`;
  } else {
    messages.unshift({ role: "user", content: memoryBlock });
  }

  return messages;
}

function findCompactionCutIndex(
  rows: readonly EventRow[],
  retainTarget: number,
): number {
  const lastIndex = rows.length - 1;
  let minCutIndex = lastIndex;
  let suffixChars = rows[lastIndex]!.content.length;

  if (suffixChars <= retainTarget) {
    for (let i = lastIndex - 1; i >= 0; i -= 1) {
      const separatorChars =
        rows[i]!.role === "user" && rows[i + 1]!.role === "user" ? 1 : 0;
      const len = rows[i]!.content.length + separatorChars;
      if (suffixChars + len > retainTarget) {
        break;
      }
      suffixChars += len;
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

function coalescePromptMessages(rows: readonly EventRow[]): PromptMessage[] {
  const messages: PromptMessage[] = [];
  for (const row of rows) {
    const previous = messages.at(-1);
    if (row.role === "user" && previous?.role === "user") {
      previous.content = `${previous.content}\n${row.content}`;
    } else {
      messages.push({ role: row.role, content: row.content });
    }
  }
  return messages;
}
