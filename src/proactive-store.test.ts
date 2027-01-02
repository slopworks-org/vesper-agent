import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProactiveTriggerStore,
  type ProactiveTriggerStoreOptions,
  type RecordProactiveTriggerInput,
} from "./proactive-store.ts";

const probs = (r = 0, w = 0, m = 0, s = 0) => ({
  react: r,
  reply_world: w,
  reply_memory: m,
  reply_social: s,
});

function createHarness(
  options?: number | Omit<ProactiveTriggerStoreOptions, "nowMs">,
) {
  const db = new Database(":memory:");
  let now = 1_700_000_000_000;
  const storeOptions: ProactiveTriggerStoreOptions =
    typeof options === "number"
      ? { maxEntries: options, nowMs: () => now }
      : { ...options, nowMs: () => now };
  const store = new ProactiveTriggerStore(db, storeOptions);
  return {
    db,
    store,
    tick: (ms = 0) => (now += ms),
    rec: (
      o: Partial<RecordProactiveTriggerInput> &
        Pick<
          RecordProactiveTriggerInput,
          "messageExcerpt" | "action" | "outcome"
        >,
    ) =>
      store.record({
        threadKey: "-1001",
        chatId: -1001,
        probabilities: probs(),
        ...o,
      }),
  };
}

describe("ProactiveTriggerStore", () => {
  test("records trigger evaluations, sanitizes excerpts, and summarizes counts", () => {
    const { db, store, tick, rec } = createHarness();
    try {
      expect(store.getSummary()).toEqual({
        totalEvaluated: 0,
        triggeredCount: 0,
        actedCount: 0,
        errorCount: 0,
        lastEvaluatedAt: null,
        byAction: {
          react: 0,
          reply_world: 0,
          reply_memory: 0,
          reply_social: 0,
        },
      });

      const rec1 = rec({
        topicId: null,
        chatTitle: "  Dev Chat  ",
        telegramMessageId: 10,
        senderId: 42,
        senderName: "  Alice  ",
        messageExcerpt: `  Line1\n\tLine2\u0007 ${"x".repeat(300)}`,
        action: "reply_social",
        outcome: "shadow",
        probabilities: probs(0.1, 0.05, 0.08, 0.62),
        latencyMs: 14.6,
        modelVariant: "tiny",
      });
      expect(rec1.id).toBeGreaterThan(0);
      expect(rec1).toMatchObject({
        chatTitle: "Dev Chat",
        senderName: "Alice",
        latencyMs: 15,
        createdAt: tick(),
      });
      expect(rec1.messageExcerpt.length).toBe(240);
      expect(rec1.messageExcerpt.startsWith("Line1 Line2 ")).toBe(true);

      tick(1_000);
      rec({
        threadKey: "-1001:5",
        topicId: 5,
        telegramMessageId: 11,
        senderId: 43,
        senderName: "Bob",
        messageExcerpt: "just chatting",
        action: "silent",
        outcome: "silent",
        probabilities: probs(0.1, 0.1, 0.1, 0.1),
        latencyMs: 9,
        modelVariant: "tiny",
      });

      tick(1_000);
      rec({
        threadKey: "-1002",
        chatId: -1002,
        telegramMessageId: 12,
        messageExcerpt: "boom",
        action: "silent",
        outcome: "error",
        reason: "timeout\nreached",
      });

      tick(1_000);
      rec({
        telegramMessageId: 13,
        messageExcerpt: "great news!",
        action: "react",
        outcome: "shadow",
        probabilities: probs(0.78, 0.02, 0.01, 0.15),
        latencyMs: 11,
        modelVariant: "tiny",
      });

      expect(store.getSummary()).toEqual({
        totalEvaluated: 4,
        triggeredCount: 2,
        actedCount: 0,
        errorCount: 1,
        lastEvaluatedAt: tick(),
        byAction: {
          react: 1,
          reply_world: 0,
          reply_memory: 0,
          reply_social: 1,
        },
      });

      expect(store.listRecent().map((r) => r.telegramMessageId)).toEqual([
        13, 12, 11, 10,
      ]);
      expect(
        store
          .listRecent({ triggeredOnly: true })
          .map((r) => r.telegramMessageId),
      ).toEqual([13, 12, 10]);
      expect(
        store
          .listRecent({ threadKey: "-1001" })
          .map((r) => r.telegramMessageId),
      ).toEqual([13, 10]);
      expect(
        store
          .listRecent({ threadKey: "-1001:5", triggeredOnly: true })
          .map((r) => r.telegramMessageId),
      ).toEqual([]);
      expect(store.listRecent({ limit: 0 })).toHaveLength(1);
      expect(store.listRecent({ limit: 2 })).toHaveLength(2);

      expect(store.clear()).toBe(4);
      expect(store.listRecent()).toEqual([]);
      expect(store.getSummary().totalEvaluated).toBe(0);
    } finally {
      db.close();
    }
  });

  test("prunes oldest rows beyond maxEntries atomically on record", () => {
    const { db, store, tick, rec } = createHarness(3);
    try {
      for (let i = 1; i <= 5; i += 1) {
        tick(100);
        rec({
          telegramMessageId: i,
          messageExcerpt: `msg-${i}`,
          action: i % 2 === 0 ? "reply_world" : "reply_memory",
          outcome: "shadow",
          probabilities: probs(0.1, 0.6, 0.6, 0.1),
        });
      }
      expect(
        store.listRecent({ limit: 10 }).map((r) => r.telegramMessageId),
      ).toEqual([5, 4, 3]);
      expect(store.getSummary().totalEvaluated).toBe(3);
    } finally {
      db.close();
    }
  });

  test("tracks live outcomes (acted, vetoed, cooldown), actedCount, and per-thread getLastActedAt by category", () => {
    const { db, store, tick, rec } = createHarness();
    try {
      expect(store.getLastActedAt("-1001", "react")).toBeNull();
      expect(store.getLastActedAt("-1001", "reply")).toBeNull();

      // Shadow/vetoed/cooldown do not set actedCount or getLastActedAt
      rec({
        telegramMessageId: 1,
        messageExcerpt: "shadow react",
        action: "react",
        outcome: "shadow",
      });
      tick(1_000);
      rec({
        telegramMessageId: 2,
        messageExcerpt: "vetoed reply",
        action: "reply_social",
        outcome: "vetoed",
        reason: "LLM chose to stay silent",
      });
      tick(1_000);
      rec({
        telegramMessageId: 3,
        messageExcerpt: "cooldown react",
        action: "react",
        outcome: "cooldown",
        reason: "React cooldown (10m left)",
      });

      expect(store.getSummary().actedCount).toBe(0);
      expect(store.getLastActedAt("-1001", "react")).toBeNull();
      expect(store.getLastActedAt("-1001", "reply")).toBeNull();

      // Acted react in thread -1001
      const reactTs = tick(1_000);
      rec({
        telegramMessageId: 4,
        messageExcerpt: "nice win!",
        action: "react",
        outcome: "acted",
        reason: "🔥",
      });
      expect(store.getLastActedAt("-1001", "react")).toBe(reactTs);
      expect(store.getLastActedAt("-1001", "reply")).toBeNull();
      expect(store.getLastActedAt("-1002", "react")).toBeNull();

      // Acted reply_world in thread -1001
      const worldTs = tick(5_000);
      rec({
        telegramMessageId: 5,
        messageExcerpt: "how does WAL work?",
        action: "reply_world",
        outcome: "acted",
      });
      expect(store.getLastActedAt("-1001", "reply")).toBe(worldTs);
      expect(store.getLastActedAt("-1001", "react")).toBe(reactTs);

      // Newer acted reply_memory updates reply timestamp; different thread stays isolated
      const memoryTs = tick(5_000);
      rec({
        telegramMessageId: 6,
        messageExcerpt: "what did we pick earlier?",
        action: "reply_memory",
        outcome: "acted",
      });
      tick(5_000);
      const otherThreadReplyTs = tick(1_000);
      rec({
        threadKey: "-1002",
        chatId: -1002,
        telegramMessageId: 7,
        messageExcerpt: "other chat reply",
        action: "reply_social",
        outcome: "acted",
      });

      expect(store.getLastActedAt("-1001", "reply")).toBe(memoryTs);
      expect(store.getLastActedAt("-1002", "reply")).toBe(otherThreadReplyTs);
      expect(store.getLastActedAt("-1002", "react")).toBeNull();

      const summary = store.getSummary();
      expect(summary.totalEvaluated).toBe(7);
      expect(summary.triggeredCount).toBe(7);
      expect(summary.actedCount).toBe(4);

      // triggeredOnly includes shadow, acted, vetoed, cooldown
      expect(
        store
          .listRecent({ triggeredOnly: true })
          .map((r) => [r.telegramMessageId, r.outcome]),
      ).toEqual([
        [7, "acted"],
        [6, "acted"],
        [5, "acted"],
        [4, "acted"],
        [3, "cooldown"],
        [2, "vetoed"],
        [1, "shadow"],
      ]);
    } finally {
      db.close();
    }
  });

  test("excludes outcome=error records with non-silent action from triggeredCount and byAction", () => {
    const { db, store, tick, rec } = createHarness();
    try {
      rec({
        telegramMessageId: 1,
        messageExcerpt: "react failed",
        action: "react",
        outcome: "error",
        reason: "Bad Request: REACTION_INVALID",
      });
      tick(1_000);
      rec({
        telegramMessageId: 2,
        messageExcerpt: "world reply failed",
        action: "reply_world",
        outcome: "error",
        reason: "OpenRouter 503",
      });

      expect(store.getSummary()).toEqual({
        totalEvaluated: 2,
        triggeredCount: 0,
        actedCount: 0,
        errorCount: 2,
        lastEvaluatedAt: tick(),
        byAction: {
          react: 0,
          reply_world: 0,
          reply_memory: 0,
          reply_social: 0,
        },
      });
      // Errors still appear in triggeredOnly view
      expect(store.listRecent({ triggeredOnly: true })).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("silent and classifier-skipped floods do not evict non-silent records or last acted timestamps", () => {
    const { db, store, tick, rec } = createHarness({
      maxSilentEntries: 3,
      maxNonSilentEntries: 10,
    });
    try {
      const reactActedTs = tick(1_000);
      rec({
        telegramMessageId: 1,
        messageExcerpt: "acted react",
        action: "react",
        outcome: "acted",
      });
      const replyActedTs = tick(1_000);
      rec({
        telegramMessageId: 2,
        messageExcerpt: "acted reply",
        action: "reply_world",
        outcome: "acted",
      });
      tick(1_000);
      rec({
        telegramMessageId: 3,
        messageExcerpt: "vetoed reply",
        action: "reply_social",
        outcome: "vetoed",
      });
      tick(1_000);
      rec({
        telegramMessageId: 4,
        messageExcerpt: "shadow memory",
        action: "reply_memory",
        outcome: "shadow",
      });
      tick(1_000);
      rec({
        telegramMessageId: 5,
        messageExcerpt: "cooldown react",
        action: "react",
        outcome: "cooldown",
      });
      tick(1_000);
      rec({
        telegramMessageId: 6,
        messageExcerpt: "live skipped reply",
        action: "reply_social",
        outcome: "skipped",
      });
      tick(1_000);
      rec({
        telegramMessageId: 7,
        messageExcerpt: "silent action error",
        action: "silent",
        outcome: "error",
        reason: "classifier timeout",
      });
      tick(1_000);
      rec({
        telegramMessageId: 8,
        messageExcerpt: "non-silent error",
        action: "reply_world",
        outcome: "error",
        reason: "LLM 503",
      });

      // Flood well above maxSilentEntries with both silent and classifier-skipped rows
      for (let i = 100; i < 120; i += 1) {
        tick(100);
        rec({
          telegramMessageId: i,
          messageExcerpt: `noise-${i}`,
          action: "silent",
          outcome: i % 2 === 0 ? "silent" : "skipped",
        });
      }

      expect(
        store
          .listRecent({ triggeredOnly: true, limit: 50 })
          .map((r) => r.telegramMessageId),
      ).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);

      const recentAll = store.listRecent({ limit: 50 });
      expect(recentAll).toHaveLength(11);
      expect(recentAll.slice(0, 3).map((r) => r.telegramMessageId)).toEqual([
        119, 118, 117,
      ]);

      expect(store.getLastActedAt("-1001", "react")).toBe(reactActedTs);
      expect(store.getLastActedAt("-1001", "reply")).toBe(replyActedTs);
      expect(store.getSummary()).toMatchObject({
        totalEvaluated: 11,
        triggeredCount: 6,
        actedCount: 2,
        errorCount: 2,
      });
    } finally {
      db.close();
    }
  });

  test("non-silent pruning stays bounded without evicting silent records", () => {
    const { db, store, tick, rec } = createHarness({
      maxSilentEntries: 10,
      maxNonSilentEntries: 2,
    });
    try {
      rec({
        telegramMessageId: 1,
        messageExcerpt: "quiet one",
        action: "silent",
        outcome: "silent",
      });
      tick(100);
      rec({
        telegramMessageId: 2,
        messageExcerpt: "classifier skip",
        action: "silent",
        outcome: "skipped",
      });

      for (let i = 10; i < 15; i += 1) {
        tick(100);
        rec({
          telegramMessageId: i,
          messageExcerpt: `signal-${i}`,
          action: i === 12 ? "silent" : "react",
          outcome: i === 12 ? "error" : "shadow",
        });
      }

      expect(
        store
          .listRecent({ triggeredOnly: true, limit: 10 })
          .map((r) => r.telegramMessageId),
      ).toEqual([14, 13]);
      expect(
        store.listRecent({ limit: 10 }).map((r) => r.telegramMessageId),
      ).toEqual([14, 13, 2, 1]);
      expect(store.getSummary().totalEvaluated).toBe(4);
    } finally {
      db.close();
    }
  });

  test("silent pruning keeps newest entries with deterministic id tie-breaking", () => {
    const { db, store, rec } = createHarness({
      maxSilentEntries: 3,
      maxNonSilentEntries: 10,
    });
    try {
      const sameTs = 1_700_000_123_456;
      for (let i = 1; i <= 6; i += 1) {
        rec({
          telegramMessageId: i,
          messageExcerpt: `same-ts-${i}`,
          action: "silent",
          outcome: i % 2 === 0 ? "skipped" : "silent",
          createdAt: sameTs,
        });
      }

      expect(
        store.listRecent({ limit: 10 }).map((r) => r.telegramMessageId),
      ).toEqual([6, 5, 4]);
    } finally {
      db.close();
    }
  });

  test("supports maxEntries as fallback and per-bucket overrides", () => {
    const fallback = createHarness({ maxEntries: 2 });
    const overridden = createHarness({
      maxEntries: 2,
      maxSilentEntries: 4,
    });
    const nonSilentOverridden = createHarness({
      maxEntries: 2,
      maxNonSilentEntries: 4,
    });
    try {
      for (let i = 1; i <= 5; i += 1) {
        fallback.tick(10);
        fallback.rec({
          telegramMessageId: i,
          messageExcerpt: `s-${i}`,
          action: "silent",
          outcome: "silent",
        });
        fallback.rec({
          telegramMessageId: 100 + i,
          messageExcerpt: `a-${i}`,
          action: "react",
          outcome: "shadow",
        });

        overridden.tick(10);
        overridden.rec({
          telegramMessageId: i,
          messageExcerpt: `s-${i}`,
          action: "silent",
          outcome: "silent",
        });
        overridden.rec({
          telegramMessageId: 100 + i,
          messageExcerpt: `a-${i}`,
          action: "react",
          outcome: "shadow",
        });

        nonSilentOverridden.tick(10);
        nonSilentOverridden.rec({
          telegramMessageId: i,
          messageExcerpt: `s-${i}`,
          action: "silent",
          outcome: "silent",
        });
        nonSilentOverridden.rec({
          telegramMessageId: 100 + i,
          messageExcerpt: `a-${i}`,
          action: "react",
          outcome: "shadow",
        });
      }

      expect(fallback.store.getSummary()).toMatchObject({
        totalEvaluated: 4,
        triggeredCount: 2,
      });
      expect(overridden.store.getSummary()).toMatchObject({
        totalEvaluated: 6,
        triggeredCount: 2,
      });
      expect(nonSilentOverridden.store.getSummary()).toMatchObject({
        totalEvaluated: 6,
        triggeredCount: 4,
      });
    } finally {
      fallback.db.close();
      overridden.db.close();
      nonSilentOverridden.db.close();
    }
  });

  test("default retention caps exceed the legacy 500-entry limit", () => {
    const { db, store, tick, rec } = createHarness();
    try {
      for (let i = 1; i <= 600; i += 1) {
        tick(10);
        rec({
          telegramMessageId: i,
          messageExcerpt: `silent-${i}`,
          action: "silent",
          outcome: "silent",
        });
      }
      for (let i = 601; i <= 605; i += 1) {
        tick(10);
        rec({
          telegramMessageId: i,
          messageExcerpt: `signal-${i}`,
          action: "react",
          outcome: "acted",
        });
      }

      expect(store.getSummary()).toMatchObject({
        totalEvaluated: 605,
        triggeredCount: 5,
        actedCount: 5,
      });
    } finally {
      db.close();
    }
  });

  test("creates partial and covering indexes used by list, prune, summary, and last-acted queries", () => {
    const { db, tick, rec } = createHarness();
    try {
      const threads = ["-1001", "-1002", "-1003"];
      for (let i = 0; i < 60; i += 1) {
        tick(100);
        const threadKey = threads[i % threads.length]!;
        const chatId = Number(threadKey);
        rec({
          threadKey,
          chatId,
          telegramMessageId: i,
          messageExcerpt: `silent-${i}`,
          action: "silent",
          outcome: i % 2 === 0 ? "silent" : "skipped",
        });
      }
      for (let i = 0; i < 12; i += 1) {
        tick(100);
        const threadKey = threads[i % threads.length]!;
        const chatId = Number(threadKey);
        const action = (
          ["react", "reply_world", "reply_memory", "reply_social"] as const
        )[i % 4]!;
        const outcome = (["acted", "shadow", "vetoed", "cooldown"] as const)[
          i % 4
        ]!;
        rec({
          threadKey,
          chatId,
          telegramMessageId: 1_000 + i,
          messageExcerpt: `signal-${i}`,
          action,
          outcome,
        });
      }
      for (let i = 0; i < 6; i += 1) {
        tick(100);
        const threadKey = threads[i % threads.length]!;
        const chatId = Number(threadKey);
        rec({
          threadKey,
          chatId,
          telegramMessageId: 2_000 + i,
          messageExcerpt: `error-${i}`,
          action: i % 2 === 0 ? "silent" : "react",
          outcome: "error",
          reason: "timeout",
        });
      }

      db.run("ANALYZE");

      const indexNames = db
        .query<{ name: string }, []>(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'proactive_trigger_logs'`,
        )
        .all()
        .map((row) => row.name);

      expect(indexNames).toEqual(
        expect.arrayContaining([
          "idx_proactive_trigger_logs_created",
          "idx_proactive_trigger_logs_thread_created",
          "idx_proactive_trigger_logs_silent_created",
          "idx_proactive_trigger_logs_triggered_created",
          "idx_proactive_trigger_logs_summary",
          "idx_proactive_trigger_logs_acted_thread",
        ]),
      );
      expect(indexNames).not.toContain(
        "idx_proactive_trigger_logs_outcome_action_created",
      );

      const explain = (sql: string, ...params: (string | number)[]) =>
        db
          .query<{ detail: string }, (string | number)[]>(
            `EXPLAIN QUERY PLAN ${sql}`,
          )
          .all(...params)
          .map((row) => row.detail)
          .join(" | ");

      const listTriggeredPlan = explain(
        `SELECT * FROM proactive_trigger_logs
         WHERE action != 'silent' OR outcome = 'error'
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
        50,
      );
      expect(listTriggeredPlan).toContain(
        "idx_proactive_trigger_logs_triggered_created",
      );
      expect(listTriggeredPlan).not.toContain("TEMP B-TREE");

      const pruneSilentPlan = explain(
        `DELETE FROM proactive_trigger_logs
         WHERE id IN (
           SELECT id FROM proactive_trigger_logs
           INDEXED BY idx_proactive_trigger_logs_silent_created
           WHERE action = 'silent' AND outcome != 'error'
           ORDER BY created_at ASC, id ASC
           LIMIT ?
         )`,
        1,
      );
      expect(pruneSilentPlan).toContain(
        "idx_proactive_trigger_logs_silent_created",
      );
      expect(pruneSilentPlan).not.toContain("TEMP B-TREE");

      const pruneNonSilentPlan = explain(
        `DELETE FROM proactive_trigger_logs
         WHERE id IN (
           SELECT id FROM proactive_trigger_logs
           WHERE action != 'silent' OR outcome = 'error'
           ORDER BY created_at ASC, id ASC
           LIMIT ?
         )`,
        1,
      );
      expect(pruneNonSilentPlan).toContain(
        "idx_proactive_trigger_logs_triggered_created",
      );
      expect(pruneNonSilentPlan).not.toContain("TEMP B-TREE");

      const summaryPlan = explain(
        `SELECT
           COUNT(*) AS total_evaluated,
           SUM(CASE WHEN action != 'silent' AND outcome != 'error' THEN 1 ELSE 0 END) AS triggered_count,
           SUM(CASE WHEN outcome = 'acted' THEN 1 ELSE 0 END) AS acted_count,
           SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS error_count,
           MAX(created_at) AS last_evaluated_at,
           SUM(CASE WHEN action = 'react' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_react,
           SUM(CASE WHEN action = 'reply_world' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_world,
           SUM(CASE WHEN action = 'reply_memory' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_memory,
           SUM(CASE WHEN action = 'reply_social' AND outcome != 'error' THEN 1 ELSE 0 END) AS count_social
         FROM proactive_trigger_logs`,
      );
      expect(summaryPlan).toContain(
        "COVERING INDEX idx_proactive_trigger_logs_summary",
      );

      const lastActedReactPlan = explain(
        `SELECT MAX(created_at) AS last_acted_at
         FROM proactive_trigger_logs
         WHERE thread_key = ?
           AND outcome = 'acted'
           AND action = 'react'`,
        "-1001",
      );
      expect(lastActedReactPlan).toContain(
        "COVERING INDEX idx_proactive_trigger_logs_acted_thread",
      );

      const lastActedReplyPlan = explain(
        `SELECT MAX(created_at) AS last_acted_at
         FROM proactive_trigger_logs
         WHERE thread_key = ?
           AND outcome = 'acted'
           AND action IN ('reply_world', 'reply_memory', 'reply_social')`,
        "-1001",
      );
      expect(lastActedReplyPlan).toContain(
        "COVERING INDEX idx_proactive_trigger_logs_acted_thread",
      );
    } finally {
      db.close();
    }
  });

  test("enforces cap after clear() and invalidates cached counts on rollback and cross-connection data_version change", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-proactive-cache-"));
    const dbPath = join(dir, "proactive.sqlite");
    const db1 = new Database(dbPath);
    const db2 = new Database(dbPath);
    let now = 1_700_000_000_000;
    try {
      const store = new ProactiveTriggerStore(db1, {
        maxSilentEntries: 2,
        maxNonSilentEntries: 2,
        nowMs: () => (now += 10),
      });

      const rec = (excerpt: string) =>
        store.record({
          threadKey: "-1001",
          chatId: -1001,
          messageExcerpt: excerpt,
          action: "silent",
          outcome: "silent",
          probabilities: probs(),
        });

      rec("s1");
      rec("s2");
      rec("s3");
      expect(
        store.listRecent({ limit: 10 }).map((r) => r.messageExcerpt),
      ).toEqual(["s3", "s2"]);

      // Post-clear() cap enforcement
      expect(store.clear()).toBe(2);
      rec("c1");
      rec("c2");
      rec("c3");
      expect(
        store.listRecent({ limit: 10 }).map((r) => r.messageExcerpt),
      ).toEqual(["c3", "c2"]);

      // Rollback invalidates cache without corrupting subsequent pruning
      db1.run(`
        CREATE TRIGGER fail_once_proactive BEFORE INSERT ON proactive_trigger_logs
        WHEN NEW.message_excerpt = 'boom'
        BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;
      `);
      expect(() => rec("boom")).toThrow("simulated failure");
      rec("c4");
      expect(
        store.listRecent({ limit: 10 }).map((r) => r.messageExcerpt),
      ).toEqual(["c4", "c3"]);

      // Cross-connection insert bumps PRAGMA data_version -> store re-seeds and prunes all excess
      db2.run(
        `INSERT INTO proactive_trigger_logs (
           thread_key, chat_id, message_excerpt, action, outcome,
           prob_react, prob_world, prob_memory, prob_social, created_at
         ) VALUES
           ('-1001', -1001, 'ext1', 'silent', 'silent', 0, 0, 0, 0, ?),
           ('-1001', -1001, 'ext2', 'silent', 'silent', 0, 0, 0, 0, ?)`,
        [now + 100, now + 200],
      );
      now += 300;
      rec("c5");
      expect(
        store.listRecent({ limit: 10 }).map((r) => r.messageExcerpt),
      ).toEqual(["c5", "ext2"]);
    } finally {
      db2.close();
      db1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
