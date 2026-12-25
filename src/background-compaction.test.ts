import { describe, expect, test } from "bun:test";
import type { AgentSummarizeRequest } from "./agent.ts";
import { BackgroundCompactionCoordinator } from "./background-compaction.ts";
import { ChatThreadStore } from "./thread-store.ts";

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTaskCollector(): {
  trackTask: (task: Promise<void>) => Promise<void>;
  tasks: Promise<void>[];
  drain: () => Promise<void>;
} {
  const tasks: Promise<void>[] = [];
  return {
    tasks,
    trackTask(task: Promise<void>): Promise<void> {
      const settled = task.catch(() => {});
      tasks.push(settled);
      return task;
    },
    async drain(): Promise<void> {
      while (tasks.length > 0) {
        const batch = tasks.splice(0, tasks.length);
        await Promise.all(batch);
      }
    },
  };
}

function seedSoftOverflow(
  store: ChatThreadStore,
  threadKey: string,
  startMsgId = 1,
): void {
  store.appendEvent({
    threadKey,
    kind: "message",
    role: "user",
    content: `Alice: ${"A".repeat(220)}`,
    telegramMessageId: startMsgId,
  });
  store.appendEvent({
    threadKey,
    kind: "message",
    role: "user",
    content: `Bob: ${"B".repeat(220)}`,
    telegramMessageId: startMsgId + 1,
  });
}

describe("BackgroundCompactionCoordinator", () => {
  test("skips scheduling when below soft threshold and compacts asynchronously when at soft threshold", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 120,
      maxSummaryChars: 100,
    });
    const collector = createTaskCollector();
    const calls: AgentSummarizeRequest[] = [];
    const gate = createDeferred<string>();

    const coordinator = new BackgroundCompactionCoordinator({
      store,
      summarizer: {
        async summarize(req) {
          calls.push(req);
          return gate.promise;
        },
      },
      trackTask: collector.trackTask,
      thresholdRatio: 0.8,
    });

    try {
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: short message",
        telegramMessageId: 1,
      });

      expect(coordinator.schedule("-1001")).toBe(false);
      expect(collector.tasks).toHaveLength(0);
      expect(calls).toHaveLength(0);

      // Push above 80% (400) while remaining below 100% (500).
      seedSoftOverflow(store, "-1001", 2);
      expect(store.planCompaction("-1001")).toBeNull();
      expect(coordinator.schedule("-1001")).toBe(true);
      expect(collector.tasks).toHaveLength(1);
      expect(calls).toHaveLength(1);
      expect(store.getThreadEpoch("-1001")).toBe(1);

      gate.resolve("- Background summary");
      await collector.drain();

      expect(store.getThreadEpoch("-1001")).toBe(2);
      expect(store.getPromptSnapshot("-1001").messages[0]?.content).toContain(
        "- Background summary",
      );
    } finally {
      store.close();
    }
  });

  test("coalesces duplicate schedule calls while in flight and re-runs once when dirty", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 120,
      maxSummaryChars: 100,
    });
    const collector = createTaskCollector();
    const gates = [createDeferred<string>(), createDeferred<string>()];
    const secondStarted = createDeferred<void>();
    let summarizeCalls = 0;

    const coordinator = new BackgroundCompactionCoordinator({
      store,
      summarizer: {
        async summarize() {
          const gate = gates[summarizeCalls];
          summarizeCalls += 1;
          if (summarizeCalls === 2) {
            secondStarted.resolve();
          }
          return gate ? gate.promise : "- Extra summary";
        },
      },
      trackTask: collector.trackTask,
      thresholdRatio: 0.8,
    });

    try {
      seedSoftOverflow(store, "-1001", 1);
      expect(coordinator.schedule("-1001")).toBe(true);
      expect(summarizeCalls).toBe(1);

      // Multiple overlapping schedules coalesce into a single dirty re-check.
      expect(coordinator.schedule("-1001")).toBe(false);
      expect(coordinator.schedule("-1001")).toBe(false);
      expect(collector.tasks).toHaveLength(1);
      expect(summarizeCalls).toBe(1);

      // Add more messages so the dirty re-check triggers a second compaction pass.
      seedSoftOverflow(store, "-1001", 10);

      gates[0]!.resolve("- First pass");
      await secondStarted.promise;
      expect(summarizeCalls).toBe(2);

      gates[1]!.resolve("- Second pass");
      await collector.drain();

      expect(summarizeCalls).toBe(2);
      expect(store.getThreadEpoch("-1001")).toBe(3);
    } finally {
      store.close();
    }
  });

  test("retries once on conflict and stops cleanly when thread is cleared or already compacted", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 120,
      maxSummaryChars: 100,
    });
    const collector = createTaskCollector();
    let summarizeCalls = 0;

    const coordinator = new BackgroundCompactionCoordinator({
      store,
      summarizer: {
        async summarize() {
          summarizeCalls += 1;
          if (summarizeCalls === 1) {
            // Simulate concurrent clearThread advancing epoch while summarizing.
            store.clearThread("-1001");
            return "- Stale summary";
          }
          return "- Should not run after clear";
        },
      },
      trackTask: collector.trackTask,
      thresholdRatio: 0.8,
    });

    try {
      seedSoftOverflow(store, "-1001", 1);
      expect(coordinator.schedule("-1001")).toBe(true);
      await collector.drain();

      // First run got conflict -> retry called compactThreadIfNeeded -> within-budget (no summarize).
      expect(summarizeCalls).toBe(1);
      expect(store.getThreadEpoch("-1001")).toBe(2);
      expect(store.getPromptSnapshot("-1001").messages).toEqual([]);
    } finally {
      store.close();
    }

    // Repeated conflicts without dirty flag stop after at most 1 retry (2 total summarize calls).
    const conflictStore = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 120,
      maxSummaryChars: 100,
    });
    const conflictCollector = createTaskCollector();
    let conflictSummarizeCalls = 0;
    const conflictCoordinator = new BackgroundCompactionCoordinator({
      store: conflictStore,
      summarizer: {
        async summarize() {
          conflictSummarizeCalls += 1;
          // Force epoch bump every time so commitCompaction returns conflict.
          const snap = conflictStore.getPromptSnapshot("-1002");
          const detail = conflictStore.getThreadDetail("-1002")!;
          const firstSeq = detail.recentEvents[0]!.seq;
          conflictStore.commitCompaction({
            threadKey: "-1002",
            expectedEpoch: snap.epoch,
            expectedStartSeq: detail.startSeq,
            nextStartSeq: firstSeq,
            supersedeIds: [],
            insertSummaries: [],
          });
          return "- Conflicting summary";
        },
      },
      trackTask: conflictCollector.trackTask,
      thresholdRatio: 0.8,
    });

    try {
      seedSoftOverflow(conflictStore, "-1002", 1);
      expect(conflictCoordinator.schedule("-1002")).toBe(true);
      await conflictCollector.drain();
      expect(conflictSummarizeCalls).toBe(2);
    } finally {
      conflictStore.close();
    }
  });

  test("applies bounded exponential backoff on errors and empty summaries, and resets on recordSuccess", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 120,
      maxSummaryChars: 100,
    });
    const collector = createTaskCollector();
    const errors: unknown[] = [];
    let now = 1_000;
    let mode: "throw" | "empty" | "ok" = "throw";
    let summarizeCalls = 0;
    const firstGate = createDeferred<string>();

    const coordinator = new BackgroundCompactionCoordinator({
      store,
      summarizer: {
        async summarize() {
          summarizeCalls += 1;
          if (summarizeCalls === 1) {
            return firstGate.promise;
          }
          if (mode === "throw") {
            throw new Error("summarizer down");
          }
          if (mode === "empty") {
            return "   ";
          }
          return "- Recovered summary";
        },
      },
      trackTask: collector.trackTask,
      thresholdRatio: 0.8,
      nowMs: () => now,
      baseBackoffMs: 10_000,
      maxBackoffMs: 25_000,
      onError: (_threadKey, error) => {
        errors.push(error);
      },
    });

    try {
      seedSoftOverflow(store, "-1001", 1);

      // First failure while dirty is set must NOT immediately loop/retry.
      expect(coordinator.schedule("-1001")).toBe(true);
      expect(coordinator.schedule("-1001")).toBe(false);
      firstGate.reject(new Error("initial boom"));
      await collector.drain();

      expect(summarizeCalls).toBe(1);
      expect(errors).toHaveLength(1);

      // Backoff is 10s (retryAfterMs = 11_000).
      now = 10_999;
      expect(coordinator.schedule("-1001")).toBe(false);
      expect(summarizeCalls).toBe(1);

      // At 11_000, retry runs and fails with empty-summary (no onError).
      // Backoff escalates to 20s (retryAfterMs = 31_000).
      now = 11_000;
      mode = "empty";
      expect(coordinator.schedule("-1001")).toBe(true);
      await collector.drain();
      expect(summarizeCalls).toBe(2);
      expect(errors).toHaveLength(1);

      now = 30_999;
      expect(coordinator.schedule("-1001")).toBe(false);

      // At 31_000, 3rd failure caps backoff at maxBackoffMs (25s -> 56_000).
      now = 31_000;
      mode = "throw";
      expect(coordinator.schedule("-1001")).toBe(true);
      await collector.drain();
      expect(summarizeCalls).toBe(3);
      expect(errors).toHaveLength(2);

      now = 55_999;
      expect(coordinator.schedule("-1001")).toBe(false);

      // recordFailure extends backoff; recordSuccess clears it immediately.
      coordinator.recordFailure("-1001");
      now = 60_000;
      expect(coordinator.schedule("-1001")).toBe(false);

      coordinator.recordSuccess("-1001");
      mode = "ok";
      expect(coordinator.schedule("-1001")).toBe(true);
      await collector.drain();

      expect(summarizeCalls).toBe(4);
      expect(store.getThreadEpoch("-1001")).toBe(2);
      expect(store.getPromptSnapshot("-1001").messages[0]?.content).toContain(
        "- Recovered summary",
      );
    } finally {
      store.close();
    }
  });

  test("bounds compaction and dirty/conflict retries to upToSeq so newer unanswered events are never evicted", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 120,
      maxSummaryChars: 100,
    });
    const collector = createTaskCollector();
    const gates = [createDeferred<string>(), createDeferred<string>()];
    let summarizeCalls = 0;

    const coordinator = new BackgroundCompactionCoordinator({
      store,
      summarizer: {
        async summarize() {
          const gate = gates[summarizeCalls];
          summarizeCalls += 1;
          return gate ? gate.promise : "- Extra";
        },
      },
      trackTask: collector.trackTask,
      thresholdRatio: 0.8,
    });

    try {
      // Completed Turn 1 events (seqs 1, 2, 3) cross the 80% soft threshold (400).
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Alice: ${"A".repeat(220)}`,
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Bob: ${"B".repeat(220)}`,
        telegramMessageId: 2,
      });
      const assistant1 = store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "Turn 1 reply",
        telegramMessageId: 3,
      });
      expect(assistant1.seq).not.toBeNull();

      expect(coordinator.schedule("-1001", assistant1.seq!)).toBe(true);
      expect(summarizeCalls).toBe(1);

      // In-progress Turn 2 appends a multi-event trigger batch (seqs > assistant1.seq).
      const turn2a = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Cara: ${"C".repeat(220)}`,
        telegramMessageId: 4,
      });
      const turn2b = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Cara: ${"D".repeat(220)}`,
        telegramMessageId: 5,
      });

      // Dirty re-schedule WITHOUT advancing upToSeq (same assistant1.seq) must still
      // never evict Turn 2's unanswered trigger events.
      expect(coordinator.schedule("-1001", assistant1.seq!)).toBe(false);

      gates[0]!.resolve("- Turn 1 summary");
      await collector.drain();

      const snapAfter = store.getPromptSnapshot("-1001");
      const detailAfter = store.getThreadDetail("-1001")!;
      expect(detailAfter.startSeq).toBeLessThanOrEqual(assistant1.seq!);
      expect(turn2a.seq!).toBeGreaterThan(assistant1.seq!);
      expect(turn2b.seq!).toBeGreaterThan(assistant1.seq!);
      const joined = snapAfter.messages.map((m) => m.content).join("\n");
      expect(joined).toContain("Turn 1 reply");
      expect(joined).toContain("C".repeat(220));
      expect(joined).toContain("D".repeat(220));
      // Dirty re-check stayed within budget up to assistant1.seq so no extra summarize ran.
      expect(summarizeCalls).toBe(1);

      // Advancing targetSeq to a new completed assistant reply allows dirty re-run to compact up to it.
      const assistant2 = store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "Turn 2 reply",
        telegramMessageId: 6,
      });
      expect(coordinator.schedule("-1001", assistant2.seq!)).toBe(true);
      expect(summarizeCalls).toBe(2);
      // Turn 3 unanswered trigger appended while pass 2 is in flight must survive.
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Dan: unanswered turn 3",
        telegramMessageId: 7,
      });
      gates[1]!.resolve("- Turn 2 summary");
      await collector.drain();

      const finalJoined = store
        .getPromptSnapshot("-1001")
        .messages.map((m) => m.content)
        .join("\n");
      expect(finalJoined).toContain("Dan: unanswered turn 3");
      expect(store.getThreadDetail("-1001")!.startSeq).toBeLessThanOrEqual(
        assistant2.seq!,
      );
    } finally {
      store.close();
    }
  });

  test("schedules post-reply compaction for 110-190% moderate overflow that bypasses 200% emergency threshold", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 120,
      maxSummaryChars: 100,
    });
    const collector = createTaskCollector();
    let summarizeCalls = 0;

    const coordinator = new BackgroundCompactionCoordinator({
      store,
      summarizer: {
        async summarize() {
          summarizeCalls += 1;
          return "- Moderate overflow compacted in background";
        },
      },
      trackTask: collector.trackTask,
      thresholdRatio: 0.8,
    });

    try {
      // Seed ~750 chars (150% of 500): above 100%, strictly below 200% emergency ceiling.
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Alice: ${"A".repeat(360)}`,
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Bob: ${"B".repeat(360)}`,
        telegramMessageId: 2,
      });
      const assistant = store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "Bot reply",
        telegramMessageId: 3,
      });

      expect(store.planCompaction("-1001", { thresholdRatio: 2 })).toBeNull();
      expect(coordinator.schedule("-1001", assistant.seq!)).toBe(true);
      await collector.drain();

      // Evicted ~730 chars chunks into 2 <=500-char episodes in a single compaction pass (epoch 2).
      expect(summarizeCalls).toBe(2);
      expect(store.getThreadEpoch("-1001")).toBe(2);
      expect(store.planCompaction("-1001", { thresholdRatio: 0.8 })).toBeNull();
    } finally {
      store.close();
    }
  });
});
