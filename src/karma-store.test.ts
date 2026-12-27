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

function withStore(
  fn: (ctx: {
    db: Database;
    store: KarmaStore;
    advance: (ms: number) => number;
  }) => void,
): void {
  let now = BASE_NOW;
  const db = new Database(":memory:");
  try {
    fn({
      db,
      store: new KarmaStore(db, () => now),
      advance: (ms) => {
        now += ms;
        return now;
      },
    });
  } finally {
    db.close();
  }
}

function recordOffense(
  store: KarmaStore,
  userId: number,
  severity: KarmaSeverity,
  overrides: {
    category?: KarmaCategory;
    confidence?: number;
    senderName?: string;
    threadKey?: string;
    excerpt?: string;
  } = {},
  policy: KarmaPolicy = DEFAULT_KARMA_POLICY,
) {
  return store.recordOffense(
    {
      userId,
      severity,
      category: overrides.category ?? "insult",
      confidence: overrides.confidence ?? 0.9,
      senderName: overrides.senderName,
      threadKey: overrides.threadKey,
      excerpt: overrides.excerpt,
    },
    policy,
  );
}

function readRawFlags(db: Database, userId: number) {
  return db
    .query(
      "SELECT warning_sent, last_cooldown_reply_at FROM user_karma WHERE user_id = ?",
    )
    .get(userId) as {
    warning_sent: number;
    last_cooldown_reply_at: number | null;
  };
}

describe("KarmaStore", () => {
  test("returns default normal state for untracked users", () => {
    withStore(({ store }) => {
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
    });
  });

  test("applies severity penalties, 7-day repeat multipliers, and 200-codepoint excerpt truncation", () => {
    withStore(({ store, advance }) => {
      const r1 = recordOffense(store, 1, "mild", {
        senderName: "Bob",
        threadKey: "-100:1",
        excerpt: `${"😡".repeat(205)} trailing`,
      });
      expect(r1).toMatchObject({
        penalty: 10,
        multiplier: 1.0,
        cliffTriggered: false,
      });
      expect(r1.state.score).toBe(90);
      expect(r1.state.status).toBe("normal");

      const detail1 = store.getUserDetail(1, DEFAULT_KARMA_POLICY);
      expect(detail1.events).toHaveLength(1);
      const firstEvent: KarmaEventRecord | undefined = detail1.events[0];
      expect(firstEvent?.excerpt).toBe("😡".repeat(200));
      expect(Array.from(firstEvent?.excerpt ?? "")).toHaveLength(200);

      // Pause is 24h; offense happened at exact 24h boundary -> no recovery yet
      advance(1 * DAY_MS);
      const r2 = recordOffense(store, 1, "moderate", {
        category: "harassment",
        confidence: 0.85,
      });
      expect(r2).toMatchObject({ multiplier: 1.2, penalty: 21.6 });
      expect(r2.state.score).toBe(68.4);

      advance(1 * HOUR_MS);
      const r3 = recordOffense(store, 1, "mild", {
        category: "provocation",
        confidence: 0.8,
      });
      expect(r3).toMatchObject({ multiplier: 1.4, penalty: 14 });
      expect(r3.state.score).toBe(54.4);

      advance(1 * HOUR_MS);
      const r4 = recordOffense(store, 1, "mild", { confidence: 0.92 });
      expect(r4).toMatchObject({ multiplier: 1.75, penalty: 17.5 });
      expect(r4.state.score).toBe(36.9);

      // Advance 8 days: prior offenses fall out of 7-day repeat window,
      // and recovery adds (8d - 1d pause) * 2/day = 14 pts -> 50.9
      advance(8 * DAY_MS);
      const r5 = recordOffense(store, 1, "mild");
      expect(r5).toMatchObject({ multiplier: 1.0, penalty: 10 });
      expect(r5.state.score).toBe(40.9);
    });
  });

  test("validates positive safe integer userId", () => {
    withStore(({ store }) => {
      expect(() => recordOffense(store, 0, "mild")).toThrow("Invalid userId");
      expect(() =>
        store.adjustUser({ userId: -5, delta: 10 }, DEFAULT_KARMA_POLICY),
      ).toThrow("Invalid userId");
      expect(() =>
        store.resetUser({ userId: 1.5 }, DEFAULT_KARMA_POLICY),
      ).toThrow("Invalid userId");
    });
  });

  test("handles warning tone, warn-once flag, recovery reset, and cooldown rate limits", () => {
    withStore(({ store, advance }) => {
      // Score: 100 - 35 (severe * 1.0) = 65 -> normal
      recordOffense(store, 2, "severe", {
        senderName: "Charlie",
        category: "harassment",
        confidence: 0.95,
      });
      // Wait 1h (still in pause), 2nd offense: 35 * 1.2 = 42 -> score 23 (warning <= 35)
      advance(1 * HOUR_MS);
      const warnOffense = recordOffense(store, 2, "severe", {
        category: "harassment",
        confidence: 0.95,
      });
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
      const cdOffense = recordOffense(
        store,
        2,
        "moderate",
        { category: "provocation" },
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
    });
  });

  test("escalates strikes across cliffs, applies probation + recovery, decays strikes after 60 clean days, and enforces permanent block on strike 3", () => {
    withStore(({ store, advance }) => {
      // Strike 1: 3 severe offenses -> 100 - 35 = 65, - 42 = 23, - 49 = 0
      recordOffense(store, 3, "severe");
      advance(1 * HOUR_MS);
      recordOffense(store, 3, "severe");
      advance(1 * HOUR_MS);
      const strike1 = recordOffense(store, 3, "severe");
      expect(strike1.cliffTriggered).toBe(true);
      expect(strike1.state).toMatchObject({
        score: 0,
        status: "blocked",
        strikeCount: 1,
        permanentlyBlocked: false,
        blockedUntil: BASE_NOW + 2 * HOUR_MS + 7 * DAY_MS,
      });

      // While blocked: reply denied and additional offense ignored
      const blockedAccess = store.evaluateReplyAccess(3, DEFAULT_KARMA_POLICY);
      expect(blockedAccess.allowed).toBe(false);
      if (!blockedAccess.allowed) {
        expect(blockedAccess.reason).toBe("blocked");
      }

      const ignoredOffense = recordOffense(store, 3, "severe", {
        category: "harassment",
        confidence: 0.99,
      });
      expect(ignoredOffense).toMatchObject({
        cliffTriggered: false,
        penalty: 0,
      });

      // Advance 7 days -> block expires to probationScore (40)
      advance(7 * DAY_MS);
      expect(store.getUserState(3, DEFAULT_KARMA_POLICY)).toMatchObject({
        status: "normal",
        score: 40,
        blockedUntil: null,
        strikeCount: 1,
      });

      // Advance 5 days after block end -> recovers 10 pts -> score 50
      advance(5 * DAY_MS);
      expect(store.getUserState(3, DEFAULT_KARMA_POLICY)?.score).toBe(50);

      // Day 59 after block end -> strikeCount still 1; Day 60 -> decays to 0
      advance(54 * DAY_MS);
      expect(store.getUserState(3, DEFAULT_KARMA_POLICY)?.strikeCount).toBe(1);
      advance(1 * DAY_MS);
      expect(store.getUserState(3, DEFAULT_KARMA_POLICY)).toMatchObject({
        strikeCount: 0,
        score: 100,
      });

      // Strike 1 -> Strike 2 -> Strike 3 without 60-day decay
      recordOffense(store, 4, "severe", { confidence: 0.95 });
      recordOffense(store, 4, "severe", { confidence: 0.95 });
      expect(
        recordOffense(store, 4, "severe", { confidence: 0.95 }).state
          .strikeCount,
      ).toBe(1);

      // Expire 7d block + 1d so probation recovers to 42 and 7d window clears -> 42 - 35 = 7, then - 42 = 0
      advance(8 * DAY_MS);
      recordOffense(store, 4, "severe", { confidence: 0.95 });
      const s2 = recordOffense(store, 4, "severe", { confidence: 0.95 });
      expect(s2.cliffTriggered).toBe(true);
      expect(s2.state).toMatchObject({
        strikeCount: 2,
        permanentlyBlocked: false,
        blockedUntil: (s2.state.lastStrikeAt ?? 0) + 30 * DAY_MS,
      });

      // Expire 30d block -> probation 40, then trigger Strike 3
      advance(31 * DAY_MS);
      recordOffense(store, 4, "severe", { confidence: 0.95 });
      const s3 = recordOffense(store, 4, "severe", { confidence: 0.95 });
      expect(s3.cliffTriggered).toBe(true);
      expect(s3.state).toMatchObject({
        strikeCount: 3,
        permanentlyBlocked: true,
        blockedUntil: null,
      });

      // Even 365 days later, permanent block persists
      advance(365 * DAY_MS);
      const stillBlocked = store.evaluateReplyAccess(4, DEFAULT_KARMA_POLICY);
      expect(stillBlocked.allowed).toBe(false);
      if (!stillBlocked.allowed) {
        expect(stillBlocked.reason).toBe("blocked");
        expect(stillBlocked.state.permanentlyBlocked).toBe(true);
      }
    });
  });

  test("supports recoveryPerDay = 0 without passive recovery", () => {
    const noRecoveryPolicy: KarmaPolicy = {
      ...DEFAULT_KARMA_POLICY,
      recoveryPerDay: 0,
    };
    withStore(({ store, advance }) => {
      recordOffense(store, 5, "mild", {}, noRecoveryPolicy);
      advance(30 * DAY_MS);
      expect(store.getUserState(5, noRecoveryPolicy)?.score).toBe(90);
    });
  });

  test("provides admin summary, priority sorting, adjustUser, unblock, and resetUser", () => {
    withStore(({ store, advance }) => {
      // User 10: normal (score 90)
      recordOffense(store, 10, "mild", {
        senderName: "NormalUser",
        confidence: 0.8,
      });

      // User 20: warning (score 30), User 30: cooldown (score 10)
      store.adjustUser(
        {
          userId: 20,
          score: 30,
          senderName: "WarningUser",
          note: "Manual warning",
        },
        DEFAULT_KARMA_POLICY,
      );
      store.adjustUser(
        { userId: 30, score: 10, senderName: "CooldownUser" },
        DEFAULT_KARMA_POLICY,
      );

      // User 40: temporarily blocked (Strike 1)
      store.adjustUser(
        { userId: 40, score: 1, senderName: "TempBlockedUser" },
        DEFAULT_KARMA_POLICY,
      );
      recordOffense(store, 40, "mild", { category: "harassment" });

      // User 50: adjust score=0 does NOT fabricate strikes
      store.adjustUser(
        { userId: 50, score: 0, senderName: "ZeroNotBlocked" },
        DEFAULT_KARMA_POLICY,
      );
      expect(store.getUserState(50, DEFAULT_KARMA_POLICY)).toMatchObject({
        status: "cooldown",
        strikeCount: 0,
      });

      // Drive User 51 to permanent block (3 strikes)
      for (let i = 0; i < 3; i++) {
        store.adjustUser(
          { userId: 51, score: 5, senderName: "PermBlockedUser" },
          DEFAULT_KARMA_POLICY,
        );
        recordOffense(store, 51, "severe", {
          category: "harassment",
          confidence: 0.99,
        });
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
      const orderedStatuses: KarmaStatus[] = ordered.map((u) => u.status);
      expect(ordered.map((u) => u.userId)).toEqual([51, 40, 50, 30, 20, 10]);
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
      expect(unblocked.user).toMatchObject({
        status: "normal",
        score: 40,
        permanentlyBlocked: false,
        blockedUntil: null,
      });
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
      expect(adjustedDelta.events[0]).toMatchObject({
        kind: "admin_adjust",
        delta: 89.9,
      });

      const reset = store.resetUser(
        { userId: 51, note: "Full clean slate" },
        DEFAULT_KARMA_POLICY,
      );
      expect(reset.user).toMatchObject({
        score: 100,
        strikeCount: 0,
        lastOffenseAt: null,
        lastStrikeAt: null,
      });
      expect(reset.events[0]).toMatchObject({
        kind: "admin_reset",
        excerpt: "Full clean slate",
      });

      // Verify severity/category types remain covered
      const categories: KarmaCategory[] = [
        "insult",
        "harassment",
        "provocation",
      ];
      const severities: KarmaSeverity[] = ["mild", "moderate", "severe"];
      expect(categories).toHaveLength(3);
      expect(severities).toHaveLength(3);
    });
  });

  test("resetUser clears 7-day repeat offense multiplier window while preserving audit history", () => {
    withStore(({ store, advance }) => {
      // Record 3 offenses within 7 days -> multipliers 1.0, 1.2, 1.4
      expect(
        recordOffense(store, 60, "mild", { senderName: "RepeatUser" })
          .multiplier,
      ).toBe(1.0);
      advance(1 * HOUR_MS);
      expect(recordOffense(store, 60, "mild").multiplier).toBe(1.2);
      advance(1 * HOUR_MS);
      expect(recordOffense(store, 60, "mild").multiplier).toBe(1.4);

      // Admin reset gives a clean slate
      advance(1 * HOUR_MS);
      store.resetUser(
        { userId: 60, note: "Fresh start" },
        DEFAULT_KARMA_POLICY,
      );

      // Next offense within 7 days uses multiplier 1.0 (not 1.75)
      advance(1 * HOUR_MS);
      const postReset = recordOffense(store, 60, "mild", {
        category: "provocation",
        confidence: 0.85,
      });
      expect(postReset).toMatchObject({ multiplier: 1.0, penalty: 10 });
      expect(postReset.state.score).toBe(90);

      // Full audit history is preserved
      expect(
        store
          .getUserDetail(60, DEFAULT_KARMA_POLICY)
          .events.map((ev) => ev.kind),
      ).toEqual(["offense", "admin_reset", "offense", "offense", "offense"]);
    });
  });

  test("ignores stale warning_sent and last_cooldown_reply_at in late markReplySent after reset or cliff", () => {
    withStore(({ db, store, advance }) => {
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
      expect(readRawFlags(db, 70)).toEqual({
        warning_sent: 0,
        last_cooldown_reply_at: null,
      });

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
      expect(store.evaluateReplyAccess(71, DEFAULT_KARMA_POLICY).allowed).toBe(
        true,
      );

      advance(1 * MINUTE_MS);
      const cliff = recordOffense(store, 71, "severe", {
        category: "harassment",
        confidence: 0.99,
      });
      expect(cliff.cliffTriggered).toBe(true);
      expect(cliff.state.status).toBe("blocked");

      // Late markReplySent arrives while user is blocked
      advance(1 * MINUTE_MS);
      store.markReplySent(71, DEFAULT_KARMA_POLICY, {
        warned: true,
        inCooldown: true,
      });
      expect(readRawFlags(db, 71)).toEqual({
        warning_sent: 0,
        last_cooldown_reply_at: null,
      });
    });
  });
});
