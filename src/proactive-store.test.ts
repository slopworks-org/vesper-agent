import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  ProactiveTriggerStore,
  type RecordProactiveTriggerInput,
} from "./proactive-store.ts";

const probs = (r = 0, w = 0, m = 0, s = 0) => ({
  react: r,
  reply_world: w,
  reply_memory: m,
  reply_social: s,
});

function createHarness(maxEntries?: number) {
  const db = new Database(":memory:");
  let now = 1_700_000_000_000;
  const store = new ProactiveTriggerStore(db, { maxEntries, nowMs: () => now });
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
});
