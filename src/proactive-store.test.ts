import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ProactiveTriggerStore } from "./proactive-store.ts";

describe("ProactiveTriggerStore", () => {
  test("records trigger evaluations, sanitizes excerpts, and summarizes counts", () => {
    const db = new Database(":memory:");
    let now = 1_700_000_000_000;
    const store = new ProactiveTriggerStore(db, { nowMs: () => now });

    expect(store.getSummary()).toEqual({
      totalEvaluated: 0,
      triggeredCount: 0,
      errorCount: 0,
      lastEvaluatedAt: null,
      byAction: {
        react: 0,
        reply_world: 0,
        reply_memory: 0,
        reply_social: 0,
      },
    });

    const longText = `  Line1\n\tLine2\u0007 ${"x".repeat(300)}`;
    const rec1 = store.record({
      threadKey: "-1001",
      chatId: -1001,
      topicId: null,
      chatTitle: "  Dev Chat  ",
      telegramMessageId: 10,
      senderId: 42,
      senderName: "  Alice  ",
      messageExcerpt: longText,
      action: "reply_social",
      outcome: "shadow",
      probabilities: {
        react: 0.1,
        reply_world: 0.05,
        reply_memory: 0.08,
        reply_social: 0.62,
      },
      latencyMs: 14.6,
      modelVariant: "tiny",
    });

    expect(rec1.id).toBeGreaterThan(0);
    expect(rec1.chatTitle).toBe("Dev Chat");
    expect(rec1.senderName).toBe("Alice");
    expect(rec1.messageExcerpt.length).toBe(240);
    expect(rec1.messageExcerpt.startsWith("Line1 Line2 ")).toBe(true);
    expect(rec1.latencyMs).toBe(15);
    expect(rec1.createdAt).toBe(now);

    now += 1_000;
    store.record({
      threadKey: "-1001:5",
      chatId: -1001,
      topicId: 5,
      telegramMessageId: 11,
      senderId: 43,
      senderName: "Bob",
      messageExcerpt: "just chatting",
      action: "silent",
      outcome: "silent",
      probabilities: {
        react: 0.1,
        reply_world: 0.1,
        reply_memory: 0.1,
        reply_social: 0.1,
      },
      latencyMs: 9,
      modelVariant: "tiny",
    });

    now += 1_000;
    store.record({
      threadKey: "-1002",
      chatId: -1002,
      telegramMessageId: 12,
      messageExcerpt: "boom",
      action: "silent",
      outcome: "error",
      reason: "timeout\nreached",
      probabilities: {
        react: 0,
        reply_world: 0,
        reply_memory: 0,
        reply_social: 0,
      },
    });

    now += 1_000;
    store.record({
      threadKey: "-1001",
      chatId: -1001,
      telegramMessageId: 13,
      messageExcerpt: "great news!",
      action: "react",
      outcome: "shadow",
      probabilities: {
        react: 0.78,
        reply_world: 0.02,
        reply_memory: 0.01,
        reply_social: 0.15,
      },
      latencyMs: 11,
      modelVariant: "tiny",
    });

    expect(store.getSummary()).toEqual({
      totalEvaluated: 4,
      triggeredCount: 2,
      errorCount: 1,
      lastEvaluatedAt: now,
      byAction: {
        react: 1,
        reply_world: 0,
        reply_memory: 0,
        reply_social: 1,
      },
    });

    // Newest first
    const all = store.listRecent();
    expect(all.map((r) => r.telegramMessageId)).toEqual([13, 12, 11, 10]);

    // triggeredOnly keeps non-silent actions AND errors
    const triggeredOnly = store.listRecent({ triggeredOnly: true });
    expect(triggeredOnly.map((r) => r.telegramMessageId)).toEqual([13, 12, 10]);

    // threadKey filter + combined filter
    expect(
      store.listRecent({ threadKey: "-1001" }).map((r) => r.telegramMessageId),
    ).toEqual([13, 10]);
    expect(
      store
        .listRecent({ threadKey: "-1001:5", triggeredOnly: true })
        .map((r) => r.telegramMessageId),
    ).toEqual([]);

    // Limit clamping
    expect(store.listRecent({ limit: 0 })).toHaveLength(1);
    expect(store.listRecent({ limit: 2 })).toHaveLength(2);

    // Clear returns deleted count and resets summary
    const cleared = store.clear();
    expect(cleared).toBe(4);
    expect(store.listRecent()).toEqual([]);
    expect(store.getSummary().totalEvaluated).toBe(0);

    db.close();
  });

  test("prunes oldest rows beyond maxEntries atomically on record", () => {
    const db = new Database(":memory:");
    let now = 1_700_000_000_000;
    const store = new ProactiveTriggerStore(db, {
      maxEntries: 3,
      nowMs: () => now,
    });

    for (let i = 1; i <= 5; i += 1) {
      now += 100;
      store.record({
        threadKey: "-1001",
        chatId: -1001,
        telegramMessageId: i,
        messageExcerpt: `msg-${i}`,
        action: i % 2 === 0 ? "reply_world" : "reply_memory",
        outcome: "shadow",
        probabilities: {
          react: 0.1,
          reply_world: 0.6,
          reply_memory: 0.6,
          reply_social: 0.1,
        },
      });
    }

    const recent = store.listRecent({ limit: 10 });
    expect(recent.map((r) => r.telegramMessageId)).toEqual([5, 4, 3]);
    expect(store.getSummary().totalEvaluated).toBe(3);

    db.close();
  });
});
