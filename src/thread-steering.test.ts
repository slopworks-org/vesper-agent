import { describe, expect, test } from "bun:test";
import { createThreadLockRunner } from "./bot.ts";
import {
  type BatchEntry,
  ThreadSteeringCoordinator,
  type ThreadTurnHandle,
} from "./thread-steering.ts";

interface TestWorkItem {
  id: string;
  trigger: boolean;
  senderId?: number | undefined;
  fail?: boolean | undefined;
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("ThreadSteeringCoordinator", () => {
  test("drains leading passives, coalesces same-author triggers with intervening passives in Phase 1, stops before other authors, and keeps trailing passives queued", async () => {
    const withThreadLock = createThreadLockRunner();
    const events: string[] = [];
    const lockGate = deferred();
    const lockEntered = deferred();

    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock,
      classify: (_threadKey, item) =>
        item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" },
      onPassive: (_threadKey, item) => {
        events.push(`passive:${item.id}`);
      },
      onTurn: async (_threadKey, initialBatch) => {
        const ids = initialBatch
          .map((e) => `${e.isTrigger ? "T" : "P"}:${e.item.id}`)
          .join(",");
        events.push(`turn:[${ids}]`);
      },
    });

    // Hold thread lock so all queued items accumulate before Phase 1 starts.
    const lockHold = withThreadLock("t1", async () => {
      lockEntered.resolve();
      await lockGate.promise;
    });
    await lockEntered.promise;

    const p0 = coordinator.enqueue("t1", {
      id: "lead-p",
      trigger: false,
      senderId: 2,
    });
    const p1 = coordinator.enqueue("t1", {
      id: "s1",
      trigger: true,
      senderId: 10,
    });
    const p2 = coordinator.enqueue("t1", {
      id: "mid-p",
      trigger: false,
      senderId: 20,
    });
    const p3 = coordinator.enqueue("t1", {
      id: "s2",
      trigger: true,
      senderId: 10,
    });
    const p4 = coordinator.enqueue("t1", {
      id: "trail-p",
      trigger: false,
      senderId: 20,
    });
    const p5 = coordinator.enqueue("t1", {
      id: "other-t",
      trigger: true,
      senderId: 20,
    });
    const p6 = coordinator.enqueue("t1", {
      id: "s3-after-other",
      trigger: true,
      senderId: 10,
    });

    lockGate.resolve();
    await lockHold;
    await Promise.all([p0, p1, p2, p3, p4, p5, p6]);

    expect(events).toEqual([
      "passive:lead-p",
      "turn:[T:s1,P:mid-p,T:s2]",
      "passive:trail-p",
      "turn:[T:other-t]",
      "turn:[T:s3-after-other]",
    ]);
  });

  test("never coalesces or steers anonymous senders (senderId === undefined)", async () => {
    const withThreadLock = createThreadLockRunner();
    const turns: string[][] = [];
    const lockGate = deferred();
    const lockEntered = deferred();

    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock,
      classify: (_threadKey, item) =>
        item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" },
      onPassive: () => {},
      onTurn: async (_threadKey, initialBatch, handle) => {
        expect(handle.activeSenderId).toBeUndefined();
        expect(handle.takePreLlmBatch()).toEqual([]);
        expect(handle.takeSteeringTriggers()).toEqual([]);
        turns.push(initialBatch.map((e) => e.item.id));
      },
    });

    const lockHold = withThreadLock("t1", async () => {
      lockEntered.resolve();
      await lockGate.promise;
    });
    await lockEntered.promise;

    const p1 = coordinator.enqueue("t1", { id: "anon-1", trigger: true });
    const p2 = coordinator.enqueue("t1", { id: "anon-2", trigger: true });

    lockGate.resolve();
    await lockHold;
    await Promise.all([p1, p2]);

    expect(turns).toEqual([["anon-1"], ["anon-2"]]);
  });

  test("Phase 2 takePreLlmBatch absorbs same-author triggers and intervening passives while settling absorbed items with the turn", async () => {
    const withThreadLock = createThreadLockRunner();
    const prepStarted = deferred();
    const prepRelease = deferred();
    const absorbed: BatchEntry<TestWorkItem>[] = [];
    const passives: string[] = [];
    let s2Settled = false;

    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock,
      classify: (_threadKey, item) =>
        item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" },
      onPassive: (_threadKey, item) => {
        passives.push(item.id);
      },
      onTurn: async (_threadKey, _initialBatch, handle) => {
        prepStarted.resolve();
        await prepRelease.promise;
        absorbed.push(...handle.takePreLlmBatch());
        // s2 must not have settled yet while the turn is still running.
        await Promise.resolve();
        expect(s2Settled).toBe(false);
      },
    });

    const p1 = coordinator.enqueue("t1", {
      id: "s1",
      trigger: true,
      senderId: 10,
    });
    await prepStarted.promise;

    const pMid = coordinator.enqueue("t1", {
      id: "mid-p",
      trigger: false,
      senderId: 99,
    });
    const p2 = coordinator
      .enqueue("t1", { id: "s2", trigger: true, senderId: 10 })
      .then(() => {
        s2Settled = true;
      });
    const pTrail = coordinator.enqueue("t1", {
      id: "trail-p",
      trigger: false,
      senderId: 99,
    });

    prepRelease.resolve();
    await Promise.all([p1, pMid, p2, pTrail]);

    expect(
      absorbed.map((e) => `${e.isTrigger ? "T" : "P"}:${e.item.id}`),
    ).toEqual(["P:mid-p", "T:s2"]);
    expect(s2Settled).toBe(true);
    expect(passives).toEqual(["trail-p"]);
  });

  test("Phase 3 takeSteeringTriggers selectively extracts same-author triggers, keeps passives queued until post-turn, and stops before other authors", async () => {
    const withThreadLock = createThreadLockRunner();
    const turn1Started = deferred();
    const checkSteering = deferred();
    const finishTurn1 = deferred();
    const log: string[] = [];

    let turnNumber = 0;
    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock,
      classify: (_threadKey, item) =>
        item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" },
      onPassive: (_threadKey, item) => {
        log.push(`passive:${item.id}`);
      },
      onTurn: async (_threadKey, initialBatch, handle) => {
        turnNumber += 1;
        const current = turnNumber;
        log.push(
          `turn${current}:start:${initialBatch.map((e) => e.item.id).join(",")}`,
        );
        if (current === 1) {
          turn1Started.resolve();
          await checkSteering.promise;
          const steered = handle.takeSteeringTriggers();
          log.push(`turn1:steered:${steered.map((s) => s.id).join(",")}`);
          // Subsequent call returns empty without double-consuming.
          expect(handle.takeSteeringTriggers()).toEqual([]);
          await finishTurn1.promise;
          log.push("turn1:done");
        }
      },
    });

    const p1 = coordinator.enqueue("t1", {
      id: "alice-1",
      trigger: true,
      senderId: 10,
    });
    await turn1Started.promise;

    // Enqueue passive (Bob), same-author trigger (Alice), passive (Alice),
    // different-author trigger (Bob), and another Alice trigger after Bob.
    const pBobP = coordinator.enqueue("t1", {
      id: "bob-p",
      trigger: false,
      senderId: 20,
    });
    const pAlice2 = coordinator.enqueue("t1", {
      id: "alice-2",
      trigger: true,
      senderId: 10,
    });
    const pAliceP = coordinator.enqueue("t1", {
      id: "alice-p",
      trigger: false,
      senderId: 10,
    });
    const pBobT = coordinator.enqueue("t1", {
      id: "bob-t",
      trigger: true,
      senderId: 20,
    });
    const pAlice3 = coordinator.enqueue("t1", {
      id: "alice-3",
      trigger: true,
      senderId: 10,
    });

    checkSteering.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Before turn1 finishes, passive messages MUST NOT have been processed yet.
    expect(log).toEqual(["turn1:start:alice-1", "turn1:steered:alice-2"]);

    finishTurn1.resolve();
    await Promise.all([p1, pBobP, pAlice2, pAliceP, pBobT, pAlice3]);

    expect(log).toEqual([
      "turn1:start:alice-1",
      "turn1:steered:alice-2",
      "turn1:done",
      "passive:bob-p",
      "passive:alice-p",
      "turn2:start:bob-t",
      "turn3:start:alice-3",
    ]);
  });

  test("interleaves external withThreadLock operations cleanly between turns and routes detached errors without stalling the queue", async () => {
    const withThreadLock = createThreadLockRunner();
    const turn1Started = deferred();
    const turn1Release = deferred();
    const log: string[] = [];
    const detachedErrors: Array<{ threadKey: string; message: string }> = [];

    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock,
      classify: (_threadKey, item) =>
        item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" },
      onPassive: (_threadKey, item) => {
        log.push(`passive:${item.id}`);
      },
      onTurn: async (_threadKey, initialBatch) => {
        const first = initialBatch[0]!.item;
        log.push(`turn:${first.id}`);
        if (first.id === "t1-fail") {
          turn1Started.resolve();
          await turn1Release.promise;
          throw new Error("boom");
        }
      },
      onDetachedError: (threadKey, error) => {
        detachedErrors.push({
          threadKey,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });

    coordinator.enqueueDetached("chat-1", {
      id: "t1-fail",
      trigger: true,
      senderId: 10,
    });
    await turn1Started.promise;

    // External lock operation (e.g. admin /clear or reminder) queues behind active turn.
    const adminClear = withThreadLock("chat-1", async () => {
      log.push("admin:clear");
    });

    // Follow-up from another user queues in coordinator.
    coordinator.enqueueDetached("chat-1", {
      id: "t2-ok",
      trigger: true,
      senderId: 20,
    });

    turn1Release.resolve();
    await Promise.all([adminClear, coordinator.drain()]);

    expect(detachedErrors).toEqual([{ threadKey: "chat-1", message: "boom" }]);
    expect(log).toEqual(["turn:t1-fail", "admin:clear", "turn:t2-ok"]);
    expect(coordinator.hasPendingWork()).toBe(false);
  });

  test("ignores handle methods if called after a turn completes", async () => {
    const withThreadLock = createThreadLockRunner();
    let capturedHandle: ThreadTurnHandle<TestWorkItem> | undefined;

    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock,
      classify: (_threadKey, item) =>
        item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" },
      onPassive: () => {},
      onTurn: async (_threadKey, _batch, handle) => {
        capturedHandle = handle;
      },
    });

    await coordinator.enqueue("t1", { id: "s1", trigger: true, senderId: 10 });
    expect(capturedHandle?.takePreLlmBatch()).toEqual([]);
    expect(capturedHandle?.takeSteeringTriggers()).toEqual([]);
  });

  test("handles throwing classify at head and on lookahead without livelock or stalling subsequent items", async () => {
    const withThreadLock = createThreadLockRunner();
    const lockGate = deferred();
    const lockEntered = deferred();
    const turnStarted = deferred();
    const turnRelease = deferred();
    const processed: string[] = [];

    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock,
      classify: (_threadKey, item) => {
        if (item.fail) {
          throw new Error(`classify-boom:${item.id}`);
        }
        return item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" };
      },
      onPassive: (_threadKey, item) => {
        processed.push(`passive:${item.id}`);
      },
      onTurn: async (_threadKey, initialBatch, handle) => {
        const ids = initialBatch.map((e) => e.item.id).join(",");
        processed.push(`turn:${ids}`);
        if (initialBatch[0]?.item.id === "s1") {
          turnStarted.resolve();
          await turnRelease.promise;
          // Phase 2 & Phase 3 lookahead encounter bad-lookahead and treat it as a barrier.
          expect(handle.takePreLlmBatch()).toEqual([]);
          expect(handle.takeSteeringTriggers()).toEqual([]);
        }
      },
    });

    const lockHold = withThreadLock("t1", async () => {
      lockEntered.resolve();
      await lockGate.promise;
    });
    await lockEntered.promise;

    // Head throws during classify, followed by valid turn s1, a throwing lookahead item,
    // and another valid same-author item s2 behind the barrier.
    const pBadHead = coordinator.enqueue("t1", {
      id: "bad-head",
      trigger: false,
      fail: true,
    });
    const pS1 = coordinator.enqueue("t1", {
      id: "s1",
      trigger: true,
      senderId: 10,
    });
    const pBadLook = coordinator.enqueue("t1", {
      id: "bad-look",
      trigger: true,
      senderId: 10,
      fail: true,
    });
    const pS2 = coordinator.enqueue("t1", {
      id: "s2",
      trigger: true,
      senderId: 10,
    });

    lockGate.resolve();
    await lockHold;
    await turnStarted.promise;
    turnRelease.resolve();

    await expect(pBadHead).rejects.toThrow("classify-boom:bad-head");
    await expect(pS1).resolves.toBeUndefined();
    await expect(pBadLook).rejects.toThrow("classify-boom:bad-look");
    await expect(pS2).resolves.toBeUndefined();
    await coordinator.drain();

    expect(processed).toEqual(["turn:s1", "turn:s2"]);
    expect(coordinator.hasPendingWork()).toBe(false);
  });

  test("rejects all pending nodes and stops without livelock when withThreadLock rejects", async () => {
    const detachedErrors: string[] = [];
    const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
      withThreadLock: async () => {
        throw new Error("lock-failed");
      },
      classify: (_threadKey, item) =>
        item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" },
      onPassive: () => {},
      onTurn: async () => {},
      onDetachedError: (_threadKey, error) => {
        detachedErrors.push(
          error instanceof Error ? error.message : String(error),
        );
      },
    });

    const p1 = coordinator.enqueue("t1", {
      id: "m1",
      trigger: true,
      senderId: 10,
    });
    const p2 = coordinator.enqueue("t1", {
      id: "m2",
      trigger: false,
      senderId: 20,
    });
    coordinator.enqueueDetached("t1", {
      id: "m3",
      trigger: true,
      senderId: 10,
    });

    await expect(p1).rejects.toThrow("lock-failed");
    await expect(p2).rejects.toThrow("lock-failed");
    await coordinator.drain();

    expect(detachedErrors).toEqual(["lock-failed"]);
    expect(coordinator.hasPendingWork()).toBe(false);
  });
});
