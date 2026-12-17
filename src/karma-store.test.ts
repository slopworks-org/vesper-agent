import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_KARMA_POLICY,
  type KarmaCategory,
  type KarmaEventKind,
  type KarmaEventRecord,
  type KarmaPolicy,
  type KarmaReplyDecision,
  type KarmaSeverity,
  type KarmaStatus,
  KarmaStore,
  type KarmaSummary,
  type KarmaUserState,
} from "./karma-store.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const BASE_NOW = 1_700_000_000_000;

function createTestStore(initialNow = BASE_NOW): {
  db: Database;
  store: KarmaStore;
  advance: (ms: number) => number;
  setNow: (ms: number) => void;
} {
  let now = initialNow;
  const db = new Database(":memory:");
  const store = new KarmaStore(db, () => now);
  return {
    db,
    store,
    advance: (ms: number) => {
      now += ms;
      return now;
    },
    setNow: (ms: number) => {
      now = ms;
    },
  };
}

describe("KarmaStore", () => {
  test("returns default normal state for untracked users", () => {
    const { db, store } = createTestStore();
    try {
      const state: KarmaUserState | null = store.getUserState(
        101,
        DEFAULT_KARMA_POLICY,
      );
      expect(state).toBeNull();

      const decision: KarmaReplyDecision = store.evaluateReplyAccess(
        101,
        DEFAULT_KARMA_POLICY,
      );
      expect(decision).toEqual({
        allowed: true,
        coolTone: false,
        shouldWarnOnce: false,
        state: {
          userId: 101,
          senderName: null,
          score: 100,
          status: "normal",
          strikeCount: 0,
          blockedUntil: null,
          permanentlyBlocked: false,
          warningSent: false,
          lastOffenseAt: null,
          lastStrikeAt: null,
          updatedAt: 0,
        },
      });

      const detail = store.getUserDetail(101, DEFAULT_KARMA_POLICY, {
        fallbackSenderName: "Alice",
      });
      expect(detail.tracked).toBe(false);
      expect(detail.user.senderName).toBe("Alice");
      expect(detail.user.score).toBe(100);
      expect(detail.events).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("applies severity penalties, 7-day repeat multipliers, and 200-codepoint excerpt truncation", () => {
    const { db, store, advance } = createTestStore();
    try {
      const longEmojiExcerpt = `${"😡".repeat(205)} trailing`;
      const r1 = store.recordOffense(
        {
          userId: 1,
          senderName: "Bob",
          threadKey: "-100:1",
          severity: "mild",
          category: "insult",
          confidence: 0.9,
          excerpt: longEmojiExcerpt,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(r1.penalty).toBe(10);
      expect(r1.multiplier).toBe(1.0);
      expect(r1.cliffTriggered).toBe(false);
      expect(r1.state.score).toBe(90);
      expect(r1.state.status).toBe("normal");

      const detail1 = store.getUserDetail(1, DEFAULT_KARMA_POLICY);
      expect(detail1.events).toHaveLength(1);
      const firstEvent: KarmaEventRecord | undefined = detail1.events[0];
      expect(firstEvent?.excerpt).toBe("😡".repeat(200));
      expect(Array.from(firstEvent?.excerpt ?? "")).toHaveLength(200);

      advance(1 * DAY_MS);
      const r2 = store.recordOffense(
        {
          userId: 1,
          severity: "moderate",
          category: "harassment",
          confidence: 0.85,
        },
        DEFAULT_KARMA_POLICY,
      );
      // Pause is 24h; offense happened at exact 24h boundary -> no recovery yet
      expect(r2.multiplier).toBe(1.2);
      expect(r2.penalty).toBe(21.6);
      expect(r2.state.score).toBe(68.4);

      advance(1 * HOUR_MS);
      const r3 = store.recordOffense(
        {
          userId: 1,
          severity: "mild",
          category: "provocation",
          confidence: 0.8,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(r3.multiplier).toBe(1.4);
      expect(r3.penalty).toBe(14);
      expect(r3.state.score).toBe(54.4);

      advance(1 * HOUR_MS);
      const r4 = store.recordOffense(
        {
          userId: 1,
          severity: "mild",
          category: "insult",
          confidence: 0.92,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(r4.multiplier).toBe(1.75);
      expect(r4.penalty).toBe(17.5);
      expect(r4.state.score).toBe(36.9);

      // Advance 8 days: prior offenses fall out of 7-day repeat window,
      // and recovery adds (8d - 1d pause) * 2/day = 14 pts -> 50.9
      advance(8 * DAY_MS);
      const r5 = store.recordOffense(
        {
          userId: 1,
          severity: "mild",
          category: "insult",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(r5.multiplier).toBe(1.0);
      expect(r5.penalty).toBe(10);
      expect(r5.state.score).toBe(40.9);
    } finally {
      db.close();
    }
  });

  test("validates positive safe integer userId", () => {
    const { db, store } = createTestStore();
    try {
      expect(() =>
        store.recordOffense(
          {
            userId: 0,
            severity: "mild",
            category: "insult",
            confidence: 0.9,
          },
          DEFAULT_KARMA_POLICY,
        ),
      ).toThrow("Invalid userId");
      expect(() =>
        store.adjustUser({ userId: -5, delta: 10 }, DEFAULT_KARMA_POLICY),
      ).toThrow("Invalid userId");
      expect(() =>
        store.resetUser({ userId: 1.5 }, DEFAULT_KARMA_POLICY),
      ).toThrow("Invalid userId");
    } finally {
      db.close();
    }
  });

  test("handles warning tone, warn-once flag, recovery reset, and cooldown rate limits", () => {
    const { db, store, advance } = createTestStore();
    try {
      // Score: 100 - 35 (severe * 1.0) = 65 -> normal
      store.recordOffense(
        {
          userId: 2,
          senderName: "Charlie",
          severity: "severe",
          category: "harassment",
          confidence: 0.95,
        },
        DEFAULT_KARMA_POLICY,
      );
      // Wait 1h (still in pause), 2nd offense: 35 * 1.2 = 42 -> score 23 (warning <= 35)
      advance(1 * HOUR_MS);
      const warnOffense = store.recordOffense(
        {
          userId: 2,
          severity: "severe",
          category: "harassment",
          confidence: 0.95,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(warnOffense.state.score).toBe(23);
      expect(warnOffense.state.status).toBe("warning");

      const access1 = store.evaluateReplyAccess(2, DEFAULT_KARMA_POLICY);
      expect(access1.allowed).toBe(true);
      if (access1.allowed) {
        expect(access1.coolTone).toBe(true);
        expect(access1.shouldWarnOnce).toBe(true);
      }

      store.markReplySent(2, DEFAULT_KARMA_POLICY, {
        warned: true,
        senderName: "CharlieNew",
      });

      const access2 = store.evaluateReplyAccess(2, DEFAULT_KARMA_POLICY);
      expect(access2.allowed).toBe(true);
      if (access2.allowed) {
        expect(access2.coolTone).toBe(true);
        expect(access2.shouldWarnOnce).toBe(false);
        expect(access2.state.senderName).toBe("CharlieNew");
      }

      // Recover above warningThreshold (23 -> 37 requires 7 days after 24h pause = 8 days)
      advance(8 * DAY_MS);
      const accessRecovered = store.evaluateReplyAccess(
        2,
        DEFAULT_KARMA_POLICY,
      );
      expect(accessRecovered.allowed).toBe(true);
      if (accessRecovered.allowed) {
        expect(accessRecovered.state.score).toBe(37);
        expect(accessRecovered.state.status).toBe("normal");
        expect(accessRecovered.state.warningSent).toBe(false);
        expect(accessRecovered.coolTone).toBe(false);
        expect(accessRecovered.shouldWarnOnce).toBe(false);
      }

      // Drop directly to cooldown: 37 - 25 = 12 (<= 15)
      const policyLowPenalty: KarmaPolicy = {
        ...DEFAULT_KARMA_POLICY,
        penaltyModerate: 25,
      };
      const cdOffense = store.recordOffense(
        {
          userId: 2,
          severity: "moderate",
          category: "provocation",
          confidence: 0.9,
        },
        policyLowPenalty,
      );
      expect(cdOffense.state.score).toBe(12);
      expect(cdOffense.state.status).toBe("cooldown");

      // First reply in cooldown is allowed and warns once again (since warning_sent reset above 35)
      const cdAccess1 = store.evaluateReplyAccess(2, policyLowPenalty);
      expect(cdAccess1.allowed).toBe(true);
      if (cdAccess1.allowed) {
        expect(cdAccess1.coolTone).toBe(true);
        expect(cdAccess1.shouldWarnOnce).toBe(true);
      }

      store.markReplySent(2, policyLowPenalty, {
        warned: true,
        inCooldown: true,
      });

      // 5 minutes later -> blocked by cooldown (10 min remaining)
      advance(5 * MINUTE_MS);
      const cdBlocked = store.evaluateReplyAccess(2, policyLowPenalty);
      expect(cdBlocked.allowed).toBe(false);
      if (!cdBlocked.allowed && cdBlocked.reason === "cooldown") {
        expect(cdBlocked.retryAfterMs).toBe(10 * MINUTE_MS);
      } else {
        throw new Error("Expected cooldown decision");
      }

      // 10 more minutes later (15m total) -> allowed again
      advance(10 * MINUTE_MS);
      const cdAccess2 = store.evaluateReplyAccess(2, policyLowPenalty);
      expect(cdAccess2.allowed).toBe(true);
      if (cdAccess2.allowed) {
        expect(cdAccess2.coolTone).toBe(true);
        expect(cdAccess2.shouldWarnOnce).toBe(false);
      }

      // Untracked markReplySent is a no-op
      store.markReplySent(999_999, DEFAULT_KARMA_POLICY, {
        warned: true,
        inCooldown: true,
      });
      expect(store.getUserState(999_999, DEFAULT_KARMA_POLICY)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("escalates strikes across cliffs, applies probation + recovery, decays strikes after 60 clean days, and enforces permanent block on strike 3", () => {
    const { db, store, advance } = createTestStore();
    try {
      // Strike 1: 3 severe offenses -> 100 - 35 = 65, - 42 = 23, - 49 = 0
      store.recordOffense(
        {
          userId: 3,
          severity: "severe",
          category: "insult",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );
      advance(1 * HOUR_MS);
      store.recordOffense(
        {
          userId: 3,
          severity: "severe",
          category: "insult",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );
      advance(1 * HOUR_MS);
      const strike1 = store.recordOffense(
        {
          userId: 3,
          severity: "severe",
          category: "insult",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(strike1.cliffTriggered).toBe(true);
      expect(strike1.state.score).toBe(0);
      expect(strike1.state.status).toBe("blocked");
      expect(strike1.state.strikeCount).toBe(1);
      expect(strike1.state.permanentlyBlocked).toBe(false);
      expect(strike1.state.blockedUntil).toBe(
        BASE_NOW + 2 * HOUR_MS + 7 * DAY_MS,
      );

      // While blocked: reply denied and additional offense ignored
      const blockedAccess = store.evaluateReplyAccess(3, DEFAULT_KARMA_POLICY);
      expect(blockedAccess.allowed).toBe(false);
      if (!blockedAccess.allowed) {
        expect(blockedAccess.reason).toBe("blocked");
      }

      const ignoredOffense = store.recordOffense(
        {
          userId: 3,
          severity: "severe",
          category: "harassment",
          confidence: 0.99,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(ignoredOffense.cliffTriggered).toBe(false);
      expect(ignoredOffense.penalty).toBe(0);

      // Advance 7 days -> block expires to probationScore (40)
      advance(7 * DAY_MS);
      const postBlock = store.getUserState(3, DEFAULT_KARMA_POLICY);
      expect(postBlock?.status).toBe("normal");
      expect(postBlock?.score).toBe(40);
      expect(postBlock?.blockedUntil).toBeNull();
      expect(postBlock?.strikeCount).toBe(1);

      // Advance 5 days after block end -> recovers 10 pts -> score 50
      advance(5 * DAY_MS);
      expect(store.getUserState(3, DEFAULT_KARMA_POLICY)?.score).toBe(50);

      // Day 59 after block end -> strikeCount still 1
      advance(54 * DAY_MS);
      expect(store.getUserState(3, DEFAULT_KARMA_POLICY)?.strikeCount).toBe(1);

      // Day 60 after block end -> strikeCount decays to 0
      advance(1 * DAY_MS);
      const decayed = store.getUserState(3, DEFAULT_KARMA_POLICY);
      expect(decayed?.strikeCount).toBe(0);
      expect(decayed?.score).toBe(100);

      // Now test Strike 1 -> Strike 2 -> Strike 3 without 60-day decay
      store.recordOffense(
        { userId: 4, severity: "severe", category: "insult", confidence: 0.95 },
        DEFAULT_KARMA_POLICY,
      );
      store.recordOffense(
        { userId: 4, severity: "severe", category: "insult", confidence: 0.95 },
        DEFAULT_KARMA_POLICY,
      );
      const s1 = store.recordOffense(
        { userId: 4, severity: "severe", category: "insult", confidence: 0.95 },
        DEFAULT_KARMA_POLICY,
      );
      expect(s1.state.strikeCount).toBe(1);

      // Expire 7d block -> probation 40
      advance(7 * DAY_MS);
      // 2 severe offenses from 40 (no recent offenses in 7d except 7d ago - wait exact 7d ago IS in <= 7d window!)
      // Advance 1 day so probation recovers to 42 and 7d window clears -> 42 - 35 = 7, then - 42 = 0
      advance(1 * DAY_MS);
      store.recordOffense(
        { userId: 4, severity: "severe", category: "insult", confidence: 0.95 },
        DEFAULT_KARMA_POLICY,
      );
      const s2 = store.recordOffense(
        { userId: 4, severity: "severe", category: "insult", confidence: 0.95 },
        DEFAULT_KARMA_POLICY,
      );
      expect(s2.cliffTriggered).toBe(true);
      expect(s2.state.strikeCount).toBe(2);
      expect(s2.state.permanentlyBlocked).toBe(false);
      expect(s2.state.blockedUntil).toBe(
        (s2.state.lastStrikeAt ?? 0) + 30 * DAY_MS,
      );

      // Expire 30d block -> probation 40, then trigger Strike 3
      advance(31 * DAY_MS);
      store.recordOffense(
        { userId: 4, severity: "severe", category: "insult", confidence: 0.95 },
        DEFAULT_KARMA_POLICY,
      );
      const s3 = store.recordOffense(
        { userId: 4, severity: "severe", category: "insult", confidence: 0.95 },
        DEFAULT_KARMA_POLICY,
      );
      expect(s3.cliffTriggered).toBe(true);
      expect(s3.state.strikeCount).toBe(3);
      expect(s3.state.permanentlyBlocked).toBe(true);
      expect(s3.state.blockedUntil).toBeNull();

      // Even 365 days later, permanent block persists
      advance(365 * DAY_MS);
      const stillBlocked = store.evaluateReplyAccess(4, DEFAULT_KARMA_POLICY);
      expect(stillBlocked.allowed).toBe(false);
      if (!stillBlocked.allowed) {
        expect(stillBlocked.reason).toBe("blocked");
        expect(stillBlocked.state.permanentlyBlocked).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  test("supports recoveryPerDay = 0 without passive recovery", () => {
    const { db, store, advance } = createTestStore();
    const noRecoveryPolicy: KarmaPolicy = {
      ...DEFAULT_KARMA_POLICY,
      recoveryPerDay: 0,
    };
    try {
      store.recordOffense(
        {
          userId: 5,
          severity: "mild",
          category: "insult",
          confidence: 0.9,
        },
        noRecoveryPolicy,
      );
      advance(30 * DAY_MS);
      expect(store.getUserState(5, noRecoveryPolicy)?.score).toBe(90);
    } finally {
      db.close();
    }
  });

  test("provides admin summary, priority sorting, adjustUser, unblock, and resetUser", () => {
    const { db, store, advance } = createTestStore();
    try {
      // User 10: normal (score 90)
      store.recordOffense(
        {
          userId: 10,
          senderName: "NormalUser",
          severity: "mild",
          category: "insult",
          confidence: 0.8,
        },
        DEFAULT_KARMA_POLICY,
      );

      // User 20: warning (score 30 via adjustUser)
      store.adjustUser(
        {
          userId: 20,
          score: 30,
          senderName: "WarningUser",
          note: "Manual warning",
        },
        DEFAULT_KARMA_POLICY,
      );

      // User 30: cooldown (score 10 via adjustUser)
      store.adjustUser(
        { userId: 30, score: 10, senderName: "CooldownUser" },
        DEFAULT_KARMA_POLICY,
      );

      // User 40: temporarily blocked (Strike 1)
      store.adjustUser(
        { userId: 40, score: 1, senderName: "TempBlockedUser" },
        DEFAULT_KARMA_POLICY,
      );
      store.recordOffense(
        {
          userId: 40,
          severity: "mild",
          category: "harassment",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );

      // User 50: permanently blocked (adjust score=0 does NOT fabricate strikes; use cliff)
      store.adjustUser(
        { userId: 50, score: 0, senderName: "ZeroNotBlocked" },
        DEFAULT_KARMA_POLICY,
      );
      expect(store.getUserState(50, DEFAULT_KARMA_POLICY)?.status).toBe(
        "cooldown",
      );
      expect(store.getUserState(50, DEFAULT_KARMA_POLICY)?.strikeCount).toBe(0);

      // Drive User 51 to permanent block (3 strikes)
      for (let i = 0; i < 3; i++) {
        store.adjustUser(
          { userId: 51, score: 5, senderName: "PermBlockedUser" },
          DEFAULT_KARMA_POLICY,
        );
        store.recordOffense(
          {
            userId: 51,
            severity: "severe",
            category: "harassment",
            confidence: 0.99,
          },
          DEFAULT_KARMA_POLICY,
        );
        if (i < 2) {
          store.adjustUser({ userId: 51, unblock: true }, DEFAULT_KARMA_POLICY);
        }
      }

      const summary: KarmaSummary = store.getSummary(DEFAULT_KARMA_POLICY);
      expect(summary).toEqual({
        trackedCount: 6,
        warningCount: 1,
        cooldownCount: 2, // user 30 + user 50
        blockedCount: 2, // user 40 + user 51
      });

      const ordered = store.listUsers(DEFAULT_KARMA_POLICY);
      const orderedIds = ordered.map((u) => u.userId);
      const orderedStatuses: KarmaStatus[] = ordered.map((u) => u.status);
      expect(orderedIds).toEqual([51, 40, 50, 30, 20, 10]);
      expect(orderedStatuses).toEqual([
        "blocked",
        "blocked",
        "cooldown",
        "cooldown",
        "warning",
        "normal",
      ]);

      expect(
        store
          .listUsers(DEFAULT_KARMA_POLICY, { limit: 2 })
          .map((u) => u.userId),
      ).toEqual([51, 40]);

      // Admin unblock on User 51 (perm blocked -> probation 40)
      advance(1 * HOUR_MS);
      const unblocked = store.adjustUser(
        { userId: 51, unblock: true, note: "Forgiven" },
        DEFAULT_KARMA_POLICY,
      );
      expect(unblocked.user.status).toBe("normal");
      expect(unblocked.user.score).toBe(40);
      expect(unblocked.user.permanentlyBlocked).toBe(false);
      expect(unblocked.user.blockedUntil).toBeNull();
      const latestEventKind: KarmaEventKind | undefined =
        unblocked.events[0]?.kind;
      expect(latestEventKind).toBe("admin_unblock");
      expect(unblocked.events[0]?.excerpt).toBe("Forgiven");

      // Unblocking a non-blocked user does not emit a spurious event
      const beforeEventsCount = store.getUserDetail(10, DEFAULT_KARMA_POLICY)
        .events.length;
      store.adjustUser({ userId: 10, unblock: true }, DEFAULT_KARMA_POLICY);
      expect(store.getUserDetail(10, DEFAULT_KARMA_POLICY).events.length).toBe(
        beforeEventsCount,
      );

      // Admin delta adjust clamping + reset (1h elapsed recovered User 30 from 10 to 10.1)
      const adjustedDelta = store.adjustUser(
        { userId: 30, delta: 200, note: "Bonus" },
        DEFAULT_KARMA_POLICY,
      );
      expect(adjustedDelta.user.score).toBe(100);
      expect(adjustedDelta.events[0]?.kind).toBe("admin_adjust");
      expect(adjustedDelta.events[0]?.delta).toBe(89.9);

      const reset = store.resetUser(
        { userId: 51, note: "Full clean slate" },
        DEFAULT_KARMA_POLICY,
      );
      expect(reset.user.score).toBe(100);
      expect(reset.user.strikeCount).toBe(0);
      expect(reset.user.lastOffenseAt).toBeNull();
      expect(reset.user.lastStrikeAt).toBeNull();
      expect(reset.events[0]?.kind).toBe("admin_reset");
      expect(reset.events[0]?.excerpt).toBe("Full clean slate");

      // Verify severity/category types remain covered
      const categories: KarmaCategory[] = [
        "insult",
        "harassment",
        "provocation",
      ];
      const severities: KarmaSeverity[] = ["mild", "moderate", "severe"];
      expect(categories).toHaveLength(3);
      expect(severities).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  test("resetUser clears 7-day repeat offense multiplier window while preserving audit history", () => {
    const { db, store, advance } = createTestStore();
    try {
      // Record 3 offenses within 7 days -> multipliers 1.0, 1.2, 1.4
      const r1 = store.recordOffense(
        {
          userId: 60,
          senderName: "RepeatUser",
          severity: "mild",
          category: "insult",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(r1.multiplier).toBe(1.0);

      advance(1 * HOUR_MS);
      const r2 = store.recordOffense(
        {
          userId: 60,
          severity: "mild",
          category: "insult",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(r2.multiplier).toBe(1.2);

      advance(1 * HOUR_MS);
      const r3 = store.recordOffense(
        {
          userId: 60,
          severity: "mild",
          category: "insult",
          confidence: 0.9,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(r3.multiplier).toBe(1.4);

      // Admin reset gives a clean slate
      advance(1 * HOUR_MS);
      store.resetUser(
        { userId: 60, note: "Fresh start" },
        DEFAULT_KARMA_POLICY,
      );

      // Next offense within 7 days uses multiplier 1.0 (not 1.75)
      advance(1 * HOUR_MS);
      const postReset = store.recordOffense(
        {
          userId: 60,
          severity: "mild",
          category: "provocation",
          confidence: 0.85,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(postReset.multiplier).toBe(1.0);
      expect(postReset.penalty).toBe(10);
      expect(postReset.state.score).toBe(90);

      // Full audit history is preserved
      const detail = store.getUserDetail(60, DEFAULT_KARMA_POLICY);
      expect(detail.events.map((ev) => ev.kind)).toEqual([
        "offense",
        "admin_reset",
        "offense",
        "offense",
        "offense",
      ]);
    } finally {
      db.close();
    }
  });

  test("ignores stale warning_sent and last_cooldown_reply_at in late markReplySent after reset or cliff", () => {
    const { db, store, advance } = createTestStore();
    try {
      // Scenario 1: User in cooldown gets reset before late markReplySent arrives
      store.adjustUser(
        { userId: 70, score: 12, senderName: "LateResetUser" },
        DEFAULT_KARMA_POLICY,
      );
      const preResetDecision = store.evaluateReplyAccess(
        70,
        DEFAULT_KARMA_POLICY,
      );
      expect(preResetDecision.allowed).toBe(true);
      if (preResetDecision.allowed) {
        expect(preResetDecision.shouldWarnOnce).toBe(true);
        expect(preResetDecision.state.status).toBe("cooldown");
      }

      advance(1 * MINUTE_MS);
      store.resetUser({ userId: 70 }, DEFAULT_KARMA_POLICY);

      // Late markReplySent arrives from the pre-reset reply
      advance(1 * MINUTE_MS);
      store.markReplySent(70, DEFAULT_KARMA_POLICY, {
        warned: true,
        inCooldown: true,
      });

      const resetRow = db
        .query(
          "SELECT warning_sent, last_cooldown_reply_at FROM user_karma WHERE user_id = ?",
        )
        .get(70) as {
        warning_sent: number;
        last_cooldown_reply_at: number | null;
      };
      expect(resetRow.warning_sent).toBe(0);
      expect(resetRow.last_cooldown_reply_at).toBeNull();

      // If user later drops to cooldown, neither warning nor cooldown rate-limit is suppressed by the stale write
      store.adjustUser({ userId: 70, score: 10 }, DEFAULT_KARMA_POLICY);
      const postResetDecision = store.evaluateReplyAccess(
        70,
        DEFAULT_KARMA_POLICY,
      );
      expect(postResetDecision.allowed).toBe(true);
      if (postResetDecision.allowed) {
        expect(postResetDecision.shouldWarnOnce).toBe(true);
      }

      // Scenario 2: User in cooldown hits a cliff before late markReplySent arrives
      store.adjustUser(
        { userId: 71, score: 12, senderName: "LateCliffUser" },
        DEFAULT_KARMA_POLICY,
      );
      const preCliffDecision = store.evaluateReplyAccess(
        71,
        DEFAULT_KARMA_POLICY,
      );
      expect(preCliffDecision.allowed).toBe(true);

      advance(1 * MINUTE_MS);
      const cliff = store.recordOffense(
        {
          userId: 71,
          severity: "severe",
          category: "harassment",
          confidence: 0.99,
        },
        DEFAULT_KARMA_POLICY,
      );
      expect(cliff.cliffTriggered).toBe(true);
      expect(cliff.state.status).toBe("blocked");

      // Late markReplySent arrives while user is blocked
      advance(1 * MINUTE_MS);
      store.markReplySent(71, DEFAULT_KARMA_POLICY, {
        warned: true,
        inCooldown: true,
      });

      const cliffRow = db
        .query(
          "SELECT warning_sent, last_cooldown_reply_at FROM user_karma WHERE user_id = ?",
        )
        .get(71) as {
        warning_sent: number;
        last_cooldown_reply_at: number | null;
      };
      expect(cliffRow.warning_sent).toBe(0);
      expect(cliffRow.last_cooldown_reply_at).toBeNull();
    } finally {
      db.close();
    }
  });
});
