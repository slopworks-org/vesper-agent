import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ReminderStore, type StoredReminder } from "../reminder-store.ts";
import { createReminderScheduler } from "./reminder-scheduler.ts";

const BASE_NOW = 1_750_000_000_000;

describe("createReminderScheduler", () => {
  test("delivers due reminders, handles defer/cancel policies, and marks failed deliveries", async () => {
    let now = BASE_NOW;
    const db = new Database(":memory:");
    try {
      const store = new ReminderStore(db, () => now);
      const rDeliver = store.create({
        threadKey: "-1:0",
        chatId: -1,
        message: "Deliver me",
        dueAt: BASE_NOW + 10_000,
      });
      const rDefer = store.create({
        threadKey: "-2:0",
        chatId: -2,
        message: "Defer me",
        dueAt: BASE_NOW + 10_000,
      });
      const rCancel = store.create({
        threadKey: "-3:0",
        chatId: -3,
        message: "Cancel me",
        dueAt: BASE_NOW + 10_000,
      });
      const rFail = store.create({
        threadKey: "-4:0",
        chatId: -4,
        message: "Fail me",
        dueAt: BASE_NOW + 10_000,
      });

      const delivered: number[] = [];
      const scheduler = createReminderScheduler({
        store,
        nowMs: () => now,
        shouldDeliver: (reminder) => {
          if (reminder.id === rDefer.id) return "defer";
          if (reminder.id === rCancel.id) return "cancel";
          return "deliver";
        },
        deliver: async (reminder) => {
          if (reminder.id === rFail.id) {
            throw new Error("Network failure");
          }
          delivered.push(reminder.id);
        },
      });

      now += 20_000;
      const count = await scheduler.runTick();
      expect(count).toBe(1);
      expect(delivered).toEqual([rDeliver.id]);

      expect(store.getById(rDeliver.id)?.status).toBe("sent");
      expect(store.getById(rDefer.id)?.status).toBe("pending");
      expect(store.getById(rCancel.id)?.status).toBe("cancelled");
      expect(store.getById(rFail.id)?.status).toBe("failed");
      expect(store.getById(rFail.id)?.errorMessage).toBe("Network failure");
    } finally {
      db.close();
    }
  });

  test("recovers stale sending reminders on start, prevents overlapping ticks, and awaits in-flight tick on stop", async () => {
    let now = BASE_NOW;
    const db = new Database(":memory:");
    try {
      const store = new ReminderStore(db, () => now);
      const rStale = store.create({
        threadKey: "-1:0",
        chatId: -1,
        message: "Stale reminder",
        dueAt: BASE_NOW,
      });

      // Simulate previous crash leaving row in 'sending'
      store.claimDue(now, 10);
      expect(store.getById(rStale.id)?.status).toBe("sending");

      now += 10 * 60_000;

      let releaseDelivery!: () => void;
      const deliveryStarted = new Promise<void>((resolve) => {
        releaseDelivery = resolve;
      });
      let finishDelivery!: () => void;
      const deliveryGate = new Promise<void>((resolve) => {
        finishDelivery = resolve;
      });

      const delivered: StoredReminder[] = [];
      const scheduler = createReminderScheduler({
        store,
        nowMs: () => now,
        intervalMs: 60_000,
        staleSendingMs: 5 * 60_000,
        deliver: async (reminder) => {
          releaseDelivery();
          await deliveryGate;
          delivered.push(reminder);
        },
      });

      scheduler.start();
      // Stale sending row was recovered on start()
      expect(store.getById(rStale.id)?.status).toBe("pending");

      // Launch tick 1 (will block on deliveryGate)
      const tick1 = scheduler.runTick();
      await deliveryStarted;

      // Overlapping tick returns 0 immediately without double-delivering
      const tick2Result = await scheduler.runTick();
      expect(tick2Result).toBe(0);

      // stop() waits for in-flight tick1 to finish
      let stopResolved = false;
      const stopPromise = scheduler.stop().then(() => {
        stopResolved = true;
      });
      await Promise.resolve();
      expect(stopResolved).toBe(false);

      finishDelivery();
      await stopPromise;
      expect(stopResolved).toBe(true);
      expect(await tick1).toBe(1);
      expect(delivered.map((r) => r.id)).toEqual([rStale.id]);
      expect(store.getById(rStale.id)?.status).toBe("sent");
    } finally {
      db.close();
    }
  });

  test("recovers stale sending reminders on subsequent ticks after a fast restart", async () => {
    let now = BASE_NOW;
    const db = new Database(":memory:");
    try {
      const store = new ReminderStore(db, () => now);
      const reminder = store.create({
        threadKey: "-1:0",
        chatId: -1,
        message: "Fast restart survivor",
        dueAt: BASE_NOW,
      });

      // Previous process claimed the reminder and crashed immediately
      store.claimDue(now, 10);
      expect(store.getById(reminder.id)?.status).toBe("sending");

      // Fast restart happens 30s later (well below staleSendingMs = 5m)
      now += 30_000;

      const delivered: number[] = [];
      const scheduler = createReminderScheduler({
        store,
        nowMs: () => now,
        intervalMs: 60_000,
        staleSendingMs: 5 * 60_000,
        deliver: async (item) => {
          delivered.push(item.id);
        },
      });

      scheduler.start();
      try {
        // Still too fresh during start() and first tick
        expect(store.getById(reminder.id)?.status).toBe("sending");
        expect(await scheduler.runTick()).toBe(0);
        expect(store.getById(reminder.id)?.status).toBe("sending");
        expect(delivered).toEqual([]);

        // Once staleSendingMs has elapsed, the next tick recovers and delivers it
        now += 5 * 60_000;
        expect(await scheduler.runTick()).toBe(1);
        expect(delivered).toEqual([reminder.id]);
        expect(store.getById(reminder.id)?.status).toBe("sent");
      } finally {
        await scheduler.stop();
      }
    } finally {
      db.close();
    }
  });

  test("does not count delivery or overwrite state when a stale worker loses its claim", async () => {
    let now = BASE_NOW;
    const db = new Database(":memory:");
    try {
      const store = new ReminderStore(db, () => now);
      const reminder = store.create({
        threadKey: "-1:0",
        chatId: -1,
        message: "Contended reminder",
        dueAt: BASE_NOW,
      });

      const warnings: Array<{
        event: string;
        fields?: Record<string, unknown> | undefined;
      }> = [];
      const scheduler = createReminderScheduler({
        store,
        nowMs: () => now,
        staleSendingMs: 5 * 60_000,
        logger: {
          debug: () => {},
          info: () => {},
          warn: (event, fields) => warnings.push({ event, fields }),
          error: () => {},
        },
        deliver: async (item) => {
          // Simulate lease expiry, recovery, and another worker claiming & completing it mid-flight
          now += 10 * 60_000;
          expect(store.recoverStaleSending(now - 5 * 60_000)).toBe(1);
          const [reclaimed] = store.claimDue(now, 10);
          expect(reclaimed).toBeDefined();
          expect(reclaimed!.claimToken).not.toBe(item.claimToken);
          expect(store.markSent(item.id, reclaimed!.claimToken, now)).toBe(
            true,
          );
        },
      });

      const deliveredCount = await scheduler.runTick();
      expect(deliveredCount).toBe(0);
      expect(store.getById(reminder.id)).toMatchObject({
        status: "sent",
        deliveredAt: now,
        claimToken: null,
      });
      expect(warnings.some((w) => w.event === "reminder_claim_lost")).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });
});
