import type { Database, Statement } from "bun:sqlite";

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

function normalizeOptionalName(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class ReminderStore {
  private readonly db: Database;
  private readonly getNowMs: () => number;

  private readonly insertStmt: Statement<
    { id: number },
    [
      string,
      number,
      number | null,
      number | null,
      number | null,
      string | null,
      string,
      number,
      number,
      number,
    ]
  >;
  private readonly selectByIdStmt: Statement<ReminderRow, [number]>;
  private readonly listPendingForThreadStmt: Statement<
    ReminderRow,
    [string, number]
  >;
  private readonly listPendingAllStmt: Statement<ReminderRow, [number]>;
  private readonly countPendingAllStmt: Statement<{ count: number }, []>;
  private readonly countPendingForChatStmt: Statement<
    { count: number },
    [number]
  >;
  private readonly cancelStmt: Statement<never, [number, number]>;
  private readonly recoverStaleSendingStmt: Statement<never, [number, number]>;
  private readonly selectDueStmt: Statement<ReminderRow, [number, number]>;
  private readonly markSendingStmt: Statement<never, [number, number]>;
  private readonly requeueSendingStmt: Statement<never, [number, number]>;
  private readonly markSentStmt: Statement<never, [number, number, number]>;
  private readonly markFailedStmt: Statement<never, [string, number, number]>;
  private readonly markCancelledStmt: Statement<
    never,
    [string | null, number, number]
  >;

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

    this.insertStmt = this.db.prepare(`
      INSERT INTO reminders (
        thread_key,
        chat_id,
        topic_id,
        reply_to_message_id,
        created_by_user_id,
        created_by_name,
        message,
        due_at,
        status,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      RETURNING id
    `);

    this.selectByIdStmt = this.db.prepare(
      "SELECT * FROM reminders WHERE id = ?",
    );
    this.listPendingForThreadStmt = this.db.prepare(`
      SELECT *
      FROM reminders
      WHERE thread_key = ? AND status = 'pending'
      ORDER BY due_at ASC, id ASC
      LIMIT ?
    `);
    this.listPendingAllStmt = this.db.prepare(`
      SELECT *
      FROM reminders
      WHERE status = 'pending'
      ORDER BY due_at ASC, id ASC
      LIMIT ?
    `);
    this.countPendingAllStmt = this.db.prepare(
      "SELECT COUNT(*) AS count FROM reminders WHERE status = 'pending'",
    );
    this.countPendingForChatStmt = this.db.prepare(
      "SELECT COUNT(*) AS count FROM reminders WHERE chat_id = ? AND status = 'pending'",
    );
    this.cancelStmt = this.db.prepare(`
      UPDATE reminders
      SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND status = 'pending'
    `);
    this.recoverStaleSendingStmt = this.db.prepare(`
      UPDATE reminders
      SET status = 'pending', updated_at = ?
      WHERE status = 'sending' AND updated_at < ?
    `);
    this.selectDueStmt = this.db.prepare(`
      SELECT *
      FROM reminders
      WHERE status = 'pending' AND due_at <= ?
      ORDER BY due_at ASC, id ASC
      LIMIT ?
    `);
    this.markSendingStmt = this.db.prepare(`
      UPDATE reminders
      SET status = 'sending', updated_at = ?
      WHERE id = ? AND status = 'pending'
    `);
    this.requeueSendingStmt = this.db.prepare(`
      UPDATE reminders
      SET status = 'pending', updated_at = ?
      WHERE id = ? AND status = 'sending'
    `);
    this.markSentStmt = this.db.prepare(`
      UPDATE reminders
      SET status = 'sent', error_message = NULL, delivered_at = ?, updated_at = ?
      WHERE id = ?
    `);
    this.markFailedStmt = this.db.prepare(`
      UPDATE reminders
      SET status = 'failed', error_message = ?, updated_at = ?
      WHERE id = ?
    `);
    this.markCancelledStmt = this.db.prepare(`
      UPDATE reminders
      SET status = 'cancelled', error_message = ?, updated_at = ?
      WHERE id = ?
    `);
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
      if (maxPendingPerChat !== undefined) {
        const currentCount = this.countPendingForChat(input.chatId);
        if (currentCount >= maxPendingPerChat) {
          throw new Error(
            `Cannot create reminder: chat has reached the limit of ${maxPendingPerChat} pending reminders.`,
          );
        }
      }

      const inserted = this.insertStmt.get(
        input.threadKey,
        input.chatId,
        input.topicId ?? null,
        input.replyToMessageId ?? null,
        input.createdByUserId ?? null,
        normalizeOptionalName(input.createdByName),
        trimmedMessage,
        dueAt,
        now,
        now,
      );
      if (!inserted) {
        throw new Error("Failed to insert reminder.");
      }

      const row = this.selectByIdStmt.get(inserted.id);
      if (!row) {
        throw new Error("Failed to load inserted reminder.");
      }
      return mapReminderRow(row);
    })();
  }

  getById(id: number): StoredReminder | null {
    const row = this.selectByIdStmt.get(id);
    return row ? mapReminderRow(row) : null;
  }

  listPendingForThread(threadKey: string, limit = 50): StoredReminder[] {
    return this.listPendingForThreadStmt
      .all(threadKey, Math.max(0, Math.floor(limit)))
      .map(mapReminderRow);
  }

  listPendingAll(limit = 100): StoredReminder[] {
    return this.listPendingAllStmt
      .all(Math.max(0, Math.floor(limit)))
      .map(mapReminderRow);
  }

  countPendingAll(): number {
    return this.countPendingAllStmt.get()?.count ?? 0;
  }

  countPendingForChat(chatId: number): number {
    return this.countPendingForChatStmt.get(chatId)?.count ?? 0;
  }

  cancel(id: number, options?: CancelReminderOptions): CancelReminderResult {
    const now = this.getNowMs();

    return this.db.transaction((): CancelReminderResult => {
      const row = this.selectByIdStmt.get(id);
      if (!row) {
        return { cancelled: false, reason: "not_found" };
      }

      if (
        options?.threadKey !== undefined &&
        row.thread_key !== options.threadKey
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

      this.cancelStmt.run(now, id);
      return { cancelled: true };
    })();
  }

  recoverStaleSending(staleBeforeMs: number): number {
    const now = this.getNowMs();
    const result = this.recoverStaleSendingStmt.run(now, staleBeforeMs);
    return result.changes;
  }

  claimDue(nowMs: number = this.getNowMs(), limit = 10): StoredReminder[] {
    const safeLimit = Math.max(0, Math.floor(limit));
    if (safeLimit === 0) {
      return [];
    }

    return this.db.transaction(() => {
      const dueRows = this.selectDueStmt.all(nowMs, safeLimit);
      const claimed: StoredReminder[] = [];
      for (const row of dueRows) {
        this.markSendingStmt.run(nowMs, row.id);
        claimed.push(
          mapReminderRow({
            ...row,
            status: "sending",
            updated_at: nowMs,
          }),
        );
      }
      return claimed;
    })();
  }

  requeueSending(id: number): void {
    this.requeueSendingStmt.run(this.getNowMs(), id);
  }

  markSent(id: number, deliveredAt: number = this.getNowMs()): void {
    this.markSentStmt.run(deliveredAt, deliveredAt, id);
  }

  markFailed(id: number, errorMessage: string): void {
    this.markFailedStmt.run(errorMessage, this.getNowMs(), id);
  }

  markCancelled(id: number, reason?: string): void {
    this.markCancelledStmt.run(reason ?? null, this.getNowMs(), id);
  }
}
