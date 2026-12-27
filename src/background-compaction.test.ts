import { describe, expect, test } from "bun:test";
import type { AgentSummarizeRequest } from "./agent.ts";
import {
  BackgroundCompactionCoordinator,
  type BackgroundCompactionCoordinatorOptions,
} from "./background-compaction.ts";
import { ChatThreadStore } from "./thread-store.ts";

const T1 = "-1001";
const T2 = "-1002";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTaskCollector() {
  const tasks: Promise<void>[] = [];
  return {
    tasks,
    trackTask(task: Promise<void>): Promise<void> {
      tasks.push(task.catch(() => {}));
      return task;
    },
    async drain(): Promise<void> {
      while (tasks.length > 0) {
        await Promise.all(tasks.splice(0, tasks.length));
      }
    },
  };
}

function addMsg(
  store: ChatThreadStore,
  content: string,
  telegramMessageId: number,
  role: "user" | "assistant" = "user",
  threadKey = T1,
) {
  return store.appendEvent({
    threadKey,
    kind: role === "assistant" ? "assistant" : "message",
    role,
    content,
    telegramMessageId,
  });
}

function seedSoftOverflow(
  store: ChatThreadStore,
  threadKey = T1,
  startMsgId = 1,
): void {
  addMsg(store, `Alice: ${"A".repeat(220)}`, startMsgId, "user", threadKey);
  addMsg(store, `Bob: ${"B".repeat(220)}`, startMsgId + 1, "user", threadKey);
}

async function withCoordinator(
  summarize: (
    req: AgentSummarizeRequest,
    store: ChatThreadStore,
  ) => Promise<string> | string,
  extra: Partial<
    Omit<
      BackgroundCompactionCoordinatorOptions,
      "store" | "summarizer" | "trackTask"
    >
  >,
  fn: (ctx: {
    store: ChatThreadStore;
    collector: ReturnType<typeof createTaskCollector>;
    coordinator: BackgroundCompactionCoordinator;
  }) => Promise<void>,
): Promise<void> {
  const store = new ChatThreadStore(":memory:", {
    maxContextChars: 500,
    retainContextChars: 120,
    maxSummaryChars: 100,
  });
  const collector = createTaskCollector();
  const coordinator = new BackgroundCompactionCoordinator({
    store,
    summarizer: {
      async summarize(req) {
        return summarize(req, store);
      },
    },
    trackTask: collector.trackTask,
    thresholdRatio: 0.8,
    ...extra,
  });
  try {
    await fn({ store, collector, coordinator });
  } finally {
    store.close();
  }
}

describe("BackgroundCompactionCoordinator", () => {
  test("skips scheduling when below soft threshold and compacts asynchronously when at soft threshold", async () => {
    const calls: AgentSummarizeRequest[] = [];
    const gate = createDeferred<string>();

    await withCoordinator(
      (req) => {
        calls.push(req);
        return gate.promise;
      },
      {},
      async ({ store, collector, coordinator }) => {
        addMsg(store, "Alice: short message", 1);
        expect(coordinator.schedule(T1)).toBe(false);
        expect(collector.tasks).toHaveLength(0);
        expect(calls).toHaveLength(0);

        // Push above 80% (400) while remaining below 100% (500).
        seedSoftOverflow(store, T1, 2);
        expect(store.planCompaction(T1)).toBeNull();
        expect(coordinator.schedule(T1)).toBe(true);
        expect(collector.tasks).toHaveLength(1);
        expect(calls).toHaveLength(1);
        expect(store.getThreadEpoch(T1)).toBe(1);

        gate.resolve("- Background summary");
        await collector.drain();

        expect(store.getThreadEpoch(T1)).toBe(2);
        expect(store.getPromptSnapshot(T1).messages[0]?.content).toContain(
          "- Background summary",
        );
      },
    );
  });

  test("coalesces duplicate schedule calls while in flight and re-runs once when dirty", async () => {
    const gates = [createDeferred<string>(), createDeferred<string>()];
    const secondStarted = createDeferred<void>();
    let summarizeCalls = 0;

    await withCoordinator(
      () => {
        const gate = gates[summarizeCalls];
        summarizeCalls += 1;
        if (summarizeCalls === 2) {
          secondStarted.resolve();
        }
        return gate ? gate.promise : "- Extra summary";
      },
      {},
      async ({ store, collector, coordinator }) => {
        seedSoftOverflow(store, T1, 1);
        expect(coordinator.schedule(T1)).toBe(true);
        expect(summarizeCalls).toBe(1);

        // Multiple overlapping schedules coalesce into a single dirty re-check.
        expect(coordinator.schedule(T1)).toBe(false);
        expect(coordinator.schedule(T1)).toBe(false);
        expect(collector.tasks).toHaveLength(1);
        expect(summarizeCalls).toBe(1);

        seedSoftOverflow(store, T1, 10);
        gates[0]!.resolve("- First pass");
        await secondStarted.promise;
        expect(summarizeCalls).toBe(2);

        gates[1]!.resolve("- Second pass");
        await collector.drain();

        expect(summarizeCalls).toBe(2);
        expect(store.getThreadEpoch(T1)).toBe(3);
      },
    );
  });

  test("retries once on conflict and stops cleanly when thread is cleared or already compacted", async () => {
    let summarizeCalls = 0;
    await withCoordinator(
      (_req, store) => {
        summarizeCalls += 1;
        if (summarizeCalls === 1) {
          store.clearThread(T1);
          return "- Stale summary";
        }
        return "- Should not run after clear";
      },
      {},
      async ({ store, collector, coordinator }) => {
        seedSoftOverflow(store, T1, 1);
        expect(coordinator.schedule(T1)).toBe(true);
        await collector.drain();

        expect(summarizeCalls).toBe(1);
        expect(store.getThreadEpoch(T1)).toBe(2);
        expect(store.getPromptSnapshot(T1).messages).toEqual([]);
      },
    );

    // Repeated conflicts without dirty flag stop after at most 1 retry (2 total summarize calls).
    let conflictSummarizeCalls = 0;
    await withCoordinator(
      (_req, store) => {
        conflictSummarizeCalls += 1;
        const snap = store.getPromptSnapshot(T2);
        const detail = store.getThreadDetail(T2)!;
        store.commitCompaction({
          threadKey: T2,
          expectedEpoch: snap.epoch,
          expectedStartSeq: detail.startSeq,
          nextStartSeq: detail.recentEvents[0]!.seq,
          supersedeIds: [],
          insertSummaries: [],
        });
        return "- Conflicting summary";
      },
      {},
      async ({ store, collector, coordinator }) => {
        seedSoftOverflow(store, T2, 1);
        expect(coordinator.schedule(T2)).toBe(true);
        await collector.drain();
        expect(conflictSummarizeCalls).toBe(2);
      },
    );
  });

  test("applies bounded exponential backoff on errors and empty summaries, and resets on recordSuccess", async () => {
    const errors: unknown[] = [];
    let now = 1_000;
    let mode: "throw" | "empty" | "ok" = "throw";
    let summarizeCalls = 0;
    const firstGate = createDeferred<string>();

    await withCoordinator(
      () => {
        summarizeCalls += 1;
        if (summarizeCalls === 1) {
          return firstGate.promise;
        }
        if (mode === "throw") {
          throw new Error("summarizer down");
        }
        return mode === "empty" ? "   " : "- Recovered summary";
      },
      {
        nowMs: () => now,
        baseBackoffMs: 10_000,
        maxBackoffMs: 25_000,
        onError: (_threadKey, error) => {
          errors.push(error);
        },
      },
      async ({ store, collector, coordinator }) => {
        seedSoftOverflow(store, T1, 1);

        // First failure while dirty is set must NOT immediately loop/retry.
        expect(coordinator.schedule(T1)).toBe(true);
        expect(coordinator.schedule(T1)).toBe(false);
        firstGate.reject(new Error("initial boom"));
        await collector.drain();
        expect(summarizeCalls).toBe(1);
        expect(errors).toHaveLength(1);

        // Backoff is 10s (retryAfterMs = 11_000).
        now = 10_999;
        expect(coordinator.schedule(T1)).toBe(false);
        expect(summarizeCalls).toBe(1);

        // At 11_000, empty-summary escalates backoff to 20s (retryAfterMs = 31_000) without onError.
        now = 11_000;
        mode = "empty";
        expect(coordinator.schedule(T1)).toBe(true);
        await collector.drain();
        expect(summarizeCalls).toBe(2);
        expect(errors).toHaveLength(1);

        now = 30_999;
        expect(coordinator.schedule(T1)).toBe(false);

        // At 31_000, 3rd failure caps backoff at maxBackoffMs (25s -> 56_000).
        now = 31_000;
        mode = "throw";
        expect(coordinator.schedule(T1)).toBe(true);
        await collector.drain();
        expect(summarizeCalls).toBe(3);
        expect(errors).toHaveLength(2);

        now = 55_999;
        expect(coordinator.schedule(T1)).toBe(false);

        // recordFailure extends backoff; recordSuccess clears it immediately.
        coordinator.recordFailure(T1);
        now = 60_000;
        expect(coordinator.schedule(T1)).toBe(false);

        coordinator.recordSuccess(T1);
        mode = "ok";
        expect(coordinator.schedule(T1)).toBe(true);
        await collector.drain();

        expect(summarizeCalls).toBe(4);
        expect(store.getThreadEpoch(T1)).toBe(2);
        expect(store.getPromptSnapshot(T1).messages[0]?.content).toContain(
          "- Recovered summary",
        );
      },
    );
  });

  test("bounds compaction and dirty/conflict retries to upToSeq so newer unanswered events are never evicted", async () => {
    const gates = [createDeferred<string>(), createDeferred<string>()];
    let summarizeCalls = 0;

    await withCoordinator(
      () => {
        const gate = gates[summarizeCalls];
        summarizeCalls += 1;
        return gate ? gate.promise : "- Extra";
      },
      {},
      async ({ store, collector, coordinator }) => {
        seedSoftOverflow(store, T1, 1);
        const assistant1 = addMsg(store, "Turn 1 reply", 3, "assistant");
        expect(assistant1.seq).not.toBeNull();

        expect(coordinator.schedule(T1, assistant1.seq!)).toBe(true);
        expect(summarizeCalls).toBe(1);

        // In-progress Turn 2 appends a multi-event trigger batch (seqs > assistant1.seq).
        const turn2a = addMsg(store, `Cara: ${"C".repeat(220)}`, 4);
        const turn2b = addMsg(store, `Cara: ${"D".repeat(220)}`, 5);

        // Dirty re-schedule WITHOUT advancing upToSeq must never evict Turn 2's unanswered events.
        expect(coordinator.schedule(T1, assistant1.seq!)).toBe(false);

        gates[0]!.resolve("- Turn 1 summary");
        await collector.drain();

        const joined = store
          .getPromptSnapshot(T1)
          .messages.map((m) => m.content)
          .join("\n");
        expect(store.getThreadDetail(T1)!.startSeq).toBeLessThanOrEqual(
          assistant1.seq!,
        );
        expect(turn2a.seq!).toBeGreaterThan(assistant1.seq!);
        expect(turn2b.seq!).toBeGreaterThan(assistant1.seq!);
        expect(joined).toContain("Turn 1 reply");
        expect(joined).toContain("C".repeat(220));
        expect(joined).toContain("D".repeat(220));
        expect(summarizeCalls).toBe(1);

        // Advancing targetSeq to a new completed assistant reply allows pass 2 to compact up to it.
        const assistant2 = addMsg(store, "Turn 2 reply", 6, "assistant");
        expect(coordinator.schedule(T1, assistant2.seq!)).toBe(true);
        expect(summarizeCalls).toBe(2);
        addMsg(store, "Dan: unanswered turn 3", 7);
        gates[1]!.resolve("- Turn 2 summary");
        await collector.drain();

        const finalJoined = store
          .getPromptSnapshot(T1)
          .messages.map((m) => m.content)
          .join("\n");
        expect(finalJoined).toContain("Dan: unanswered turn 3");
        expect(store.getThreadDetail(T1)!.startSeq).toBeLessThanOrEqual(
          assistant2.seq!,
        );
      },
    );
  });

  test("schedules post-reply compaction for 110-190% moderate overflow that bypasses 200% emergency threshold", async () => {
    let summarizeCalls = 0;

    await withCoordinator(
      () => {
        summarizeCalls += 1;
        return "- Moderate overflow compacted in background";
      },
      {},
      async ({ store, collector, coordinator }) => {
        // Seed ~750 chars (150% of 500): above 100%, strictly below 200% emergency ceiling.
        addMsg(store, `Alice: ${"A".repeat(360)}`, 1);
        addMsg(store, `Bob: ${"B".repeat(360)}`, 2);
        const assistant = addMsg(store, "Bot reply", 3, "assistant");

        expect(store.planCompaction(T1, { thresholdRatio: 2 })).toBeNull();
        expect(coordinator.schedule(T1, assistant.seq!)).toBe(true);
        await collector.drain();

        expect(summarizeCalls).toBe(2);
        expect(store.getThreadEpoch(T1)).toBe(2);
        expect(store.planCompaction(T1, { thresholdRatio: 0.8 })).toBeNull();
      },
    );
  });
});
