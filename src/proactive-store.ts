import type { Database } from "bun:sqlite";
import type {
  ProactiveAction,
  ProactiveProbabilities,
} from "./proactive-trigger.ts";
import {
  clampInt,
  normalizeOptionalText,
  runWriteTransaction,
  truncateCodePoints,
} from "./sqlite-helpers.ts";

export type ProactiveTriggerOutcome =
  "shadow" | "acted" | "vetoed" | "cooldown" | "silent" | "skipped" | "error";

export interface RecordProactiveTriggerInput {
  threadKey: string;
  chatId: number;
  topicId?: number | null | undefined;
  chatTitle?: string | null | undefined;
  telegramMessageId?: number | null | undefined;
  senderId?: number | null | undefined;
  senderName?: string | null | undefined;
  messageExcerpt: string;
  action: ProactiveAction;
  outcome: ProactiveTriggerOutcome;
  reason?: string | null | undefined;
  probabilities: ProactiveProbabilities;
  latencyMs?: number | null | undefined;
  modelVariant?: string | null | undefined;
  createdAt?: number | undefined;
}

export interface ProactiveTriggerRecord {
  id: number;
  threadKey: string;
  chatId: number;
  topicId: number | null;
  chatTitle: string | null;
  telegramMessageId: number | null;
  senderId: number | null;
  senderName: string | null;
  messageExcerpt: string;
  action: ProactiveAction;
  outcome: ProactiveTriggerOutcome;
  reason: string | null;
  probabilities: ProactiveProbabilities;
  latencyMs: number | null;
  modelVariant: string | null;
  createdAt: number;
}

export interface ProactiveLogSummary {
  totalEvaluated: number;
  triggeredCount: number;
  actedCount: number;
  errorCount: number;
  lastEvaluatedAt: number | null;
  byAction: {
    react: number;
    reply_world: number;
    reply_memory: number;
    reply_social: number;
  };
}

export interface ListProactiveTriggersOptions {
  limit?: number | undefined;
  threadKey?: string | undefined;
  triggeredOnly?: boolean | undefined;
}

export interface ProactiveTriggerStoreOptions {
  maxEntries?: number | undefined;
  maxSilentEntries?: number | undefined;
  maxNonSilentEntries?: number | undefined;
  nowMs?: (() => number) | undefined;
}

interface ProactiveTriggerRow {
  id: number;
  thread_key: string;
  chat_id: number;
  topic_id: number | null;
  chat_title: string | null;
  telegram_message_id: number | null;
  sender_id: number | null;
  sender_name: string | null;
  message_excerpt: string;
  action: ProactiveAction;
  outcome: ProactiveTriggerOutcome;
  reason: string | null;
  prob_react: number;
  prob_world: number;
  prob_memory: number;
  prob_social: number;
  latency_ms: number | null;
  model_variant: string | null;
  created_at: number;
}

interface SummaryRow {
  total_evaluated: number;
  triggered_count: number | null;
  acted_count: number | null;
  error_count: number | null;
  last_evaluated_at: number | null;
  count_react: number | null;
  count_world: number | null;
  count_memory: number | null;
  count_social: number | null;
}

interface LastActedRow {
  last_acted_at: number | null;
}

type InsertTriggerParams = [
  string,
  number,
  number | null,
  string | null,
  number | null,
  number | null,
  string | null,
  string,
  ProactiveAction,
  ProactiveTriggerOutcome,
  string | null,
  number,
  number,
  number,
  number,
  number | null,
  string | null,
  number,
];

const DEFAULT_MAX_SILENT_ENTRIES = 100_000;
const DEFAULT_MAX_NON_SILENT_ENTRIES = 50_000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_EXCERPT_CHARS = 240;
const MAX_REASON_CHARS = 240;

function sanitizeExcerpt(value: string, maxChars: number): string {
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length === 0 ? "" : truncateCodePoints(cleaned, maxChars);
}

const normalizeProb = (v: number): number => (Number.isFinite(v) ? v : 0);

const normalizeLatencyMs = (v: number | null | undefined): number | null =>
  v != null && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;

function mapRow(row: ProactiveTriggerRow): ProactiveTriggerRecord {
  return {
    id: row.id,
    threadKey: row.thread_key,
    chatId: row.chat_id,
    topicId: row.topic_id,
    chatTitle: row.chat_title,
    telegramMessageId: row.telegram_message_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    messageExcerpt: row.message_excerpt,
    action: row.action,
    outcome: row.outcome,
    reason: row.reason,
    probabilities: {
      react: row.prob_react,
      reply_world: row.prob_world,
      reply_memory: row.prob_memory,
      reply_social: row.prob_social,
    },
    latencyMs: row.latency_ms,
    modelVariant: row.model_variant,
    createdAt: row.created_at,
  };
}

export class ProactiveTriggerStore {
  private readonly db: Database;
  private readonly maxSilentEntries: number;
  private readonly maxNonSilentEntries: number;
  private readonly nowMs: () => number;
  // In-memory bucket counts assume a single ProactiveTriggerStore instance owns this Database handle.
  // Cross-connection writes are detected via PRAGMA data_version and force a COUNT(*) re-seed.
  private silentEntryCount: number | null = null;
  private nonSilentEntryCount: number | null = null;
  private lastDataVersion: number | null = null;
  private readonly stmts: ReturnType<
    ProactiveTriggerStore["prepareStatements"]
  >;

  constructor(db: Database, options: ProactiveTriggerStoreOptions = {}) {
    this.db = db;
    this.maxSilentEntries = clampInt(
      options.maxSilentEntries ?? options.maxEntries,
      1,
      Number.MAX_SAFE_INTEGER,
      DEFAULT_MAX_SILENT_ENTRIES,
    );
    this.maxNonSilentEntries = clampInt(
      options.maxNonSilentEntries ?? options.maxEntries,
      1,
      Number.MAX_SAFE_INTEGER,
      DEFAULT_MAX_NON_SILENT_ENTRIES,
    );
    this.nowMs = options.nowMs ?? (() => Date.now());

    this.db.run(`
      CREATE TABLE IF NOT EXISTS proactive_trigger_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_key TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        topic_id INTEGER,
        chat_title TEXT,
        telegram_message_id INTEGER,
        sender_id INTEGER,
        sender_name TEXT,
        message_excerpt TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('silent', 'react', 'reply_world', 'reply_memory', 'reply_social')),
        outcome TEXT NOT NULL CHECK(outcome IN ('shadow', 'acted', 'vetoed', 'cooldown', 'silent', 'skipped', 'error')),
        reason TEXT,
        prob_react REAL NOT NULL,
        prob_world REAL NOT NULL,
        prob_memory REAL NOT NULL,
        prob_social REAL NOT NULL,
        latency_ms INTEGER CHECK(latency_ms IS NULL OR latency_ms >= 0),
        model_variant TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_created
        ON proactive_trigger_logs(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_thread_created
        ON proactive_trigger_logs(thread_key, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_silent_created
        ON proactive_trigger_logs(created_at DESC, id DESC)
        WHERE action = 'silent' AND outcome != 'error';
      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_triggered_created
        ON proactive_trigger_logs(created_at DESC, id DESC)
        WHERE action != 'silent' OR outcome = 'error';
      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_summary
        ON proactive_trigger_logs(created_at DESC, outcome, action);
      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_acted_thread
        ON proactive_trigger_logs(thread_key, action, created_at DESC)
        WHERE outcome = 'acted';
    `);

    this.stmts = this.prepareStatements(db);
  }

  private prepareStatements(db: Database) {
    return {
      insert: db.prepare<ProactiveTriggerRow, InsertTriggerParams>(`
        INSERT INTO proactive_trigger_logs (
          thread_key, chat_id, topic_id, chat_title, telegram_message_id,
          sender_id, sender_name, message_excerpt, action, outcome, reason,
          prob_react, prob_world, prob_memory, prob_social,
          latency_ms, model_variant, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `),
      selectDataVersion: db.prepare<{ data_version: number }, []>(
        "PRAGMA data_version",
      ),
      countSilent: db.prepare<{ count: number }, []>(`
        SELECT COUNT(*) AS count FROM proactive_trigger_logs
        WHERE action = 'silent' AND outcome != 'error'
      `),
      countNonSilent: db.prepare<{ count: number }, []>(`
        SELECT COUNT(*) AS count FROM proactive_trigger_logs
        WHERE action != 'silent' OR outcome = 'error'
      `),
      pruneSilent: db.prepare<never, [number]>(`
        DELETE FROM proactive_trigger_logs
        WHERE id IN (
          SELECT id FROM proactive_trigger_logs
          INDEXED BY idx_proactive_trigger_logs_silent_created
          WHERE action = 'silent' AND outcome != 'error'
          ORDER BY created_at ASC, id ASC
          LIMIT ?
        )
      `),
      pruneNonSilent: db.prepare<never, [number]>(`
        DELETE FROM proactive_trigger_logs
        WHERE id IN (
          SELECT id FROM proactive_trigger_logs
          WHERE action != 'silent' OR outcome = 'error'
          ORDER BY created_at ASC, id ASC
          LIMIT ?
        )
      `),
      listAll: db.prepare<ProactiveTriggerRow, [number]>(`
        SELECT * FROM proactive_trigger_logs
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      listTriggered: db.prepare<ProactiveTriggerRow, [number]>(`
        SELECT * FROM proactive_trigger_logs
        WHERE action != 'silent' OR outcome = 'error'
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      listByThread: db.prepare<ProactiveTriggerRow, [string, number]>(`
        SELECT * FROM proactive_trigger_logs
        WHERE thread_key = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      listByThreadTriggered: db.prepare<ProactiveTriggerRow, [string, number]>(`
        SELECT * FROM proactive_trigger_logs
        WHERE thread_key = ?
          AND (action != 'silent' OR outcome = 'error')
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      summary: db.prepare<SummaryRow, []>(`
        SELECT
          COUNT(*) AS total_evaluated,
          SUM(CASE WHEN action != 'silent' AND outcome != 'error' THEN 1 ELSE 0 END) AS triggered_count,
          SUM(CASE WHEN outcome = 'acted' THEN 1 ELSE 0 END) AS acted_count,
          SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS error_count,
          MAX(created_at) AS last_evaluated_at,
          SUM(CASE WHEN action = 'react' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_react,
          SUM(CASE WHEN action = 'reply_world' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_world,
          SUM(CASE WHEN action = 'reply_memory' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_memory,
          SUM(CASE WHEN action = 'reply_social' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_social
        FROM proactive_trigger_logs
      `),
      lastActedReact: db.prepare<LastActedRow, [string]>(`
        SELECT MAX(created_at) AS last_acted_at
        FROM proactive_trigger_logs
        WHERE thread_key = ?
          AND outcome = 'acted'
          AND action = 'react'
      `),
      lastActedReply: db.prepare<LastActedRow, [string]>(`
        SELECT MAX(created_at) AS last_acted_at
        FROM proactive_trigger_logs
        WHERE thread_key = ?
          AND outcome = 'acted'
          AND action IN ('reply_world', 'reply_memory', 'reply_social')
      `),
      deleteAll: db.prepare<never, []>("DELETE FROM proactive_trigger_logs"),
    };
  }

  private syncBucketCountsWithDataVersion(): void {
    const version = this.stmts.selectDataVersion.get()?.data_version ?? null;
    if (this.lastDataVersion !== null && version !== this.lastDataVersion) {
      this.silentEntryCount = null;
      this.nonSilentEntryCount = null;
    }
    this.lastDataVersion = version;
  }

  record(input: RecordProactiveTriggerInput): ProactiveTriggerRecord {
    const createdAt = input.createdAt ?? this.nowMs();
    const reason =
      input.reason != null
        ? normalizeOptionalText(sanitizeExcerpt(input.reason, MAX_REASON_CHARS))
        : null;

    const isSilentEntry =
      input.action === "silent" && input.outcome !== "error";
    let row: ProactiveTriggerRow;
    try {
      row = runWriteTransaction(this.db, () => {
        this.syncBucketCountsWithDataVersion();
        const inserted = this.stmts.insert.get(
          input.threadKey,
          input.chatId,
          input.topicId ?? null,
          normalizeOptionalText(input.chatTitle),
          input.telegramMessageId ?? null,
          input.senderId ?? null,
          normalizeOptionalText(input.senderName),
          sanitizeExcerpt(input.messageExcerpt, MAX_EXCERPT_CHARS),
          input.action,
          input.outcome,
          reason,
          normalizeProb(input.probabilities.react),
          normalizeProb(input.probabilities.reply_world),
          normalizeProb(input.probabilities.reply_memory),
          normalizeProb(input.probabilities.reply_social),
          normalizeLatencyMs(input.latencyMs),
          normalizeOptionalText(input.modelVariant),
          createdAt,
        );
        if (!inserted) {
          throw new Error("Failed to insert proactive trigger log record.");
        }
        if (isSilentEntry) {
          if (this.silentEntryCount === null) {
            this.silentEntryCount = this.stmts.countSilent.get()?.count ?? 0;
          } else {
            this.silentEntryCount += 1;
          }
          const excess = this.silentEntryCount - this.maxSilentEntries;
          if (excess > 0) {
            const deleted = this.stmts.pruneSilent.run(excess).changes;
            this.silentEntryCount =
              deleted < excess ? null : this.silentEntryCount - deleted;
          }
        } else {
          if (this.nonSilentEntryCount === null) {
            this.nonSilentEntryCount =
              this.stmts.countNonSilent.get()?.count ?? 0;
          } else {
            this.nonSilentEntryCount += 1;
          }
          const excess = this.nonSilentEntryCount - this.maxNonSilentEntries;
          if (excess > 0) {
            const deleted = this.stmts.pruneNonSilent.run(excess).changes;
            this.nonSilentEntryCount =
              deleted < excess ? null : this.nonSilentEntryCount - deleted;
          }
        }
        return inserted;
      });
    } catch (error) {
      if (isSilentEntry) {
        this.silentEntryCount = null;
      } else {
        this.nonSilentEntryCount = null;
      }
      throw error;
    }

    return mapRow(row);
  }

  listRecent(
    options: ListProactiveTriggersOptions = {},
  ): ProactiveTriggerRecord[] {
    const limit = clampInt(
      options.limit,
      1,
      MAX_LIST_LIMIT,
      DEFAULT_LIST_LIMIT,
    );
    const threadKey = normalizeOptionalText(options.threadKey);
    const triggeredOnly = options.triggeredOnly === true;

    const rows =
      threadKey !== null
        ? triggeredOnly
          ? this.stmts.listByThreadTriggered.all(threadKey, limit)
          : this.stmts.listByThread.all(threadKey, limit)
        : triggeredOnly
          ? this.stmts.listTriggered.all(limit)
          : this.stmts.listAll.all(limit);
    return rows.map(mapRow);
  }

  getSummary(): ProactiveLogSummary {
    const row = this.stmts.summary.get();
    return {
      totalEvaluated: row?.total_evaluated ?? 0,
      triggeredCount: row?.triggered_count ?? 0,
      actedCount: row?.acted_count ?? 0,
      errorCount: row?.error_count ?? 0,
      lastEvaluatedAt: row?.last_evaluated_at ?? null,
      byAction: {
        react: row?.count_react ?? 0,
        reply_world: row?.count_world ?? 0,
        reply_memory: row?.count_memory ?? 0,
        reply_social: row?.count_social ?? 0,
      },
    };
  }

  getLastActedAt(
    threadKey: string,
    category: "react" | "reply",
  ): number | null {
    const stmt =
      category === "react"
        ? this.stmts.lastActedReact
        : this.stmts.lastActedReply;
    return stmt.get(threadKey)?.last_acted_at ?? null;
  }

  clear(): number {
    const { changes, dataVersion } = runWriteTransaction(this.db, () => ({
      changes: this.stmts.deleteAll.run().changes,
      dataVersion: this.stmts.selectDataVersion.get()?.data_version ?? null,
    }));
    this.silentEntryCount = 0;
    this.nonSilentEntryCount = 0;
    this.lastDataVersion = dataVersion;
    return changes;
  }
}
