import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ReminderStore } from "./reminder-store.ts";

const BASE_NOW = 1_750_000_000_000;

function createTestStore(initialNow = BASE_NOW) {
  let now = initialNow;
  const db = new Database(":memory:");
  const store = new ReminderStore(db, () => now);
  return {
    db,
    store,
    advance(ms: number) {
      now += ms;
      return now;
    },
    getNow() {
      return now;
    },
  };
}

describe("ReminderStore", () => {
  test("creates, retrieves, lists, and counts pending reminders while enforcing per-chat cap", () => {
    const { db, store } = createTestStore();
    try {
      const r1 = store.create(
        {
          threadKey: "-100:0",
          chatId: -100,
          topicId: null,
          replyToMessageId: 10,
          createdByUserId: 42,
          createdByName: "Alice",
          message: "Check deployment",
          dueAt: BASE_NOW + 120_000,
        },
        2,
      );
      const r2 = store.create(
        {
          threadKey: "-100:5",
          chatId: -100,
          topicId: 5,
          createdByUserId: 99,
          createdByName: "Bob",
          message: "Standup",
          dueAt: BASE_NOW + 60_000,
        },
        2,
      );

      expect(r1.status).toBe("pending");
      expect(store.getById(r1.id)).toEqual(r1);
      expect(store.countPendingForChat(-100)).toBe(2);
      expect(store.countPendingAll()).toBe(2);

      // Third reminder in same chat exceeds cap of 2
      expect(() =>
        store.create(
          {
            threadKey: "-100:0",
            chatId: -100,
            message: "Too many",
            dueAt: BASE_NOW + 180_000,
          },
          2,
        ),
      ).toThrow("limit of 2 pending reminders");

      // Another chat still succeeds
      const r3 = store.create(
        {
          threadKey: "-200:0",
          chatId: -200,
          message: "Other chat",
          dueAt: BASE_NOW + 90_000,
        },
        2,
      );
      expect(store.countPendingAll()).toBe(3);

      // Thread listing is scoped and ordered by dueAt ASC
      expect(store.listPendingForThread("-100:0").map((r) => r.id)).toEqual([
        r1.id,
      ]);
      expect(store.listPendingAll().map((r) => r.id)).toEqual([
        r2.id,
        r3.id,
        r1.id,
      ]);
    } finally {
      db.close();
    }
  });

  test("enforces thread isolation and creator/owner permissions on cancel", () => {
    const { db, store } = createTestStore();
    try {
      const reminder = store.create({
        threadKey: "-100:1",
        chatId: -100,
        topicId: 1,
        createdByUserId: 10,
        createdByName: "Alice",
        message: "Ping team",
        dueAt: BASE_NOW + 60_000,
      });

      // Wrong thread -> not_found
      expect(
        store.cancel(reminder.id, {
          threadKey: "-100:2",
          requesterUserId: 10,
        }),
      ).toEqual({ cancelled: false, reason: "not_found" });

      // Different user without allowAnyUser -> forbidden
      expect(
        store.cancel(reminder.id, {
          threadKey: "-100:1",
          requesterUserId: 20,
        }),
      ).toEqual({ cancelled: false, reason: "forbidden" });

      // Owner override succeeds
      expect(
        store.cancel(reminder.id, {
          threadKey: "-100:1",
          requesterUserId: 20,
          allowAnyUser: true,
        }),
      ).toEqual({ cancelled: true });

      // Cancelling again -> not_pending
      expect(
        store.cancel(reminder.id, {
          threadKey: "-100:1",
          requesterUserId: 10,
        }),
      ).toEqual({ cancelled: false, reason: "not_pending" });

      expect(store.getById(reminder.id)?.status).toBe("cancelled");
    } finally {
      db.close();
    }
  });

  test("claims due reminders atomically, recovers stale sending rows, and updates terminal states", () => {
    const { db, store, advance, getNow } = createTestStore();
    try {
      const r1 = store.create({
        threadKey: "-1:0",
        chatId: -1,
        message: "First",
        dueAt: BASE_NOW + 10_000,
      });
      const r2 = store.create({
        threadKey: "-1:0",
        chatId: -1,
        message: "Second",
        dueAt: BASE_NOW + 20_000,
      });
      const r3 = store.create({
        threadKey: "-1:0",
        chatId: -1,
        message: "Future",
        dueAt: BASE_NOW + 90_000,
      });

      advance(25_000);
      const claimed = store.claimDue(getNow(), 10);
      expect(claimed.map((r) => r.id)).toEqual([r1.id, r2.id]);
      expect(claimed.every((r) => r.status === "sending")).toBe(true);

      // Re-claiming immediately returns empty since rows are now 'sending'
      expect(store.claimDue(getNow(), 10)).toEqual([]);

      // Mark r1 sent, leave r2 stuck in sending
      store.markSent(r1.id, getNow());
      expect(store.getById(r1.id)?.status).toBe("sent");
      expect(store.getById(r1.id)?.deliveredAt).toBe(getNow());

      // Stale recovery before threshold does not reset recent sending
      expect(store.recoverStaleSending(getNow() - 1_000)).toBe(0);

      // Advance past stale window -> r2 recovers to pending
      advance(60_000);
      expect(store.recoverStaleSending(getNow() - 30_000)).toBe(1);
      expect(store.getById(r2.id)?.status).toBe("pending");

      // Re-claim and mark failed / cancelled
      const reclaimed = store.claimDue(getNow(), 10);
      expect(reclaimed.map((r) => r.id)).toEqual([r2.id]);
      store.markFailed(r2.id, "Telegram 403 forbidden");
      expect(store.getById(r2.id)?.status).toBe("failed");
      expect(store.getById(r2.id)?.errorMessage).toBe("Telegram 403 forbidden");

      // Mark r3 cancelled with reason
      store.markCancelled(r3.id, "Chat no longer allowed");
      expect(store.getById(r3.id)?.status).toBe("cancelled");
      expect(store.getById(r3.id)?.errorMessage).toBe("Chat no longer allowed");
    } finally {
      db.close();
    }
  });
});
