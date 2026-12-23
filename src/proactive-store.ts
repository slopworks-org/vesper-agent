import type { Database, Statement } from "bun:sqlite";
import type {
  ProactiveAction,
  ProactiveProbabilities,
} from "./proactive-trigger.ts";

export type ProactiveTriggerOutcome = "shadow" | "silent" | "skipped" | "error";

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
  error_count: number | null;
  last_evaluated_at: number | null;
  count_react: number | null;
  count_world: number | null;
  count_memory: number | null;
  count_social: number | null;
}

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_EXCERPT_CHARS = 240;
const MAX_REASON_CHARS = 240;

function sanitizeExcerpt(value: string, maxChars: number): string {
  const cleaned = value
    // Replace ASCII control characters and newlines with single spaces.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    return "";
  }
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= maxChars) {
    return cleaned;
  }
  return codePoints.slice(0, maxChars).join("");
}

function normalizeOptionalText(
  value: string | null | undefined,
  maxChars?: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const cleaned =
    maxChars !== undefined ? sanitizeExcerpt(value, maxChars) : value.trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeProb(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function normalizeLatencyMs(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.round(value));
}

function clampListLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LIST_LIMIT;
  }
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(limit)));
}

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
  private readonly maxEntries: number;
  private readonly nowMs: () => number;

  private readonly insertStmt: Statement<
    ProactiveTriggerRow,
    [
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
    ]
  >;
  private readonly pruneStmt: Statement<never, [number]>;
  private readonly listAllStmt: Statement<ProactiveTriggerRow, [number]>;
  private readonly listTriggeredStmt: Statement<ProactiveTriggerRow, [number]>;
  private readonly listByThreadStmt: Statement<
    ProactiveTriggerRow,
    [string, number]
  >;
  private readonly listTriggeredByThreadStmt: Statement<
    ProactiveTriggerRow,
    [string, number]
  >;
  private readonly summaryStmt: Statement<SummaryRow, []>;
  private readonly deleteAllStmt: Statement<never, []>;

  constructor(db: Database, options: ProactiveTriggerStoreOptions = {}) {
    this.db = db;
    this.maxEntries = Math.max(
      1,
      Math.trunc(options.maxEntries ?? DEFAULT_MAX_ENTRIES),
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
        action TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT,
        prob_react REAL NOT NULL,
        prob_world REAL NOT NULL,
        prob_memory REAL NOT NULL,
        prob_social REAL NOT NULL,
        latency_ms INTEGER,
        model_variant TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_created
        ON proactive_trigger_logs(created_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_thread_created
        ON proactive_trigger_logs(thread_key, created_at DESC);
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO proactive_trigger_logs (
        thread_key,
        chat_id,
        topic_id,
        chat_title,
        telegram_message_id,
        sender_id,
        sender_name,
        message_excerpt,
        action,
        outcome,
        reason,
        prob_react,
        prob_world,
        prob_memory,
        prob_social,
        latency_ms,
        model_variant,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `);

    this.pruneStmt = this.db.prepare(`
      DELETE FROM proactive_trigger_logs
      WHERE id NOT IN (
        SELECT id
        FROM proactive_trigger_logs
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      )
    `);

    this.listAllStmt = this.db.prepare(`
      SELECT *
      FROM proactive_trigger_logs
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);

    this.listTriggeredStmt = this.db.prepare(`
      SELECT *
      FROM proactive_trigger_logs
      WHERE action != 'silent' OR outcome = 'error'
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);

    this.listByThreadStmt = this.db.prepare(`
      SELECT *
      FROM proactive_trigger_logs
      WHERE thread_key = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);

    this.listTriggeredByThreadStmt = this.db.prepare(`
      SELECT *
      FROM proactive_trigger_logs
      WHERE thread_key = ? AND (action != 'silent' OR outcome = 'error')
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);

    this.summaryStmt = this.db.prepare(`
      SELECT
        COUNT(*) AS total_evaluated,
        SUM(CASE WHEN action != 'silent' THEN 1 ELSE 0 END) AS triggered_count,
        SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS error_count,
        MAX(created_at) AS last_evaluated_at,
        SUM(CASE WHEN action = 'react' THEN 1 ELSE 0 END) AS count_react,
        SUM(CASE WHEN action = 'reply_world' THEN 1 ELSE 0 END) AS count_world,
        SUM(CASE WHEN action = 'reply_memory' THEN 1 ELSE 0 END) AS count_memory,
        SUM(CASE WHEN action = 'reply_social' THEN 1 ELSE 0 END) AS count_social
      FROM proactive_trigger_logs
    `);

    this.deleteAllStmt = this.db.prepare("DELETE FROM proactive_trigger_logs");
  }

  record(input: RecordProactiveTriggerInput): ProactiveTriggerRecord {
    const createdAt = input.createdAt ?? this.nowMs();
    const messageExcerpt = sanitizeExcerpt(
      input.messageExcerpt,
      MAX_EXCERPT_CHARS,
    );

    const row = this.db.transaction(() => {
      const inserted = this.insertStmt.get(
        input.threadKey,
        input.chatId,
        input.topicId ?? null,
        normalizeOptionalText(input.chatTitle),
        input.telegramMessageId ?? null,
        input.senderId ?? null,
        normalizeOptionalText(input.senderName),
        messageExcerpt,
        input.action,
        input.outcome,
        normalizeOptionalText(input.reason, MAX_REASON_CHARS),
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
      this.pruneStmt.run(this.maxEntries);
      return inserted;
    })();

    return mapRow(row);
  }

  listRecent(
    options: ListProactiveTriggersOptions = {},
  ): ProactiveTriggerRecord[] {
    const limit = clampListLimit(options.limit);
    const threadKey = options.threadKey?.trim() || undefined;
    const triggeredOnly = options.triggeredOnly === true;

    let rows: ProactiveTriggerRow[];
    if (threadKey !== undefined) {
      rows = triggeredOnly
        ? this.listTriggeredByThreadStmt.all(threadKey, limit)
        : this.listByThreadStmt.all(threadKey, limit);
    } else {
      rows = triggeredOnly
        ? this.listTriggeredStmt.all(limit)
        : this.listAllStmt.all(limit);
    }

    return rows.map(mapRow);
  }

  getSummary(): ProactiveLogSummary {
    const row = this.summaryStmt.get();
    return {
      totalEvaluated: row?.total_evaluated ?? 0,
      triggeredCount: row?.triggered_count ?? 0,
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

  clear(): number {
    const result = this.deleteAllStmt.run();
    return result.changes;
  }
}
