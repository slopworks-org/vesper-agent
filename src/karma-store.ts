import type { Database, Statement } from "bun:sqlite";

export type KarmaStatus = "normal" | "warning" | "cooldown" | "blocked";
export type KarmaSeverity = "mild" | "moderate" | "severe";
export type KarmaCategory = "insult" | "harassment" | "provocation";
export type KarmaEventKind =
  "offense" | "cliff" | "admin_adjust" | "admin_reset" | "admin_unblock";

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

export type KarmaReplyDecision =
  | {
      allowed: false;
      reason: "blocked";
      state: KarmaUserState;
    }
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

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const REPEAT_WINDOW_DAYS = 7;
const STRIKE_DECAY_DAYS = 60;
const MAX_EXCERPT_CODE_POINTS = 200;
const DEFAULT_EVENT_LIMIT = 50;

function roundScore(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampScore(value: number): number {
  return roundScore(Math.min(100, Math.max(0, value)));
}

function assertValidUserId(userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error(`Invalid userId: expected a positive safe integer.`);
  }
}

function normalizeSenderName(senderName: string | undefined): string | null {
  if (senderName === undefined) {
    return null;
  }
  const trimmed = senderName.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateExcerpt(excerpt: string | undefined): string | null {
  if (excerpt === undefined) {
    return null;
  }
  const trimmed = excerpt.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const codePoints = Array.from(trimmed);
  if (codePoints.length <= MAX_EXCERPT_CODE_POINTS) {
    return trimmed;
  }
  return codePoints.slice(0, MAX_EXCERPT_CODE_POINTS).join("");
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

function deriveStatus(score: number, policy: KarmaPolicy): KarmaStatus {
  if (score <= policy.cooldownThreshold) {
    return "cooldown";
  }
  if (score <= policy.warningThreshold) {
    return "warning";
  }
  return "normal";
}

function resolveRepeatMultiplier(recentOffenseCount: number): number {
  if (recentOffenseCount <= 0) {
    return 1.0;
  }
  if (recentOffenseCount === 1) {
    return 1.2;
  }
  if (recentOffenseCount === 2) {
    return 1.4;
  }
  return 1.75;
}

function resolveBasePenalty(
  severity: KarmaSeverity,
  policy: KarmaPolicy,
): number {
  switch (severity) {
    case "mild":
      return policy.penaltyMild;
    case "moderate":
      return policy.penaltyModerate;
    case "severe":
      return policy.penaltySevere;
  }
}

function statusSortRank(state: KarmaUserState): number {
  if (state.permanentlyBlocked) {
    return 0;
  }
  if (state.status === "blocked") {
    return 1;
  }
  if (state.status === "cooldown") {
    return 2;
  }
  if (state.status === "warning") {
    return 3;
  }
  return 4;
}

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

function computeEffectiveState(
  row: UserKarmaRow,
  policy: KarmaPolicy,
  nowMs: number,
): KarmaUserState {
  if (row.permanently_blocked === 1) {
    return {
      userId: row.user_id,
      senderName: row.sender_name,
      score: 0,
      status: "blocked",
      strikeCount: row.strike_count,
      blockedUntil: null,
      permanentlyBlocked: true,
      warningSent: false,
      lastOffenseAt: row.last_offense_at,
      lastStrikeAt: row.last_strike_at,
      updatedAt: row.updated_at,
    };
  }

  if (row.blocked_until !== null && nowMs < row.blocked_until) {
    return {
      userId: row.user_id,
      senderName: row.sender_name,
      score: 0,
      status: "blocked",
      strikeCount: row.strike_count,
      blockedUntil: row.blocked_until,
      permanentlyBlocked: false,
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
  const status = deriveStatus(score, policy);
  const warningSent =
    row.warning_sent === 1 && score <= policy.warningThreshold;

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
    status,
    strikeCount,
    blockedUntil: null,
    permanentlyBlocked: false,
    warningSent,
    lastOffenseAt: row.last_offense_at,
    lastStrikeAt: row.last_strike_at,
    updatedAt: row.updated_at,
  };
}

export class KarmaStore {
  private readonly db: Database;
  private readonly getNowMs: () => number;

  private readonly selectUserStmt: Statement<UserKarmaRow, [number]>;
  private readonly selectAllUsersStmt: Statement<UserKarmaRow, []>;
  private readonly upsertUserStmt: Statement<
    never,
    [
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
    ]
  >;
  private readonly insertEventStmt: Statement<
    never,
    [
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
    ]
  >;
  private readonly countRecentOffensesStmt: Statement<
    { count: number },
    [number, number, number, number]
  >;
  private readonly selectUserEventsStmt: Statement<
    KarmaEventRow,
    [number, number]
  >;

  constructor(db: Database, getNowMs: () => number = () => Date.now()) {
    this.db = db;
    this.getNowMs = getNowMs;

    this.db.run(`
      CREATE TABLE IF NOT EXISTS user_karma (
        user_id INTEGER PRIMARY KEY,
        sender_name TEXT,
        score REAL NOT NULL DEFAULT 100,
        score_updated_at INTEGER NOT NULL,
        last_offense_at INTEGER,
        strike_count INTEGER NOT NULL DEFAULT 0,
        last_strike_at INTEGER,
        blocked_until INTEGER,
        permanently_blocked INTEGER NOT NULL DEFAULT 0,
        warning_sent INTEGER NOT NULL DEFAULT 0,
        last_cooldown_reply_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS karma_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        thread_key TEXT,
        kind TEXT NOT NULL,
        severity TEXT,
        category TEXT,
        confidence REAL,
        delta REAL NOT NULL,
        score_after REAL NOT NULL,
        multiplier REAL,
        excerpt TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_karma_events_user_created
        ON karma_events(user_id, created_at DESC, id DESC);
    `);

    this.selectUserStmt = this.db.prepare(
      "SELECT * FROM user_karma WHERE user_id = ?",
    );
    this.selectAllUsersStmt = this.db.prepare("SELECT * FROM user_karma");
    this.upsertUserStmt = this.db.prepare(`
      INSERT INTO user_karma (
        user_id,
        sender_name,
        score,
        score_updated_at,
        last_offense_at,
        strike_count,
        last_strike_at,
        blocked_until,
        permanently_blocked,
        warning_sent,
        last_cooldown_reply_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        sender_name = excluded.sender_name,
        score = excluded.score,
        score_updated_at = excluded.score_updated_at,
        last_offense_at = excluded.last_offense_at,
        strike_count = excluded.strike_count,
        last_strike_at = excluded.last_strike_at,
        blocked_until = excluded.blocked_until,
        permanently_blocked = excluded.permanently_blocked,
        warning_sent = excluded.warning_sent,
        last_cooldown_reply_at = excluded.last_cooldown_reply_at,
        updated_at = excluded.updated_at
    `);
    this.insertEventStmt = this.db.prepare(`
      INSERT INTO karma_events (
        user_id,
        thread_key,
        kind,
        severity,
        category,
        confidence,
        delta,
        score_after,
        multiplier,
        excerpt,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.countRecentOffensesStmt = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM karma_events
      WHERE user_id = ?
        AND kind = 'offense'
        AND created_at >= ?
        AND created_at <= ?
        AND id > COALESCE(
          (
            SELECT MAX(id)
            FROM karma_events
            WHERE user_id = ?
              AND kind = 'admin_reset'
          ),
          0
        )
    `);
    this.selectUserEventsStmt = this.db.prepare(`
      SELECT *
      FROM karma_events
      WHERE user_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);
  }

  evaluateReplyAccess(
    userId: number,
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaReplyDecision {
    const row = this.selectUserStmt.get(userId);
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
      return {
        allowed: false,
        reason: "blocked",
        state,
      };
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
    const shouldWarnOnce = coolTone && !warningAlreadySent;

    return {
      allowed: true,
      state,
      coolTone,
      shouldWarnOnce,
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
    const row = this.selectUserStmt.get(userId);
    if (!row) {
      return;
    }

    const effective = computeEffectiveState(row, policy, nowMs);
    const nextSenderName = normalizeSenderName(options.senderName);
    const shouldUpdateSenderName =
      nextSenderName !== null && nextSenderName !== row.sender_name;
    const shouldWarn =
      options.warned === true &&
      (effective.status === "warning" || effective.status === "cooldown");
    const shouldMarkCooldown =
      options.inCooldown === true && effective.status === "cooldown";

    if (!shouldWarn && !shouldMarkCooldown && !shouldUpdateSenderName) {
      return;
    }

    this.upsertUserStmt.run(
      row.user_id,
      shouldUpdateSenderName ? nextSenderName : row.sender_name,
      row.score,
      row.score_updated_at,
      row.last_offense_at,
      row.strike_count,
      row.last_strike_at,
      row.blocked_until,
      row.permanently_blocked,
      shouldWarn ? 1 : row.warning_sent,
      shouldMarkCooldown ? nowMs : row.last_cooldown_reply_at,
      nowMs,
    );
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

    return this.db.transaction(() => {
      const existing = this.selectUserStmt.get(input.userId);
      const effective = existing
        ? computeEffectiveState(existing, policy, nowMs)
        : buildDefaultUserState(input.userId);

      if (effective.status === "blocked") {
        return {
          state: effective,
          cliffTriggered: false,
          penalty: 0,
        };
      }

      const recentRow = this.countRecentOffensesStmt.get(
        input.userId,
        nowMs - REPEAT_WINDOW_DAYS * DAY_MS,
        nowMs,
        input.userId,
      );
      const recentOffenseCount = recentRow?.count ?? 0;
      const multiplier = resolveRepeatMultiplier(recentOffenseCount);
      const basePenalty = resolveBasePenalty(input.severity, policy);
      const penalty = roundScore(basePenalty * multiplier);
      const nextScore = Math.max(0, roundScore(effective.score - penalty));
      const delta = roundScore(nextScore - effective.score);
      const senderName =
        normalizeSenderName(input.senderName) ?? existing?.sender_name ?? null;
      const excerpt = truncateExcerpt(input.excerpt);
      const threadKey = input.threadKey ?? null;

      this.insertEventStmt.run(
        input.userId,
        threadKey,
        "offense",
        input.severity,
        input.category,
        input.confidence,
        delta,
        nextScore,
        multiplier,
        excerpt,
        nowMs,
      );

      if (nextScore <= 0) {
        const nextStrikes = effective.strikeCount + 1;
        let blockedUntil: number | null = null;
        let permanentlyBlocked = false;
        let cliffExcerpt: string;

        if (nextStrikes === 1) {
          blockedUntil = nowMs + policy.firstBlockDays * DAY_MS;
          cliffExcerpt = `Strike 1: ${policy.firstBlockDays}d block`;
        } else if (nextStrikes === 2) {
          blockedUntil = nowMs + policy.secondBlockDays * DAY_MS;
          cliffExcerpt = `Strike 2: ${policy.secondBlockDays}d block`;
        } else {
          permanentlyBlocked = true;
          cliffExcerpt = `Strike ${nextStrikes}: permanent block`;
        }

        this.insertEventStmt.run(
          input.userId,
          threadKey,
          "cliff",
          null,
          null,
          null,
          0,
          0,
          null,
          cliffExcerpt,
          nowMs,
        );

        this.upsertUserStmt.run(
          input.userId,
          senderName,
          0,
          nowMs,
          nowMs,
          nextStrikes,
          nowMs,
          blockedUntil,
          permanentlyBlocked ? 1 : 0,
          0,
          null,
          nowMs,
        );
      } else {
        const nextWarningSent =
          effective.score > policy.warningThreshold
            ? 0
            : (existing?.warning_sent ?? 0);
        const strikeCount = effective.strikeCount;
        const lastStrikeAt =
          strikeCount === 0 ? null : (existing?.last_strike_at ?? null);

        this.upsertUserStmt.run(
          input.userId,
          senderName,
          nextScore,
          nowMs,
          nowMs,
          strikeCount,
          lastStrikeAt,
          null,
          0,
          nextWarningSent,
          existing?.last_cooldown_reply_at ?? null,
          nowMs,
        );
      }

      const updatedRow = this.selectUserStmt.get(input.userId);
      const updatedState = updatedRow
        ? computeEffectiveState(updatedRow, policy, nowMs)
        : buildDefaultUserState(input.userId, senderName);

      return {
        state: updatedState,
        cliffTriggered: nextScore <= 0,
        penalty,
        multiplier,
      };
    })();
  }

  getSummary(
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaSummary {
    const rows = this.selectAllUsersStmt.all();
    let warningCount = 0;
    let cooldownCount = 0;
    let blockedCount = 0;

    for (const row of rows) {
      const state = computeEffectiveState(row, policy, nowMs);
      switch (state.status) {
        case "warning":
          warningCount++;
          break;
        case "cooldown":
          cooldownCount++;
          break;
        case "blocked":
          blockedCount++;
          break;
        case "normal":
          break;
      }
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
    const rows = this.selectAllUsersStmt.all();
    const states = rows.map((row) => computeEffectiveState(row, policy, nowMs));

    states.sort((a, b) => {
      const rankDiff = statusSortRank(a) - statusSortRank(b);
      if (rankDiff !== 0) {
        return rankDiff;
      }
      if (a.score !== b.score) {
        return a.score - b.score;
      }
      if (a.updatedAt !== b.updatedAt) {
        return b.updatedAt - a.updatedAt;
      }
      return a.userId - b.userId;
    });

    if (options?.limit !== undefined) {
      return states.slice(0, Math.max(0, Math.trunc(options.limit)));
    }
    return states;
  }

  getUserState(
    userId: number,
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): KarmaUserState | null {
    const row = this.selectUserStmt.get(userId);
    if (!row) {
      return null;
    }
    return computeEffectiveState(row, policy, nowMs);
  }

  getUserDetail(
    userId: number,
    policy: KarmaPolicy,
    options?: {
      nowMs?: number | undefined;
      eventLimit?: number | undefined;
      fallbackSenderName?: string | null | undefined;
    },
  ): {
    user: KarmaUserState;
    tracked: boolean;
    events: KarmaEventRecord[];
  } {
    const nowMs = options?.nowMs ?? this.getNowMs();
    const eventLimit = Math.max(
      0,
      Math.trunc(options?.eventLimit ?? DEFAULT_EVENT_LIMIT),
    );
    const row = this.selectUserStmt.get(userId);
    const fallbackSenderName = options?.fallbackSenderName ?? null;

    const tracked = row !== null;
    const user = row
      ? computeEffectiveState(row, policy, nowMs)
      : buildDefaultUserState(userId, fallbackSenderName);

    if (row && user.senderName === null && fallbackSenderName !== null) {
      user.senderName = fallbackSenderName;
    }

    const events = this.selectUserEventsStmt
      .all(userId, eventLimit)
      .map(mapEventRow);

    return { user, tracked, events };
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
  ): {
    user: KarmaUserState;
    tracked: boolean;
    events: KarmaEventRecord[];
  } {
    assertValidUserId(input.userId);
    if (input.delta !== undefined && !Number.isFinite(input.delta)) {
      throw new Error("Invalid delta: expected a finite number.");
    }
    if (input.score !== undefined && !Number.isFinite(input.score)) {
      throw new Error("Invalid score: expected a finite number.");
    }

    return this.db.transaction(() => {
      const existing = this.selectUserStmt.get(input.userId);
      const effective = existing
        ? computeEffectiveState(existing, policy, nowMs)
        : buildDefaultUserState(input.userId);
      const senderName =
        normalizeSenderName(input.senderName) ?? existing?.sender_name ?? null;
      const note = truncateExcerpt(input.note);
      const hasScoreAdjustment =
        input.score !== undefined || input.delta !== undefined;

      if (input.unblock === true && !hasScoreAdjustment) {
        if (effective.status === "blocked") {
          const nextScore = clampScore(
            Math.max(effective.score, policy.probationScore),
          );
          const delta = roundScore(nextScore - effective.score);
          const warningSent =
            nextScore > policy.warningThreshold
              ? 0
              : (existing?.warning_sent ?? 0);
          const strikeCount = effective.strikeCount;
          const lastStrikeAt =
            strikeCount === 0 ? null : (existing?.last_strike_at ?? null);

          this.upsertUserStmt.run(
            input.userId,
            senderName,
            nextScore,
            nowMs,
            existing?.last_offense_at ?? null,
            strikeCount,
            lastStrikeAt,
            null,
            0,
            warningSent,
            null,
            nowMs,
          );

          this.insertEventStmt.run(
            input.userId,
            null,
            "admin_unblock",
            null,
            null,
            null,
            delta,
            nextScore,
            null,
            note,
            nowMs,
          );
        }
      } else if (hasScoreAdjustment) {
        const rawTarget =
          input.score !== undefined
            ? input.score
            : effective.score + (input.delta ?? 0);
        const targetScore = clampScore(rawTarget);
        const delta = roundScore(targetScore - effective.score);

        const shouldClearBlock =
          effective.status === "blocked" &&
          (targetScore > 0 || input.unblock === true);
        const blockedUntil = shouldClearBlock
          ? null
          : effective.status === "blocked"
            ? (existing?.blocked_until ?? null)
            : null;
        const permanentlyBlocked = shouldClearBlock
          ? 0
          : effective.status === "blocked"
            ? (existing?.permanently_blocked ?? 0)
            : 0;
        const warningSent =
          targetScore > policy.warningThreshold
            ? 0
            : (existing?.warning_sent ?? 0);
        const lastCooldownReplyAt =
          targetScore > policy.cooldownThreshold
            ? null
            : (existing?.last_cooldown_reply_at ?? null);
        const strikeCount = effective.strikeCount;
        const lastStrikeAt =
          strikeCount === 0 ? null : (existing?.last_strike_at ?? null);

        this.upsertUserStmt.run(
          input.userId,
          senderName,
          targetScore,
          nowMs,
          existing?.last_offense_at ?? null,
          strikeCount,
          lastStrikeAt,
          blockedUntil,
          permanentlyBlocked,
          warningSent,
          lastCooldownReplyAt,
          nowMs,
        );

        this.insertEventStmt.run(
          input.userId,
          null,
          "admin_adjust",
          null,
          null,
          null,
          delta,
          targetScore,
          null,
          note,
          nowMs,
        );
      }

      return this.getUserDetail(input.userId, policy, { nowMs });
    })();
  }

  resetUser(
    input: {
      userId: number;
      senderName?: string | undefined;
      note?: string | undefined;
    },
    policy: KarmaPolicy,
    nowMs: number = this.getNowMs(),
  ): {
    user: KarmaUserState;
    tracked: boolean;
    events: KarmaEventRecord[];
  } {
    assertValidUserId(input.userId);

    return this.db.transaction(() => {
      const existing = this.selectUserStmt.get(input.userId);
      const effective = existing
        ? computeEffectiveState(existing, policy, nowMs)
        : buildDefaultUserState(input.userId);
      const senderName =
        normalizeSenderName(input.senderName) ?? existing?.sender_name ?? null;
      const delta = roundScore(100 - effective.score);
      const note = truncateExcerpt(input.note);

      this.upsertUserStmt.run(
        input.userId,
        senderName,
        100,
        nowMs,
        null,
        0,
        null,
        null,
        0,
        0,
        null,
        nowMs,
      );

      this.insertEventStmt.run(
        input.userId,
        null,
        "admin_reset",
        null,
        null,
        null,
        delta,
        100,
        null,
        note,
        nowMs,
      );

      return this.getUserDetail(input.userId, policy, { nowMs });
    })();
  }
}
