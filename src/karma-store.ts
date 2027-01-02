import type { Database } from "bun:sqlite";
import {
  clampInt,
  normalizeOptionalText,
  runWriteTransaction,
  truncateCodePoints,
} from "./sqlite-helpers.ts";

export type KarmaStatus = "normal" | "warning" | "cooldown" | "blocked";
export type KarmaSeverity = "mild" | "moderate" | "severe";
export type KarmaCategory = "insult" | "harassment" | "provocation";
export type KarmaEventKind =
  "offense" | "cliff" | "admin_adjust" | "admin_reset" | "admin_unblock";
export type KarmaEvaluatorMode = "remote" | "hybrid" | "local";
export type KarmaEvaluationOutcome =
  | "gate_skipped"
  | "escalated"
  | "local_only"
  | "remote_only"
  | "sidecar_fallback";

export const DEFAULT_MAX_GATE_SKIPPED_EVAL_LOGS = 100_000;
export const DEFAULT_MAX_OTHER_EVAL_LOGS = 50_000;

export interface KarmaStoreOptions {
  maxEvalLogs?: number | undefined;
  maxGateSkippedEvalLogs?: number | undefined;
  maxOtherEvalLogs?: number | undefined;
}

export interface KarmaPolicy {
  warningThreshold: number; // default 35
  cooldownThreshold: number; // default 15
  cooldownMinutes: number; // default 15
  recoveryPerDay: number; // default 2
  recoveryPauseHours: number; // default 24
  penaltyMild: number; // default 10
  penaltyModerate: number; // default 18
  penaltySevere: number; // default 35
  firstBlockDays: number; // default 7
  secondBlockDays: number; // default 30
  probationScore: number; // default 40
}

export const DEFAULT_KARMA_POLICY: KarmaPolicy = {
  warningThreshold: 35,
  cooldownThreshold: 15,
  cooldownMinutes: 15,
  recoveryPerDay: 2,
  recoveryPauseHours: 24,
  penaltyMild: 10,
  penaltyModerate: 18,
  penaltySevere: 35,
  firstBlockDays: 7,
  secondBlockDays: 30,
  probationScore: 40,
};

export interface KarmaUserState {
  userId: number;
  senderName: string | null;
  score: number;
  status: KarmaStatus;
  strikeCount: number;
  blockedUntil: number | null;
  permanentlyBlocked: boolean;
  warningSent: boolean;
  lastOffenseAt: number | null;
  lastStrikeAt: number | null;
  updatedAt: number;
}

export interface KarmaEventRecord {
  id: number;
  userId: number;
  threadKey: string | null;
  kind: KarmaEventKind;
  severity: KarmaSeverity | null;
  category: KarmaCategory | null;
  confidence: number | null;
  delta: number;
  scoreAfter: number;
  multiplier: number | null;
  excerpt: string | null;
  createdAt: number;
}

export interface KarmaSummary {
  trackedCount: number;
  warningCount: number;
  cooldownCount: number;
  blockedCount: number;
}

export interface KarmaEvaluationLogInput {
  threadKey: string;
  telegramMessageId?: number | null | undefined;
  userId: number;
  senderName?: string | null | undefined;
  messageExcerpt?: string | null | undefined;
  mode: KarmaEvaluatorMode;
  sidecarVariant?: string | null | undefined;
  sidecarConfidence?: number | null | undefined;
  sidecarSeverity?: KarmaSeverity | null | undefined;
  sidecarCategory?: KarmaCategory | null | undefined;
  sidecarLatencyMs?: number | null | undefined;
  outcome: KarmaEvaluationOutcome;
  remoteToxic?: boolean | null | undefined;
  remoteConfidence?: number | null | undefined;
  remoteSeverity?: KarmaSeverity | null | undefined;
  remoteCategory?: KarmaCategory | null | undefined;
}

export interface KarmaEvaluationLogRecord {
  id: number;
  createdAt: number;
  threadKey: string;
  telegramMessageId: number | null;
  userId: number;
  senderName: string | null;
  messageExcerpt: string | null;
  mode: KarmaEvaluatorMode;
  sidecarVariant: string | null;
  sidecarConfidence: number | null;
  sidecarSeverity: KarmaSeverity | null;
  sidecarCategory: KarmaCategory | null;
  sidecarLatencyMs: number | null;
  outcome: KarmaEvaluationOutcome;
  remoteToxic: boolean | null;
  remoteConfidence: number | null;
  remoteSeverity: KarmaSeverity | null;
  remoteCategory: KarmaCategory | null;
}

export interface KarmaEvaluationLogSummary {
  totalCount: number;
  gateSkippedCount: number;
  gateSkippedRate: number;
  escalatedCount: number;
  localOnlyCount: number;
  remoteOnlyCount: number;
  sidecarFallbackCount: number;
  remoteToxicCount: number;
}

export type KarmaReplyDecision =
  | { allowed: false; reason: "blocked"; state: KarmaUserState }
  | {
      allowed: false;
      reason: "cooldown";
      state: KarmaUserState;
      retryAfterMs: number;
    }
  | {
      allowed: true;
      state: KarmaUserState;
      coolTone: boolean;
      shouldWarnOnce: boolean;
    };

interface UserKarmaRow {
  user_id: number;
  sender_name: string | null;
  score: number;
  score_updated_at: number;
  last_offense_at: number | null;
  strike_count: number;
  last_strike_at: number | null;
  blocked_until: number | null;
  permanently_blocked: number;
  warning_sent: number;
  last_cooldown_reply_at: number | null;
  updated_at: number;
}

interface KarmaEventRow {
  id: number;
  user_id: number;
  thread_key: string | null;
  kind: KarmaEventKind;
  severity: KarmaSeverity | null;
  category: KarmaCategory | null;
  confidence: number | null;
  delta: number;
  score_after: number;
  multiplier: number | null;
  excerpt: string | null;
  created_at: number;
}

interface KarmaEvaluationLogRow {
  id: number;
  created_at: number;
  thread_key: string;
  telegram_message_id: number | null;
  user_id: number;
  sender_name: string | null;
  message_excerpt: string | null;
  mode: KarmaEvaluatorMode;
  sidecar_variant: string | null;
  sidecar_confidence: number | null;
  sidecar_severity: KarmaSeverity | null;
  sidecar_category: KarmaCategory | null;
  sidecar_latency_ms: number | null;
  outcome: KarmaEvaluationOutcome;
  remote_toxic: number | null;
  remote_confidence: number | null;
  remote_severity: KarmaSeverity | null;
  remote_category: KarmaCategory | null;
}

interface KarmaEvaluationLogSummaryRow {
  total_count: number;
  gate_skipped_count: number;
  escalated_count: number;
  local_only_count: number;
  remote_only_count: number;
  sidecar_fallback_count: number;
  remote_toxic_count: number;
}

type InsertEvaluationLogParams = [
  number,
  string,
  number | null,
  number,
  string | null,
  string | null,
  KarmaEvaluatorMode,
  string | null,
  number | null,
  KarmaSeverity | null,
  KarmaCategory | null,
  number | null,
  KarmaEvaluationOutcome,
  number | null,
  number | null,
  KarmaSeverity | null,
  KarmaCategory | null,
];

interface RecordKarmaEventInput {
  userId: number;
  kind: KarmaEventKind;
  delta: number;
  scoreAfter: number;
  createdAt: number;
  threadKey?: string | null | undefined;
  severity?: KarmaSeverity | null | undefined;
  category?: KarmaCategory | null | undefined;
  confidence?: number | null | undefined;
  multiplier?: number | null | undefined;
  excerpt?: string | null | undefined;
}

type UpsertUserParams = [
  number,
  string | null,
  number,
  number,
  number | null,
  number,
  number | null,
  number | null,
  number,
  number,
  number | null,
  number,
];
type InsertEventParams = [
  number,
  string | null,
  KarmaEventKind,
  KarmaSeverity | null,
  KarmaCategory | null,
  number | null,
  number,
  number,
  number | null,
  string | null,
  number,
];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const REPEAT_WINDOW_DAYS = 7;
const STRIKE_DECAY_DAYS = 60;
const MAX_EXCERPT_CODE_POINTS = 200;
const MAX_EVAL_EXCERPT_CODE_POINTS = 240;
const MAX_EVAL_SENDER_NAME_CODE_POINTS = 120;
const MAX_EVAL_VARIANT_CODE_POINTS = 120;
const DEFAULT_EVENT_LIMIT = 50;
const DEFAULT_EVAL_LOG_LIMIT = 50;

const roundScore = (v: number): number => Math.round(v * 10) / 10;
const clampScore = (v: number): number =>
  roundScore(Math.min(100, Math.max(0, v)));

function assertValidUserId(userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error("Invalid userId: expected a positive safe integer.");
  }
}

function truncateExcerpt(excerpt: string | undefined): string | null {
  const trimmed = normalizeOptionalText(excerpt);
  return trimmed === null
    ? null
    : truncateCodePoints(trimmed, MAX_EXCERPT_CODE_POINTS);
}

function sanitizeLogText(
  value: string | null | undefined,
  maxCodePoints: number,
): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length === 0
    ? null
    : truncateCodePoints(cleaned, maxCodePoints);
}

function normalizePositiveMessageId(
  value: number | null | undefined,
): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function normalizeLatencyMs(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : null;
}

function normalizeFiniteNumber(
  value: number | null | undefined,
): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function buildDefaultUserState(
  userId: number,
  senderName: string | null = null,
): KarmaUserState {
  return {
    userId,
    senderName,
    score: 100,
    status: "normal",
    strikeCount: 0,
    blockedUntil: null,
    permanentlyBlocked: false,
    warningSent: false,
    lastOffenseAt: null,
    lastStrikeAt: null,
    updatedAt: 0,
  };
}

interface KarmaUserDetail {
  user: KarmaUserState;
  tracked: boolean;
  events: KarmaEventRecord[];
}

const REPEAT_MULTIPLIERS = [1.0, 1.2, 1.4, 1.75] as const;
const STATUS_RANK: Record<KarmaStatus, number> = {
  blocked: 1,
  cooldown: 2,
  warning: 3,
  normal: 4,
};

function deriveStatus(score: number, policy: KarmaPolicy): KarmaStatus {
  if (score <= policy.cooldownThreshold) return "cooldown";
  return score <= policy.warningThreshold ? "warning" : "normal";
}

const resolveRepeatMultiplier = (count: number): number =>
  REPEAT_MULTIPLIERS[Math.min(3, Math.max(0, count))]!;

const resolveBasePenalty = (s: KarmaSeverity, p: KarmaPolicy): number =>
  s === "mild"
    ? p.penaltyMild
    : s === "moderate"
      ? p.penaltyModerate
      : p.penaltySevere;

const statusSortRank = (s: KarmaUserState): number =>
  s.permanentlyBlocked ? 0 : STATUS_RANK[s.status];

function mapEventRow(row: KarmaEventRow): KarmaEventRecord {
  return {
    id: row.id,
    userId: row.user_id,
    threadKey: row.thread_key,
    kind: row.kind,
    severity: row.severity,
    category: row.category,
    confidence: row.confidence,
    delta: row.delta,
    scoreAfter: row.score_after,
    multiplier: row.multiplier,
    excerpt: row.excerpt,
    createdAt: row.created_at,
  };
}

function mapEvaluationLogRow(
  row: KarmaEvaluationLogRow,
): KarmaEvaluationLogRecord {
  return {
    id: row.id,
    createdAt: row.created_at,
    threadKey: row.thread_key,
    telegramMessageId: row.telegram_message_id,
    userId: row.user_id,
    senderName: row.sender_name,
    messageExcerpt: row.message_excerpt,
    mode: row.mode,
    sidecarVariant: row.sidecar_variant,
    sidecarConfidence: row.sidecar_confidence,
    sidecarSeverity: row.sidecar_severity,
    sidecarCategory: row.sidecar_category,
    sidecarLatencyMs: row.sidecar_latency_ms,
    outcome: row.outcome,
    remoteToxic: row.remote_toxic === null ? null : row.remote_toxic === 1,
    remoteConfidence: row.remote_confidence,
    remoteSeverity: row.remote_severity,
    remoteCategory: row.remote_category,
  };
}

function computeEffectiveState(
  row: UserKarmaRow,
  policy: KarmaPolicy,
  nowMs: number,
): KarmaUserState {
  const isPermBlocked = row.permanently_blocked === 1;
  if (
    isPermBlocked ||
    (row.blocked_until !== null && nowMs < row.blocked_until)
  ) {
    return {
      userId: row.user_id,
      senderName: row.sender_name,
      score: 0,
      status: "blocked",
      strikeCount: row.strike_count,
      blockedUntil: isPermBlocked ? null : row.blocked_until,
      permanentlyBlocked: isPermBlocked,
      warningSent: false,
      lastOffenseAt: row.last_offense_at,
      lastStrikeAt: row.last_strike_at,
      updatedAt: row.updated_at,
    };
  }

  const blockExpired = row.blocked_until !== null && nowMs >= row.blocked_until;
  const baseScore = blockExpired ? policy.probationScore : row.score;
  const baseScoreUpdatedAt = blockExpired
    ? (row.blocked_until as number)
    : row.score_updated_at;

  let rawScore = baseScore;
  if (policy.recoveryPerDay > 0) {
    const pauseUntil =
      row.last_offense_at !== null
        ? row.last_offense_at + policy.recoveryPauseHours * HOUR_MS
        : 0;
    const recoveryStart = Math.max(baseScoreUpdatedAt, pauseUntil);
    if (nowMs > recoveryStart) {
      rawScore += ((nowMs - recoveryStart) / DAY_MS) * policy.recoveryPerDay;
    }
  }

  const score = clampScore(rawScore);
  let strikeCount = row.strike_count;
  if (strikeCount > 0 && row.last_strike_at !== null) {
    const lastActivity = Math.max(
      row.last_strike_at,
      row.blocked_until ?? 0,
      row.last_offense_at ?? 0,
    );
    if (nowMs - lastActivity >= STRIKE_DECAY_DAYS * DAY_MS) {
      strikeCount = 0;
    }
  }

  return {
    userId: row.user_id,
    senderName: row.sender_name,
    score,
    status: deriveStatus(score, policy),
    strikeCount,
    blockedUntil: null,
    permanentlyBlocked: false,
    warningSent: row.warning_sent === 1 && score <= policy.warningThreshold,
    lastOffenseAt: row.last_offense_at,
    lastStrikeAt: row.last_strike_at,
    updatedAt: row.updated_at,
  };
}

export class KarmaStore {
  private readonly db: Database;
  private readonly getNowMs: () => number;
  private readonly maxGateSkippedEvalLogs: number;
  private readonly maxOtherEvalLogs: number;
  // In-memory bucket counts assume a single KarmaStore instance owns this Database handle.
  // Cross-connection writes are detected via PRAGMA data_version and force a COUNT(*) re-seed.
  private gateSkippedEvalLogCount: number | null = null;
  private otherEvalLogCount: number | null = null;
  private lastDataVersion: number | null = null;
  private readonly stmts: ReturnType<KarmaStore["prepareStatements"]>;

  constructor(
    db: Database,
    getNowMs: () => number = () => Date.now(),
    options?: KarmaStoreOptions,
  ) {
    this.db = db;
    this.getNowMs = getNowMs;
    this.maxGateSkippedEvalLogs = clampInt(
      options?.maxGateSkippedEvalLogs ?? options?.maxEvalLogs,
      1,
      Number.MAX_SAFE_INTEGER,
      DEFAULT_MAX_GATE_SKIPPED_EVAL_LOGS,
    );
    this.maxOtherEvalLogs = clampInt(
      options?.maxOtherEvalLogs ?? options?.maxEvalLogs,
      1,
      Number.MAX_SAFE_INTEGER,
      DEFAULT_MAX_OTHER_EVAL_LOGS,
    );

    this.db.run(`
      CREATE TABLE IF NOT EXISTS user_karma (
        user_id INTEGER PRIMARY KEY,
        sender_name TEXT,
        score REAL NOT NULL DEFAULT 100 CHECK(score >= 0 AND score <= 100),
        score_updated_at INTEGER NOT NULL,
        last_offense_at INTEGER,
        strike_count INTEGER NOT NULL DEFAULT 0 CHECK(strike_count >= 0),
        last_strike_at INTEGER,
        blocked_until INTEGER,
        permanently_blocked INTEGER NOT NULL DEFAULT 0 CHECK(permanently_blocked IN (0, 1)),
        warning_sent INTEGER NOT NULL DEFAULT 0 CHECK(warning_sent IN (0, 1)),
        last_cooldown_reply_at INTEGER,
        updated_at INTEGER NOT NULL,
        CHECK(NOT (permanently_blocked = 1 AND blocked_until IS NOT NULL))
      );
      CREATE TABLE IF NOT EXISTS karma_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        thread_key TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('offense', 'cliff', 'admin_adjust', 'admin_reset', 'admin_unblock')),
        severity TEXT CHECK(severity IS NULL OR severity IN ('mild', 'moderate', 'severe')),
        category TEXT CHECK(category IS NULL OR category IN ('insult', 'harassment', 'provocation')),
        confidence REAL,
        delta REAL NOT NULL,
        score_after REAL NOT NULL CHECK(score_after >= 0 AND score_after <= 100),
        multiplier REAL,
        excerpt TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES user_karma(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_karma_events_user_created
        ON karma_events(user_id, created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS karma_evaluation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        thread_key TEXT NOT NULL,
        telegram_message_id INTEGER,
        user_id INTEGER NOT NULL,
        sender_name TEXT,
        message_excerpt TEXT,
        mode TEXT NOT NULL CHECK(mode IN ('remote', 'hybrid', 'local')),
        sidecar_variant TEXT,
        sidecar_confidence REAL,
        sidecar_severity TEXT CHECK(sidecar_severity IS NULL OR sidecar_severity IN ('mild', 'moderate', 'severe')),
        sidecar_category TEXT CHECK(sidecar_category IS NULL OR sidecar_category IN ('insult', 'harassment', 'provocation')),
        sidecar_latency_ms INTEGER CHECK(sidecar_latency_ms IS NULL OR sidecar_latency_ms >= 0),
        outcome TEXT NOT NULL CHECK(outcome IN ('gate_skipped', 'escalated', 'local_only', 'remote_only', 'sidecar_fallback')),
        remote_toxic INTEGER CHECK(remote_toxic IS NULL OR remote_toxic IN (0, 1)),
        remote_confidence REAL,
        remote_severity TEXT CHECK(remote_severity IS NULL OR remote_severity IN ('mild', 'moderate', 'severe')),
        remote_category TEXT CHECK(remote_category IS NULL OR remote_category IN ('insult', 'harassment', 'provocation'))
      );
      CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_created
        ON karma_evaluation_logs(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_thread_created
        ON karma_evaluation_logs(thread_key, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_outcome_created
        ON karma_evaluation_logs(outcome, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_non_skipped_created
        ON karma_evaluation_logs(created_at DESC, id DESC)
        WHERE outcome != 'gate_skipped';
      CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_summary
        ON karma_evaluation_logs(outcome, remote_toxic);
    `);

    this.stmts = this.prepareStatements(db);
  }

  private prepareStatements(db: Database) {
    return {
      selectUser: db.prepare<UserKarmaRow, [number]>(
        "SELECT * FROM user_karma WHERE user_id = ?",
      ),
      selectAllUsers: db.prepare<UserKarmaRow, []>("SELECT * FROM user_karma"),
      upsertUser: db.prepare<never, UpsertUserParams>(`
        INSERT INTO user_karma (
          user_id, sender_name, score, score_updated_at, last_offense_at,
          strike_count, last_strike_at, blocked_until, permanently_blocked,
          warning_sent, last_cooldown_reply_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          sender_name = excluded.sender_name, score = excluded.score,
          score_updated_at = excluded.score_updated_at,
          last_offense_at = excluded.last_offense_at,
          strike_count = excluded.strike_count,
          last_strike_at = excluded.last_strike_at,
          blocked_until = excluded.blocked_until,
          permanently_blocked = excluded.permanently_blocked,
          warning_sent = excluded.warning_sent,
          last_cooldown_reply_at = excluded.last_cooldown_reply_at,
          updated_at = excluded.updated_at
      `),
      insertEvent: db.prepare<never, InsertEventParams>(`
        INSERT INTO karma_events (
          user_id, thread_key, kind, severity, category, confidence,
          delta, score_after, multiplier, excerpt, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      countRecentOffenses: db.prepare<
        { count: number },
        [number, number, number]
      >(`
        SELECT COUNT(*) AS count FROM karma_events
        WHERE user_id = ?1 AND kind = 'offense'
          AND created_at >= ?2 AND created_at <= ?3
          AND id > COALESCE(
            (SELECT MAX(id) FROM karma_events WHERE user_id = ?1 AND kind = 'admin_reset'),
            0
          )
      `),
      selectUserEvents: db.prepare<KarmaEventRow, [number, number]>(`
        SELECT * FROM karma_events
        WHERE user_id = ?
        ORDER BY created_at DESC, id DESC LIMIT ?
      `),
      insertEvalLog: db.prepare<
        KarmaEvaluationLogRow,
        InsertEvaluationLogParams
      >(`
        INSERT INTO karma_evaluation_logs (
          created_at, thread_key, telegram_message_id, user_id, sender_name,
          message_excerpt, mode, sidecar_variant, sidecar_confidence,
          sidecar_severity, sidecar_category, sidecar_latency_ms, outcome,
          remote_toxic, remote_confidence, remote_severity, remote_category
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `),
      selectDataVersion: db.prepare<{ data_version: number }, []>(
        "PRAGMA data_version",
      ),
      countGateSkippedEvalLogs: db.prepare<{ count: number }, []>(`
        SELECT COUNT(*) AS count FROM karma_evaluation_logs
        WHERE outcome = 'gate_skipped'
      `),
      countOtherEvalLogs: db.prepare<{ count: number }, []>(`
        SELECT COUNT(*) AS count FROM karma_evaluation_logs
        WHERE outcome != 'gate_skipped'
      `),
      pruneGateSkippedEvalLogs: db.prepare<never, [number]>(`
        DELETE FROM karma_evaluation_logs
        WHERE id IN (
          SELECT id FROM karma_evaluation_logs
          WHERE outcome = 'gate_skipped'
          ORDER BY created_at ASC, id ASC
          LIMIT ?
        )
      `),
      pruneOtherEvalLogs: db.prepare<never, [number]>(`
        DELETE FROM karma_evaluation_logs
        WHERE id IN (
          SELECT id FROM karma_evaluation_logs
          WHERE outcome != 'gate_skipped'
          ORDER BY created_at ASC, id ASC
          LIMIT ?
        )
      `),
      listEvalLogsAll: db.prepare<KarmaEvaluationLogRow, [number]>(`
        SELECT * FROM karma_evaluation_logs
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      listEvalLogsByThread: db.prepare<KarmaEvaluationLogRow, [string, number]>(
        `
        SELECT * FROM karma_evaluation_logs
        WHERE thread_key = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `,
      ),
      listEvalLogsByOutcome: db.prepare<
        KarmaEvaluationLogRow,
        [KarmaEvaluationOutcome, number]
      >(`
        SELECT * FROM karma_evaluation_logs
        WHERE outcome = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      listEvalLogsByThreadAndOutcome: db.prepare<
        KarmaEvaluationLogRow,
        [string, KarmaEvaluationOutcome, number]
      >(`
        SELECT * FROM karma_evaluation_logs
        WHERE thread_key = ? AND outcome = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      selectEvalLogSummary: db.prepare<KarmaEvaluationLogSummaryRow, []>(`
        SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(CASE WHEN outcome = 'gate_skipped' THEN 1 ELSE 0 END), 0) AS gate_skipped_count,
          COALESCE(SUM(CASE WHEN outcome = 'escalated' THEN 1 ELSE 0 END), 0) AS escalated_count,
          COALESCE(SUM(CASE WHEN outcome = 'local_only' THEN 1 ELSE 0 END), 0) AS local_only_count,
          COALESCE(SUM(CASE WHEN outcome = 'remote_only' THEN 1 ELSE 0 END), 0) AS remote_only_count,
          COALESCE(SUM(CASE WHEN outcome = 'sidecar_fallback' THEN 1 ELSE 0 END), 0) AS sidecar_fallback_count,
          COALESCE(SUM(CASE WHEN remote_toxic = 1 THEN 1 ELSE 0 END), 0) AS remote_toxic_count
        FROM karma_evaluation_logs
      `),
    };
  }

  private upsertUser(
    userId: number,
    nowMs: number,
    fields: Partial<UserKarmaRow>,
  ): UserKarmaRow {
    const row: UserKarmaRow = {
      user_id: userId,
      sender_name: fields.sender_name ?? null,
      score: fields.score ?? 100,
      score_updated_at: fields.score_updated_at ?? nowMs,
      last_offense_at: fields.last_offense_at ?? null,
      strike_count: fields.strike_count ?? 0,
      last_strike_at: fields.last_strike_at ?? null,
      blocked_until: fields.blocked_until ?? null,
      permanently_blocked: fields.permanently_blocked ?? 0,
      warning_sent: fields.warning_sent ?? 0,
      last_cooldown_reply_at: fields.last_cooldown_reply_at ?? null,
      updated_at: fields.updated_at ?? nowMs,
    };
    this.stmts.upsertUser.run(
      row.user_id,
      row.sender_name,
      row.score,
      row.score_updated_at,
      row.last_offense_at,
      row.strike_count,
      row.last_strike_at,
      row.blocked_until,
      row.permanently_blocked,
      row.warning_sent,
      row.last_cooldown_reply_at,
      row.updated_at,
    );
    return row;
  }

  private recordEvent(ev: RecordKarmaEventInput): void {
    this.stmts.insertEvent.run(
      ev.userId,
      ev.threadKey ?? null,
      ev.kind,
      ev.severity ?? null,
      ev.category ?? null,
      ev.confidence ?? null,
      ev.delta,
      ev.scoreAfter,
      ev.multiplier ?? null,
      ev.excerpt ?? null,
      ev.createdAt,
    );
  }

  evaluateReplyAccess(
    userId: number,
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaReplyDecision {
    const row = this.stmts.selectUser.get(userId);
    if (!row) {
      return {
        allowed: true,
        state: buildDefaultUserState(userId),
        coolTone: false,
        shouldWarnOnce: false,
      };
    }

    const state = computeEffectiveState(row, policy, nowMs);
    if (state.status === "blocked") {
      return { allowed: false, reason: "blocked", state };
    }

    if (state.status === "cooldown" && row.last_cooldown_reply_at !== null) {
      const elapsed = nowMs - row.last_cooldown_reply_at;
      const cooldownMs = policy.cooldownMinutes * MINUTE_MS;
      if (elapsed < cooldownMs) {
        return {
          allowed: false,
          reason: "cooldown",
          state,
          retryAfterMs: cooldownMs - elapsed,
        };
      }
    }

    const coolTone = state.status === "warning" || state.status === "cooldown";
    const warningAlreadySent =
      row.warning_sent === 1 && state.score <= policy.warningThreshold;
    return {
      allowed: true,
      state,
      coolTone,
      shouldWarnOnce: coolTone && !warningAlreadySent,
    };
  }

  markReplySent(
    userId: number,
    policy: KarmaPolicy,
    options: {
      warned?: boolean | undefined;
      inCooldown?: boolean | undefined;
      senderName?: string | undefined;
    },
    nowMs: number = this.getNowMs(),
  ): void {
    const row = this.stmts.selectUser.get(userId);
    if (!row) return;

    const effective = computeEffectiveState(row, policy, nowMs);
    const nextSenderName = normalizeOptionalText(options.senderName);
    const shouldUpdateSenderName =
      nextSenderName !== null && nextSenderName !== row.sender_name;
    const shouldWarn =
      options.warned === true &&
      (effective.status === "warning" || effective.status === "cooldown");
    const shouldMarkCooldown =
      options.inCooldown === true && effective.status === "cooldown";
    if (!shouldWarn && !shouldMarkCooldown && !shouldUpdateSenderName) return;

    this.upsertUser(row.user_id, nowMs, {
      ...row,
      sender_name: shouldUpdateSenderName ? nextSenderName : row.sender_name,
      warning_sent: shouldWarn ? 1 : row.warning_sent,
      last_cooldown_reply_at: shouldMarkCooldown
        ? nowMs
        : row.last_cooldown_reply_at,
      updated_at: nowMs,
    });
  }

  recordOffense(
    input: {
      userId: number;
      senderName?: string | undefined;
      threadKey?: string | undefined;
      severity: KarmaSeverity;
      category: KarmaCategory;
      confidence: number;
      excerpt?: string | undefined;
    },
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): {
    state: KarmaUserState;
    cliffTriggered: boolean;
    penalty: number;
    multiplier?: number | undefined;
  } {
    assertValidUserId(input.userId);

    return runWriteTransaction(this.db, () => {
      const existing = this.stmts.selectUser.get(input.userId);
      const effective = existing
        ? computeEffectiveState(existing, policy, nowMs)
        : buildDefaultUserState(input.userId);
      if (effective.status === "blocked") {
        return { state: effective, cliffTriggered: false, penalty: 0 };
      }

      const recentOffenseCount =
        this.stmts.countRecentOffenses.get(
          input.userId,
          nowMs - REPEAT_WINDOW_DAYS * DAY_MS,
          nowMs,
        )?.count ?? 0;
      const multiplier = resolveRepeatMultiplier(recentOffenseCount);
      const penalty = roundScore(
        resolveBasePenalty(input.severity, policy) * multiplier,
      );
      const nextScore = Math.max(0, roundScore(effective.score - penalty));
      const senderName =
        normalizeOptionalText(input.senderName) ??
        existing?.sender_name ??
        null;
      const threadKey = input.threadKey ?? null;

      let savedRow: UserKarmaRow;
      let cliffExcerpt: string | null = null;
      if (nextScore <= 0) {
        const nextStrikes = effective.strikeCount + 1;
        const blockedUntil =
          nextStrikes === 1
            ? nowMs + policy.firstBlockDays * DAY_MS
            : nextStrikes === 2
              ? nowMs + policy.secondBlockDays * DAY_MS
              : null;
        cliffExcerpt =
          nextStrikes === 1
            ? `Strike 1: ${policy.firstBlockDays}d block`
            : nextStrikes === 2
              ? `Strike 2: ${policy.secondBlockDays}d block`
              : `Strike ${nextStrikes}: permanent block`;

        savedRow = this.upsertUser(input.userId, nowMs, {
          sender_name: senderName,
          score: 0,
          last_offense_at: nowMs,
          strike_count: nextStrikes,
          last_strike_at: nowMs,
          blocked_until: blockedUntil,
          permanently_blocked: nextStrikes >= 3 ? 1 : 0,
        });
      } else {
        const strikeCount = effective.strikeCount;
        savedRow = this.upsertUser(input.userId, nowMs, {
          sender_name: senderName,
          score: nextScore,
          last_offense_at: nowMs,
          strike_count: strikeCount,
          last_strike_at:
            strikeCount === 0 ? null : (existing?.last_strike_at ?? null),
          warning_sent:
            effective.score > policy.warningThreshold
              ? 0
              : (existing?.warning_sent ?? 0),
          last_cooldown_reply_at: existing?.last_cooldown_reply_at ?? null,
        });
      }

      this.recordEvent({
        userId: input.userId,
        threadKey,
        kind: "offense",
        severity: input.severity,
        category: input.category,
        confidence: input.confidence,
        delta: roundScore(nextScore - effective.score),
        scoreAfter: nextScore,
        multiplier,
        excerpt: truncateExcerpt(input.excerpt),
        createdAt: nowMs,
      });

      if (cliffExcerpt !== null) {
        this.recordEvent({
          userId: input.userId,
          threadKey,
          kind: "cliff",
          delta: 0,
          scoreAfter: 0,
          excerpt: cliffExcerpt,
          createdAt: nowMs,
        });
      }

      return {
        state: computeEffectiveState(savedRow, policy, nowMs),
        cliffTriggered: nextScore <= 0,
        penalty,
        multiplier,
      };
    });
  }

  getSummary(
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaSummary {
    const rows = this.stmts.selectAllUsers.all();
    let warningCount = 0;
    let cooldownCount = 0;
    let blockedCount = 0;
    for (const row of rows) {
      const status = computeEffectiveState(row, policy, nowMs).status;
      if (status === "warning") warningCount++;
      else if (status === "cooldown") cooldownCount++;
      else if (status === "blocked") blockedCount++;
    }
    return {
      trackedCount: rows.length,
      warningCount,
      cooldownCount,
      blockedCount,
    };
  }

  listUsers(
    policy: KarmaPolicy,
    options?: { nowMs?: number | undefined; limit?: number | undefined },
  ): KarmaUserState[] {
    const nowMs = options?.nowMs ?? this.getNowMs();
    const states = this.stmts.selectAllUsers
      .all()
      .map((row) => computeEffectiveState(row, policy, nowMs))
      .toSorted(
        (a, b) =>
          statusSortRank(a) - statusSortRank(b) ||
          a.score - b.score ||
          b.updatedAt - a.updatedAt ||
          a.userId - b.userId,
      );
    return options?.limit !== undefined
      ? states.slice(
          0,
          clampInt(options.limit, 0, Number.MAX_SAFE_INTEGER, states.length),
        )
      : states;
  }

  getUserState(
    userId: number,
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaUserState | null {
    const row = this.stmts.selectUser.get(userId);
    return row ? computeEffectiveState(row, policy, nowMs) : null;
  }

  getUserDetail(
    userId: number,
    policy: KarmaPolicy,
    options?: {
      nowMs?: number | undefined;
      eventLimit?: number | undefined;
      fallbackSenderName?: string | null | undefined;
    },
  ): KarmaUserDetail {
    const nowMs = options?.nowMs ?? this.getNowMs();
    const eventLimit = clampInt(
      options?.eventLimit,
      0,
      Number.MAX_SAFE_INTEGER,
      DEFAULT_EVENT_LIMIT,
    );
    const row = this.stmts.selectUser.get(userId);
    const fallbackSenderName = options?.fallbackSenderName ?? null;
    const user = row
      ? computeEffectiveState(row, policy, nowMs)
      : buildDefaultUserState(userId, fallbackSenderName);
    if (row && user.senderName === null && fallbackSenderName !== null) {
      user.senderName = fallbackSenderName;
    }

    return {
      user,
      tracked: row !== null,
      events: this.stmts.selectUserEvents
        .all(userId, eventLimit)
        .map(mapEventRow),
    };
  }

  adjustUser(
    input: {
      userId: number;
      delta?: number | undefined;
      score?: number | undefined;
      unblock?: boolean | undefined;
      senderName?: string | undefined;
      note?: string | undefined;
    },
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaUserDetail {
    assertValidUserId(input.userId);
    if (input.delta !== undefined && !Number.isFinite(input.delta)) {
      throw new Error("Invalid delta: expected a finite number.");
    }
    if (input.score !== undefined && !Number.isFinite(input.score)) {
      throw new Error("Invalid score: expected a finite number.");
    }

    return runWriteTransaction(this.db, () => {
      const existing = this.stmts.selectUser.get(input.userId);
      const effective = existing
        ? computeEffectiveState(existing, policy, nowMs)
        : buildDefaultUserState(input.userId);
      const hasScoreAdjustment =
        input.score !== undefined || input.delta !== undefined;
      const isUnblockOnly = input.unblock === true && !hasScoreAdjustment;

      if (
        hasScoreAdjustment ||
        (isUnblockOnly && effective.status === "blocked")
      ) {
        const targetScore = isUnblockOnly
          ? clampScore(Math.max(effective.score, policy.probationScore))
          : clampScore(
              input.score !== undefined
                ? input.score
                : effective.score + (input.delta ?? 0),
            );
        const keepBlock =
          !isUnblockOnly &&
          effective.status === "blocked" &&
          !(targetScore > 0 || input.unblock === true);
        const strikeCount = effective.strikeCount;

        this.upsertUser(input.userId, nowMs, {
          sender_name:
            normalizeOptionalText(input.senderName) ??
            existing?.sender_name ??
            null,
          score: targetScore,
          last_offense_at: existing?.last_offense_at ?? null,
          strike_count: strikeCount,
          last_strike_at:
            strikeCount === 0 ? null : (existing?.last_strike_at ?? null),
          blocked_until: keepBlock ? (existing?.blocked_until ?? null) : null,
          permanently_blocked: keepBlock
            ? (existing?.permanently_blocked ?? 0)
            : 0,
          warning_sent:
            targetScore > policy.warningThreshold
              ? 0
              : (existing?.warning_sent ?? 0),
          last_cooldown_reply_at:
            isUnblockOnly || targetScore > policy.cooldownThreshold
              ? null
              : (existing?.last_cooldown_reply_at ?? null),
        });
        this.recordEvent({
          userId: input.userId,
          kind: isUnblockOnly ? "admin_unblock" : "admin_adjust",
          delta: roundScore(targetScore - effective.score),
          scoreAfter: targetScore,
          excerpt: truncateExcerpt(input.note),
          createdAt: nowMs,
        });
      }

      return this.getUserDetail(input.userId, policy, { nowMs });
    });
  }

  resetUser(
    input: {
      userId: number;
      senderName?: string | undefined;
      note?: string | undefined;
    },
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaUserDetail {
    assertValidUserId(input.userId);

    return runWriteTransaction(this.db, () => {
      const existing = this.stmts.selectUser.get(input.userId);
      const effective = existing
        ? computeEffectiveState(existing, policy, nowMs)
        : buildDefaultUserState(input.userId);

      this.upsertUser(input.userId, nowMs, {
        sender_name:
          normalizeOptionalText(input.senderName) ??
          existing?.sender_name ??
          null,
        score: 100,
      });
      this.recordEvent({
        userId: input.userId,
        kind: "admin_reset",
        delta: roundScore(100 - effective.score),
        scoreAfter: 100,
        excerpt: truncateExcerpt(input.note),
        createdAt: nowMs,
      });

      return this.getUserDetail(input.userId, policy, { nowMs });
    });
  }

  private syncBucketCountsWithDataVersion(): void {
    const version = this.stmts.selectDataVersion.get()?.data_version ?? null;
    if (this.lastDataVersion !== null && version !== this.lastDataVersion) {
      this.gateSkippedEvalLogCount = null;
      this.otherEvalLogCount = null;
    }
    this.lastDataVersion = version;
  }

  recordEvaluationLog(
    input: KarmaEvaluationLogInput,
    nowMs: number = this.getNowMs(),
  ): KarmaEvaluationLogRecord {
    assertValidUserId(input.userId);
    const threadKey = input.threadKey.trim();
    if (!threadKey) {
      throw new Error("Invalid threadKey: expected a non-empty string.");
    }

    const isGateSkipped = input.outcome === "gate_skipped";
    try {
      return runWriteTransaction(this.db, () => {
        this.syncBucketCountsWithDataVersion();
        const inserted = this.stmts.insertEvalLog.get(
          nowMs,
          threadKey,
          normalizePositiveMessageId(input.telegramMessageId),
          input.userId,
          sanitizeLogText(input.senderName, MAX_EVAL_SENDER_NAME_CODE_POINTS),
          sanitizeLogText(input.messageExcerpt, MAX_EVAL_EXCERPT_CODE_POINTS),
          input.mode,
          sanitizeLogText(input.sidecarVariant, MAX_EVAL_VARIANT_CODE_POINTS),
          normalizeFiniteNumber(input.sidecarConfidence),
          input.sidecarSeverity ?? null,
          input.sidecarCategory ?? null,
          normalizeLatencyMs(input.sidecarLatencyMs),
          input.outcome,
          input.remoteToxic === true
            ? 1
            : input.remoteToxic === false
              ? 0
              : null,
          normalizeFiniteNumber(input.remoteConfidence),
          input.remoteSeverity ?? null,
          input.remoteCategory ?? null,
        );
        if (!inserted) {
          throw new Error("Failed to insert karma evaluation log row.");
        }

        if (isGateSkipped) {
          if (this.gateSkippedEvalLogCount === null) {
            this.gateSkippedEvalLogCount =
              this.stmts.countGateSkippedEvalLogs.get()?.count ?? 0;
          } else {
            this.gateSkippedEvalLogCount += 1;
          }
          const excess =
            this.gateSkippedEvalLogCount - this.maxGateSkippedEvalLogs;
          if (excess > 0) {
            const deleted =
              this.stmts.pruneGateSkippedEvalLogs.run(excess).changes;
            this.gateSkippedEvalLogCount =
              deleted < excess ? null : this.gateSkippedEvalLogCount - deleted;
          }
        } else {
          if (this.otherEvalLogCount === null) {
            this.otherEvalLogCount =
              this.stmts.countOtherEvalLogs.get()?.count ?? 0;
          } else {
            this.otherEvalLogCount += 1;
          }
          const excess = this.otherEvalLogCount - this.maxOtherEvalLogs;
          if (excess > 0) {
            const deleted = this.stmts.pruneOtherEvalLogs.run(excess).changes;
            this.otherEvalLogCount =
              deleted < excess ? null : this.otherEvalLogCount - deleted;
          }
        }

        return mapEvaluationLogRow(inserted);
      });
    } catch (error) {
      if (isGateSkipped) {
        this.gateSkippedEvalLogCount = null;
      } else {
        this.otherEvalLogCount = null;
      }
      throw error;
    }
  }

  listEvaluationLogs(options?: {
    limit?: number | undefined;
    threadKey?: string | undefined;
    outcome?: KarmaEvaluationOutcome | undefined;
  }): KarmaEvaluationLogRecord[] {
    const limit = clampInt(
      options?.limit,
      0,
      Math.min(
        Number.MAX_SAFE_INTEGER,
        this.maxGateSkippedEvalLogs + this.maxOtherEvalLogs,
      ),
      DEFAULT_EVAL_LOG_LIMIT,
    );
    if (limit === 0) return [];

    const threadKey = normalizeOptionalText(options?.threadKey);
    const outcome = options?.outcome;

    const rows =
      threadKey !== null
        ? outcome !== undefined
          ? this.stmts.listEvalLogsByThreadAndOutcome.all(
              threadKey,
              outcome,
              limit,
            )
          : this.stmts.listEvalLogsByThread.all(threadKey, limit)
        : outcome !== undefined
          ? this.stmts.listEvalLogsByOutcome.all(outcome, limit)
          : this.stmts.listEvalLogsAll.all(limit);
    return rows.map(mapEvaluationLogRow);
  }

  getEvaluationLogSummary(): KarmaEvaluationLogSummary {
    const row = this.stmts.selectEvalLogSummary.get();
    const totalCount = row?.total_count ?? 0;
    const gateSkippedCount = row?.gate_skipped_count ?? 0;
    return {
      totalCount,
      gateSkippedCount,
      gateSkippedRate: totalCount > 0 ? gateSkippedCount / totalCount : 0,
      escalatedCount: row?.escalated_count ?? 0,
      localOnlyCount: row?.local_only_count ?? 0,
      remoteOnlyCount: row?.remote_only_count ?? 0,
      sidecarFallbackCount: row?.sidecar_fallback_count ?? 0,
      remoteToxicCount: row?.remote_toxic_count ?? 0,
    };
  }
}
