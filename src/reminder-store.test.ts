import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { type CreateReminderInput, ReminderStore } from "./reminder-store.ts";

const BASE_NOW = 1_750_000_000_000;

function withStore(
  fn: (
    store: ReminderStore,
    tick: (ms?: number) => number,
    add: (
      message: string,
      dueOffsetMs: number,
      extra?: Partial<CreateReminderInput>,
      maxPendingPerChat?: number,
    ) => ReturnType<ReminderStore["create"]>,
  ) => void,
): void {
  let now = BASE_NOW;
  const db = new Database(":memory:");
  try {
    const store = new ReminderStore(db, () => now);
    fn(
      store,
      (ms = 0) => (now += ms),
      (message, dueOffsetMs, extra, maxPendingPerChat) =>
        store.create(
          {
            threadKey: "-100:0",
            chatId: -100,
            message,
            dueAt: BASE_NOW + dueOffsetMs,
            ...extra,
          },
          maxPendingPerChat,
        ),
    );
  } finally {
    db.close();
  }
}

describe("ReminderStore", () => {
  test("creates, retrieves, lists, and counts pending reminders while enforcing per-chat cap", () => {
    withStore((store, _tick, add) => {
      const r1 = add(
        "Check deployment",
        120_000,
        {
          topicId: null,
          replyToMessageId: 10,
          createdByUserId: 42,
          createdByName: "Alice",
        },
        2,
      );
      const r2 = add(
        "Standup",
        60_000,
        {
          threadKey: "-100:5",
          topicId: 5,
          createdByUserId: 99,
          createdByName: "Bob",
        },
        2,
      );

      expect(r1.status).toBe("pending");
      expect(store.getById(r1.id)).toEqual(r1);
      expect(store.countPendingForChat(-100)).toBe(2);
      expect(store.countPendingAll()).toBe(2);

      // Third reminder in same chat exceeds cap of 2
      expect(() => add("Too many", 180_000, {}, 2)).toThrow(
        "limit of 2 pending reminders",
      );

      // Another chat still succeeds
      const r3 = add(
        "Other chat",
        90_000,
        { threadKey: "-200:0", chatId: -200 },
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
    });
  });

  test("enforces thread isolation and creator/owner permissions on cancel", () => {
    withStore((store, _tick, add) => {
      const r = add("Ping team", 60_000, {
        threadKey: "-100:1",
        topicId: 1,
        createdByUserId: 10,
        createdByName: "Alice",
      });

      // Wrong thread -> not_found; different user -> forbidden; owner override -> ok; repeat -> not_pending
      expect(
        store.cancel(r.id, { threadKey: "-100:2", requesterUserId: 10 }),
      ).toEqual({ cancelled: false, reason: "not_found" });
      expect(
        store.cancel(r.id, { threadKey: "-100:1", requesterUserId: 20 }),
      ).toEqual({ cancelled: false, reason: "forbidden" });
      expect(
        store.cancel(r.id, {
          threadKey: "-100:1",
          requesterUserId: 20,
          allowAnyUser: true,
        }),
      ).toEqual({ cancelled: true });
      expect(
        store.cancel(r.id, { threadKey: "-100:1", requesterUserId: 10 }),
      ).toEqual({ cancelled: false, reason: "not_pending" });
      expect(store.getById(r.id)?.status).toBe("cancelled");
    });
  });

  test("claims due reminders atomically, recovers stale sending rows, and updates terminal states", () => {
    withStore((store, tick, add) => {
      const chat = { threadKey: "-1:0", chatId: -1 };
      const r1 = add("First", 10_000, chat);
      const r2 = add("Second", 20_000, chat);
      const r3 = add("Future", 90_000, chat);

      tick(25_000);
      const claimed = store.claimDue(tick(), 10);
      expect(claimed.map((r) => r.id)).toEqual([r1.id, r2.id]);
      expect(claimed.every((r) => r.status === "sending")).toBe(true);
      expect(store.claimDue(tick(), 10)).toEqual([]);

      // Mark r1 sent, leave r2 stuck in sending
      const r1Claim = claimed[0]!;
      store.markSent(r1.id, r1Claim.claimToken, tick());
      expect(store.getById(r1.id)).toMatchObject({
        status: "sent",
        deliveredAt: tick(),
      });

      // Stale recovery before threshold does not reset recent sending; past stale window recovers r2
      expect(store.recoverStaleSending(tick() - 1_000)).toBe(0);
      tick(60_000);
      expect(store.recoverStaleSending(tick() - 30_000)).toBe(1);
      expect(store.getById(r2.id)?.status).toBe("pending");

      // Re-claim and mark failed
      const [reclaimedR2] = store.claimDue(tick(), 10);
      expect(reclaimedR2?.id).toBe(r2.id);
      store.markFailed(
        r2.id,
        reclaimedR2!.claimToken,
        "Telegram 403 forbidden",
      );
      expect(store.getById(r2.id)).toMatchObject({
        status: "failed",
        errorMessage: "Telegram 403 forbidden",
      });

      // Pending reminder uses cancel()
      expect(store.cancel(r3.id, { allowAnyUser: true })).toEqual({
        cancelled: true,
      });
      expect(store.getById(r3.id)?.status).toBe("cancelled");
    });
  });

  test("fences sending transitions with required claimToken", () => {
    withStore((store, tick, add) => {
      const chat = { threadKey: "-1:0", chatId: -1 };
      const r1 = add("Lease fenced", 10_000, chat);

      tick(15_000);
      const [firstClaim] = store.claimDue(tick(), 10);
      expect(firstClaim).toBeDefined();
      expect(firstClaim!.claimToken.length).toBeGreaterThan(0);

      // Simulate stale lease recovery + second worker re-claiming
      tick(60_000);
      expect(store.recoverStaleSending(tick() - 30_000)).toBe(1);
      expect(store.getById(r1.id)).toMatchObject({
        status: "pending",
        claimToken: null,
      });

      const [secondClaim] = store.claimDue(tick(), 10);
      expect(secondClaim).toBeDefined();
      expect(secondClaim!.claimToken).not.toBe(firstClaim!.claimToken);

      // Stale worker cannot requeue, fail, cancel, or mark sent with the old token
      expect(store.requeueSending(r1.id, firstClaim!.claimToken)).toBe(false);
      expect(
        store.markFailed(r1.id, firstClaim!.claimToken, "stale error"),
      ).toBe(false);
      expect(
        store.markCancelled(r1.id, firstClaim!.claimToken, "stale cancel"),
      ).toBe(false);
      expect(store.markSent(r1.id, firstClaim!.claimToken, tick())).toBe(false);
      expect(store.getById(r1.id)).toMatchObject({
        status: "sending",
        claimToken: secondClaim!.claimToken,
      });

      // Empty claimToken must NOT bypass lease fencing
      expect(store.requeueSending(r1.id, "")).toBe(false);
      expect(store.markSent(r1.id, "", tick())).toBe(false);
      expect(store.markFailed(r1.id, "", "empty token error")).toBe(false);
      expect(store.markCancelled(r1.id, "", "empty token cancel")).toBe(false);
      expect(store.getById(r1.id)).toMatchObject({
        status: "sending",
        claimToken: secondClaim!.claimToken,
      });

      // Valid token succeeds and clears claimToken
      expect(store.markSent(r1.id, secondClaim!.claimToken, tick())).toBe(true);
      expect(store.getById(r1.id)).toMatchObject({
        status: "sent",
        deliveredAt: tick(),
        claimToken: null,
      });

      // Already terminal rows reject further fenced transitions
      expect(
        store.markCancelled(r1.id, secondClaim!.claimToken, "too late"),
      ).toBe(false);
      expect(store.getById(r1.id)?.status).toBe("sent");
    });
  });
});
