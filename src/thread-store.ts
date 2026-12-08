import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_DATABASE_PATH = "./data/vesper.sqlite";
const DEFAULT_MAX_CONTEXT_CHARS = 120_000;

export type ChatEventKind = "message" | "edit" | "assistant";
export type ChatEventRole = "user" | "assistant";

export interface ChatThreadStoreOptions {
  maxContextChars?: number | undefined;
  retainContextChars?: number | undefined;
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

interface ThreadRow {
  epoch: number;
  start_seq: number;
}

interface EventRow {
  seq: number;
  role: ChatEventRole;
  content: string;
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
  private readonly updateThreadCompactionStmt: Statement<
    never,
    [number, number, number, string]
  >;

  constructor(
    databasePath = DEFAULT_DATABASE_PATH,
    options: ChatThreadStoreOptions = {},
  ) {
    const maxContextChars =
      options.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS;
    const retainContextChars =
      options.retainContextChars ?? Math.floor(maxContextChars * 0.5);

    if (maxContextChars <= 0) {
      throw new Error("maxContextChars must be a positive number.");
    }
    if (retainContextChars < 0) {
      throw new Error("retainContextChars must be non-negative.");
    }

    this.maxContextChars = maxContextChars;
    this.retainContextChars = retainContextChars;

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

    this.updateThreadCompactionStmt = this.db.prepare(
      "UPDATE chat_threads SET epoch = ?, start_seq = ?, updated_at = ? WHERE thread_key = ?",
    );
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

      let epoch = thread.epoch;
      let rows = this.selectEventsStmt.all(threadKey, thread.start_seq);
      if (rows.length === 0) {
        return { threadKey, epoch, messages: [] };
      }

      let totalChars = 0;
      for (const row of rows) {
        totalChars += row.content.length;
      }

      if (totalChars > this.maxContextChars && rows.length > 1) {
        const cutIndex = this.findCompactionCutIndex(rows);
        const nextStartSeq = rows[cutIndex]!.seq;
        epoch += 1;
        this.updateThreadCompactionStmt.run(
          epoch,
          nextStartSeq,
          Date.now(),
          threadKey,
        );
        rows = rows.slice(cutIndex);
      }

      return {
        threadKey,
        epoch,
        messages: coalescePromptMessages(rows),
      };
    })();
  }

  private findCompactionCutIndex(rows: EventRow[]): number {
    const effectiveRetain = Math.min(
      this.retainContextChars,
      this.maxContextChars,
    );
    const lastIndex = rows.length - 1;
    let minCutIndex = lastIndex;
    let suffixChars = rows[lastIndex]!.content.length;

    if (suffixChars <= effectiveRetain) {
      for (let i = lastIndex - 1; i >= 0; i -= 1) {
        const len = rows[i]!.content.length;
        if (suffixChars + len > effectiveRetain) {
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

  close(): void {
    this.db.close();
  }
}

function coalescePromptMessages(rows: EventRow[]): PromptMessage[] {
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
