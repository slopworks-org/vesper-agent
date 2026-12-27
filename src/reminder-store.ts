import type { Database } from "bun:sqlite";
import { clampInt, normalizeOptionalText } from "./sqlite-helpers.ts";

type ReminderStatus = "pending" | "sending" | "sent" | "cancelled" | "failed";

export interface StoredReminder {
  id: number;
  threadKey: string;
  chatId: number;
  topicId: number | null;
  replyToMessageId: number | null;
  createdByUserId: number | null;
  createdByName: string | null;
  message: string;
  dueAt: number;
  status: ReminderStatus;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  deliveredAt: number | null;
}

export interface CreateReminderInput {
  threadKey: string;
  chatId: number;
  topicId?: number | null | undefined;
  replyToMessageId?: number | null | undefined;
  createdByUserId?: number | null | undefined;
  createdByName?: string | null | undefined;
  message: string;
  dueAt: number;
}

export interface CancelReminderOptions {
  threadKey?: string | undefined;
  requesterUserId?: number | null | undefined;
  allowAnyUser?: boolean | undefined;
}

export type CancelReminderResult =
  | { cancelled: true; reason?: undefined }
  | { cancelled: false; reason: "not_found" | "not_pending" | "forbidden" };

interface ReminderRow {
  id: number;
  thread_key: string;
  chat_id: number;
  topic_id: number | null;
  reply_to_message_id: number | null;
  created_by_user_id: number | null;
  created_by_name: string | null;
  message: string;
  due_at: number;
  status: ReminderStatus;
  error_message: string | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
}

type InsertReminderParams = [
  string,
  number,
  number | null,
  number | null,
  number | null,
  string | null,
  string,
  number,
  number,
];

function mapReminderRow(row: ReminderRow): StoredReminder {
  return {
    id: row.id,
    threadKey: row.thread_key,
    chatId: row.chat_id,
    topicId: row.topic_id,
    replyToMessageId: row.reply_to_message_id,
    createdByUserId: row.created_by_user_id,
    createdByName: row.created_by_name,
    message: row.message,
    dueAt: row.due_at,
    status: row.status,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at,
  };
}

export class ReminderStore {
  private readonly db: Database;
  private readonly getNowMs: () => number;
  private readonly stmts: ReturnType<ReminderStore["prepareStatements"]>;

  constructor(db: Database, getNowMs: () => number = () => Date.now()) {
    this.db = db;
    this.getNowMs = getNowMs;

    this.db.run(`
      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_key TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        topic_id INTEGER,
        reply_to_message_id INTEGER,
        created_by_user_id INTEGER,
        created_by_name TEXT,
        message TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'sending', 'sent', 'cancelled', 'failed')),
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_status_due
        ON reminders(status, due_at);
      CREATE INDEX IF NOT EXISTS idx_reminders_thread_status_due
        ON reminders(thread_key, status, due_at);
    `);

    this.stmts = this.prepareStatements(db);
  }

  private prepareStatements(db: Database) {
    return {
      insert: db.prepare<ReminderRow, InsertReminderParams>(`
        INSERT INTO reminders (
          thread_key, chat_id, topic_id, reply_to_message_id,
          created_by_user_id, created_by_name, message, due_at,
          status, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9, ?9)
        RETURNING *
      `),
      selectById: db.prepare<ReminderRow, [number]>(
        "SELECT * FROM reminders WHERE id = ?",
      ),
      listPending: db.prepare<ReminderRow, [string | null, number]>(`
        SELECT * FROM reminders
        WHERE (?1 IS NULL OR thread_key = ?1) AND status = 'pending'
        ORDER BY due_at ASC, id ASC LIMIT ?2
      `),
      countPending: db.prepare<{ count: number }, [number | null]>(
        "SELECT COUNT(*) AS count FROM reminders WHERE (?1 IS NULL OR chat_id = ?1) AND status = 'pending'",
      ),
      recoverStaleSending: db.prepare<never, [number, number]>(
        "UPDATE reminders SET status = 'pending', updated_at = ? WHERE status = 'sending' AND updated_at < ?",
      ),
      selectDue: db.prepare<ReminderRow, [number, number]>(`
        SELECT * FROM reminders
        WHERE status = 'pending' AND due_at <= ?
        ORDER BY due_at ASC, id ASC LIMIT ?
      `),
      transitionStatus: db.prepare<
        never,
        [ReminderStatus, number, number, ReminderStatus]
      >(
        "UPDATE reminders SET status = ?, updated_at = ? WHERE id = ? AND status = ?",
      ),
      setTerminalStatus: db.prepare<
        never,
        [ReminderStatus, string | null, number | null, number, number]
      >(`
        UPDATE reminders
        SET status = ?, error_message = ?,
            delivered_at = COALESCE(?, delivered_at), updated_at = ?
        WHERE id = ?
      `),
    };
  }

  create(
    input: CreateReminderInput,
    maxPendingPerChat?: number,
  ): StoredReminder {
    const trimmedMessage = input.message.trim();
    if (trimmedMessage.length === 0) {
      throw new Error("Reminder message cannot be empty.");
    }
    if (!Number.isFinite(input.dueAt)) {
      throw new Error("Reminder dueAt must be a finite timestamp.");
    }

    const now = this.getNowMs();
    const dueAt = Math.trunc(input.dueAt);

    return this.db.transaction(() => {
      if (
        maxPendingPerChat !== undefined &&
        this.countPendingForChat(input.chatId) >= maxPendingPerChat
      ) {
        throw new Error(
          `Cannot create reminder: chat has reached the limit of ${maxPendingPerChat} pending reminders.`,
        );
      }

      const row = this.stmts.insert.get(
        input.threadKey,
        input.chatId,
        input.topicId ?? null,
        input.replyToMessageId ?? null,
        input.createdByUserId ?? null,
        normalizeOptionalText(input.createdByName),
        trimmedMessage,
        dueAt,
        now,
      );
      if (!row) throw new Error("Failed to insert reminder.");
      return mapReminderRow(row);
    })();
  }

  getById(id: number): StoredReminder | null {
    const row = this.stmts.selectById.get(id);
    return row ? mapReminderRow(row) : null;
  }

  listPendingForThread(threadKey: string, limit = 50): StoredReminder[] {
    return this.stmts.listPending
      .all(threadKey, clampInt(limit, 0, Number.MAX_SAFE_INTEGER, 50))
      .map(mapReminderRow);
  }

  listPendingAll(limit = 100): StoredReminder[] {
    return this.stmts.listPending
      .all(null, clampInt(limit, 0, Number.MAX_SAFE_INTEGER, 100))
      .map(mapReminderRow);
  }

  countPendingAll(): number {
    return this.stmts.countPending.get(null)?.count ?? 0;
  }

  countPendingForChat(chatId: number): number {
    return this.stmts.countPending.get(chatId)?.count ?? 0;
  }

  cancel(id: number, options?: CancelReminderOptions): CancelReminderResult {
    const now = this.getNowMs();
    return this.db.transaction((): CancelReminderResult => {
      const row = this.stmts.selectById.get(id);
      if (
        !row ||
        (options?.threadKey !== undefined &&
          row.thread_key !== options.threadKey)
      ) {
        return { cancelled: false, reason: "not_found" };
      }
      if (row.status !== "pending") {
        return { cancelled: false, reason: "not_pending" };
      }
      if (
        !options?.allowAnyUser &&
        row.created_by_user_id !== null &&
        options?.requesterUserId !== row.created_by_user_id
      ) {
        return { cancelled: false, reason: "forbidden" };
      }

      this.stmts.transitionStatus.run("cancelled", now, id, "pending");
      return { cancelled: true };
    })();
  }

  recoverStaleSending(staleBeforeMs: number): number {
    return this.stmts.recoverStaleSending.run(this.getNowMs(), staleBeforeMs)
      .changes;
  }

  claimDue(nowMs: number = this.getNowMs(), limit = 10): StoredReminder[] {
    const safeLimit = clampInt(limit, 0, Number.MAX_SAFE_INTEGER, 10);
    if (safeLimit === 0) return [];
    return this.db.transaction(() =>
      this.stmts.selectDue.all(nowMs, safeLimit).map((row) => {
        this.stmts.transitionStatus.run("sending", nowMs, row.id, "pending");
        return mapReminderRow({ ...row, status: "sending", updated_at: nowMs });
      }),
    )();
  }

  requeueSending(id: number): void {
    this.stmts.transitionStatus.run("pending", this.getNowMs(), id, "sending");
  }

  markSent(id: number, deliveredAt: number = this.getNowMs()): void {
    this.stmts.setTerminalStatus.run(
      "sent",
      null,
      deliveredAt,
      deliveredAt,
      id,
    );
  }

  markFailed(id: number, errorMessage: string): void {
    this.stmts.setTerminalStatus.run(
      "failed",
      errorMessage,
      null,
      this.getNowMs(),
      id,
    );
  }

  markCancelled(id: number, reason?: string): void {
    this.stmts.setTerminalStatus.run(
      "cancelled",
      reason ?? null,
      null,
      this.getNowMs(),
      id,
    );
  }
}
