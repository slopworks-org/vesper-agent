import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  clampInt,
  ensureColumns,
  normalizeOptionalText,
  runWriteTransaction,
} from "./sqlite-helpers.ts";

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
  claimToken?: string | null | undefined;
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
  claim_token: string | null;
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
    claimToken: row.claim_token,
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
        delivered_at INTEGER,
        claim_token TEXT,
        CHECK((status = 'sent' AND delivered_at IS NOT NULL) OR (status != 'sent' AND delivered_at IS NULL)),
        CHECK(claim_token IS NULL OR status = 'sending')
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_status_due
        ON reminders(status, due_at);
      CREATE INDEX IF NOT EXISTS idx_reminders_thread_status_due
        ON reminders(thread_key, status, due_at);
    `);

    ensureColumns(this.db, "reminders", [
      { name: "claim_token", definition: "TEXT" },
    ]);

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
        "UPDATE reminders SET status = 'pending', claim_token = NULL, updated_at = ? WHERE status = 'sending' AND updated_at < ?",
      ),
      claimDue: db.prepare<ReminderRow, [string, number, number]>(`
        UPDATE reminders
        SET status = 'sending', claim_token = ?1, updated_at = ?2
        WHERE id IN (
          SELECT id FROM reminders
          WHERE status = 'pending' AND due_at <= ?2
          ORDER BY due_at ASC, id ASC
          LIMIT ?3
        )
        AND status = 'pending'
        RETURNING *
      `),
      cancelPending: db.prepare<never, [number, number]>(
        "UPDATE reminders SET status = 'cancelled', claim_token = NULL, updated_at = ? WHERE id = ? AND status = 'pending'",
      ),
      requeueSending: db.prepare<never, [number, number, string | null]>(
        "UPDATE reminders SET status = 'pending', claim_token = NULL, updated_at = ?1 WHERE id = ?2 AND status = 'sending' AND (?3 IS NULL OR claim_token = ?3)",
      ),
      markSent: db.prepare<never, [number, number, string | null]>(
        "UPDATE reminders SET status = 'sent', error_message = NULL, delivered_at = ?1, claim_token = NULL, updated_at = ?1 WHERE id = ?2 AND status = 'sending' AND (?3 IS NULL OR claim_token = ?3)",
      ),
      markFailed: db.prepare<never, [string, number, number, string | null]>(
        "UPDATE reminders SET status = 'failed', error_message = ?1, delivered_at = NULL, claim_token = NULL, updated_at = ?2 WHERE id = ?3 AND status = 'sending' AND (?4 IS NULL OR claim_token = ?4)",
      ),
      markCancelledFenced: db.prepare<
        never,
        [string | null, number, number, string]
      >(
        "UPDATE reminders SET status = 'cancelled', error_message = ?1, delivered_at = NULL, claim_token = NULL, updated_at = ?2 WHERE id = ?3 AND status = 'sending' AND claim_token = ?4",
      ),
      markCancelledAny: db.prepare<never, [string | null, number, number]>(
        "UPDATE reminders SET status = 'cancelled', error_message = ?1, delivered_at = NULL, claim_token = NULL, updated_at = ?2 WHERE id = ?3 AND status IN ('pending', 'sending')",
      ),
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

    return runWriteTransaction(this.db, () => {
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
    });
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
    return runWriteTransaction(this.db, (): CancelReminderResult => {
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

      this.stmts.cancelPending.run(now, id);
      return { cancelled: true };
    });
  }

  recoverStaleSending(staleBeforeMs: number): number {
    return this.stmts.recoverStaleSending.run(this.getNowMs(), staleBeforeMs)
      .changes;
  }

  claimDue(nowMs: number = this.getNowMs(), limit = 10): StoredReminder[] {
    const safeLimit = clampInt(limit, 0, Number.MAX_SAFE_INTEGER, 10);
    if (safeLimit === 0) return [];
    const claimToken = randomBytes(8).toString("hex");
    return runWriteTransaction(this.db, () =>
      this.stmts.claimDue
        .all(claimToken, nowMs, safeLimit)
        .toSorted((a, b) => a.due_at - b.due_at || a.id - b.id)
        .map(mapReminderRow),
    );
  }

  requeueSending(id: number, claimToken?: string | null): boolean {
    if (claimToken === null) return false;
    return (
      this.stmts.requeueSending.run(
        this.getNowMs(),
        id,
        claimToken === undefined ? null : claimToken,
      ).changes > 0
    );
  }

  markSent(
    id: number,
    deliveredAt: number = this.getNowMs(),
    claimToken?: string | null,
  ): boolean {
    if (claimToken === null) return false;
    return (
      this.stmts.markSent.run(
        deliveredAt,
        id,
        claimToken === undefined ? null : claimToken,
      ).changes > 0
    );
  }

  markFailed(
    id: number,
    errorMessage: string,
    claimToken?: string | null,
  ): boolean {
    if (claimToken === null) return false;
    return (
      this.stmts.markFailed.run(
        errorMessage,
        this.getNowMs(),
        id,
        claimToken === undefined ? null : claimToken,
      ).changes > 0
    );
  }

  markCancelled(
    id: number,
    reason?: string,
    claimToken?: string | null,
  ): boolean {
    if (claimToken === null) return false;
    const now = this.getNowMs();
    if (claimToken !== undefined) {
      return (
        this.stmts.markCancelledFenced.run(reason ?? null, now, id, claimToken)
          .changes > 0
      );
    }
    return this.stmts.markCancelledAny.run(reason ?? null, now, id).changes > 0;
  }
}
