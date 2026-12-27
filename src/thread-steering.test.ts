import { describe, expect, test } from "bun:test";
import { createThreadLockRunner } from "./bot.ts";
import {
  type BatchEntry,
  ThreadSteeringCoordinator,
  type ThreadSteeringCoordinatorOptions,
  type ThreadTurnHandle,
} from "./thread-steering.ts";

interface TestWorkItem {
  id: string;
  trigger: boolean;
  senderId?: number | undefined;
  fail?: boolean | undefined;
}

const trig = (id: string, senderId?: number, fail?: boolean): TestWorkItem => ({
  id,
  trigger: true,
  senderId,
  fail,
});

const pass = (id: string, senderId?: number, fail?: boolean): TestWorkItem => ({
  id,
  trigger: false,
  senderId,
  fail,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeCoordinator(
  overrides: Partial<ThreadSteeringCoordinatorOptions<TestWorkItem>> = {},
) {
  const withThreadLock = overrides.withThreadLock ?? createThreadLockRunner();
  const coordinator = new ThreadSteeringCoordinator<TestWorkItem>({
    withThreadLock,
    classify: (_threadKey, item) =>
      item.trigger
        ? { kind: "trigger", senderId: item.senderId }
        : { kind: "passive" },
    onPassive: () => {},
    onTurn: async () => {},
    ...overrides,
  });
  return { coordinator, withThreadLock };
}

async function holdLock(
  withThreadLock: ReturnType<typeof createThreadLockRunner>,
  threadKey: string,
) {
  const entered = deferred();
  const gate = deferred();
  const done = withThreadLock(threadKey, async () => {
    entered.resolve();
    await gate.promise;
  });
  await entered.promise;
  return async () => {
    gate.resolve();
    await done;
  };
}

describe("ThreadSteeringCoordinator", () => {
  test("drains leading passives, coalesces same-author triggers with intervening passives in Phase 1, stops before other authors, and keeps trailing passives queued", async () => {
    const events: string[] = [];
    const { coordinator, withThreadLock } = makeCoordinator({
      onPassive: (_tk, item) => {
        events.push(`passive:${item.id}`);
      },
      onTurn: async (_tk, batch) => {
        events.push(
          `turn:[${batch.map((e) => `${e.isTrigger ? "T" : "P"}:${e.item.id}`).join(",")}]`,
        );
      },
    });

    const releaseLock = await holdLock(withThreadLock, "t1");
    const items = [
      pass("lead-p", 2),
      trig("s1", 10),
      pass("mid-p", 20),
      trig("s2", 10),
      pass("trail-p", 20),
      trig("other-t", 20),
      trig("s3-after-other", 10),
    ].map((item) => coordinator.enqueue("t1", item));

    await releaseLock();
    await Promise.all(items);

    expect(events).toEqual([
      "passive:lead-p",
      "turn:[T:s1,P:mid-p,T:s2]",
      "passive:trail-p",
      "turn:[T:other-t]",
      "turn:[T:s3-after-other]",
    ]);
  });

  test("never coalesces or steers anonymous senders (senderId === undefined)", async () => {
    const turns: string[][] = [];
    const { coordinator, withThreadLock } = makeCoordinator({
      onTurn: async (_tk, batch, handle) => {
        expect(handle.activeSenderId).toBeUndefined();
        expect(handle.takePreLlmBatch()).toEqual([]);
        expect(handle.takeSteeringTriggers()).toEqual([]);
        turns.push(batch.map((e) => e.item.id));
      },
    });

    const releaseLock = await holdLock(withThreadLock, "t1");
    const p1 = coordinator.enqueue("t1", trig("anon-1"));
    const p2 = coordinator.enqueue("t1", trig("anon-2"));

    await releaseLock();
    await Promise.all([p1, p2]);
    expect(turns).toEqual([["anon-1"], ["anon-2"]]);
  });

  test("Phase 2 takePreLlmBatch absorbs same-author triggers and intervening passives while settling absorbed items with the turn", async () => {
    const prepStarted = deferred();
    const prepRelease = deferred();
    const absorbed: BatchEntry<TestWorkItem>[] = [];
    const passives: string[] = [];
    let s2Settled = false;

    const { coordinator } = makeCoordinator({
      onPassive: (_tk, item) => {
        passives.push(item.id);
      },
      onTurn: async (_tk, _batch, handle) => {
        prepStarted.resolve();
        await prepRelease.promise;
        absorbed.push(...handle.takePreLlmBatch());
        await Promise.resolve();
        expect(s2Settled).toBe(false);
      },
    });

    const p1 = coordinator.enqueue("t1", trig("s1", 10));
    await prepStarted.promise;

    const pMid = coordinator.enqueue("t1", pass("mid-p", 99));
    const p2 = coordinator.enqueue("t1", trig("s2", 10)).then(() => {
      s2Settled = true;
    });
    const pTrail = coordinator.enqueue("t1", pass("trail-p", 99));

    prepRelease.resolve();
    await Promise.all([p1, pMid, p2, pTrail]);

    expect(
      absorbed.map((e) => `${e.isTrigger ? "T" : "P"}:${e.item.id}`),
    ).toEqual(["P:mid-p", "T:s2"]);
    expect(s2Settled).toBe(true);
    expect(passives).toEqual(["trail-p"]);
  });

  test("Phase 3 takeSteeringTriggers selectively extracts same-author triggers, keeps passives queued until post-turn, and stops before other authors", async () => {
    const turn1Started = deferred();
    const checkSteering = deferred();
    const finishTurn1 = deferred();
    const log: string[] = [];
    let turnNumber = 0;

    const { coordinator } = makeCoordinator({
      onPassive: (_tk, item) => {
        log.push(`passive:${item.id}`);
      },
      onTurn: async (_tk, batch, handle) => {
        const current = ++turnNumber;
        log.push(
          `turn${current}:start:${batch.map((e) => e.item.id).join(",")}`,
        );
        if (current === 1) {
          turn1Started.resolve();
          await checkSteering.promise;
          const steered = handle.takeSteeringTriggers();
          log.push(`turn1:steered:${steered.map((s) => s.id).join(",")}`);
          expect(handle.takeSteeringTriggers()).toEqual([]);
          await finishTurn1.promise;
          log.push("turn1:done");
        }
      },
    });

    const p1 = coordinator.enqueue("t1", trig("alice-1", 10));
    await turn1Started.promise;

    const queued = [
      pass("bob-p", 20),
      trig("alice-2", 10),
      pass("alice-p", 10),
      trig("bob-t", 20),
      trig("alice-3", 10),
    ].map((item) => coordinator.enqueue("t1", item));

    checkSteering.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(["turn1:start:alice-1", "turn1:steered:alice-2"]);

    finishTurn1.resolve();
    await Promise.all([p1, ...queued]);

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
    const turn1Started = deferred();
    const turn1Release = deferred();
    const log: string[] = [];
    const detachedErrors: Array<{ threadKey: string; message: string }> = [];

    const { coordinator, withThreadLock } = makeCoordinator({
      onPassive: (_tk, item) => {
        log.push(`passive:${item.id}`);
      },
      onTurn: async (_tk, batch) => {
        const first = batch[0]!.item;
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

    coordinator.enqueueDetached("chat-1", trig("t1-fail", 10));
    await turn1Started.promise;

    const adminClear = withThreadLock("chat-1", async () => {
      log.push("admin:clear");
    });
    coordinator.enqueueDetached("chat-1", trig("t2-ok", 20));

    turn1Release.resolve();
    await Promise.all([adminClear, coordinator.drain()]);

    expect(detachedErrors).toEqual([{ threadKey: "chat-1", message: "boom" }]);
    expect(log).toEqual(["turn:t1-fail", "admin:clear", "turn:t2-ok"]);
    expect(coordinator.hasPendingWork()).toBe(false);
  });

  test("ignores handle methods if called after a turn completes", async () => {
    let capturedHandle: ThreadTurnHandle<TestWorkItem> | undefined;
    const { coordinator } = makeCoordinator({
      onTurn: async (_tk, _batch, handle) => {
        capturedHandle = handle;
      },
    });

    await coordinator.enqueue("t1", trig("s1", 10));
    expect(capturedHandle?.takePreLlmBatch()).toEqual([]);
    expect(capturedHandle?.takeSteeringTriggers()).toEqual([]);
  });

  test("handles throwing classify at head and on lookahead without livelock or stalling subsequent items", async () => {
    const turnStarted = deferred();
    const turnRelease = deferred();
    const processed: string[] = [];

    const { coordinator, withThreadLock } = makeCoordinator({
      classify: (_tk, item) => {
        if (item.fail) throw new Error(`classify-boom:${item.id}`);
        return item.trigger
          ? { kind: "trigger", senderId: item.senderId }
          : { kind: "passive" };
      },
      onPassive: (_tk, item) => {
        processed.push(`passive:${item.id}`);
      },
      onTurn: async (_tk, batch, handle) => {
        processed.push(`turn:${batch.map((e) => e.item.id).join(",")}`);
        if (batch[0]?.item.id === "s1") {
          turnStarted.resolve();
          await turnRelease.promise;
          expect(handle.takePreLlmBatch()).toEqual([]);
          expect(handle.takeSteeringTriggers()).toEqual([]);
        }
      },
    });

    const releaseLock = await holdLock(withThreadLock, "t1");
    const pBadHead = coordinator.enqueue(
      "t1",
      pass("bad-head", undefined, true),
    );
    const pS1 = coordinator.enqueue("t1", trig("s1", 10));
    const pBadLook = coordinator.enqueue("t1", trig("bad-look", 10, true));
    const pS2 = coordinator.enqueue("t1", trig("s2", 10));

    await releaseLock();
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
    const { coordinator } = makeCoordinator({
      withThreadLock: async () => {
        throw new Error("lock-failed");
      },
      onDetachedError: (_tk, error) => {
        detachedErrors.push(
          error instanceof Error ? error.message : String(error),
        );
      },
    });

    const p1 = coordinator.enqueue("t1", trig("m1", 10));
    const p2 = coordinator.enqueue("t1", pass("m2", 20));
    coordinator.enqueueDetached("t1", trig("m3", 10));

    await expect(p1).rejects.toThrow("lock-failed");
    await expect(p2).rejects.toThrow("lock-failed");
    await coordinator.drain();

    expect(detachedErrors).toEqual(["lock-failed"]);
    expect(coordinator.hasPendingWork()).toBe(false);
  });
});
