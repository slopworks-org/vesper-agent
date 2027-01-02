import { describe, expect, test } from "bun:test";
import type { AgentSummarizeRequest } from "./agent.ts";
import {
  type CompactThreadOptions,
  compactThreadIfNeeded,
  type ContextSummarizer,
  DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO,
} from "./compaction.ts";
import { ChatThreadStore, type CompactionCommit } from "./thread-store.ts";

type StoreOptions = ConstructorParameters<typeof ChatThreadStore>[1];
type SummaryInsert = CompactionCommit["insertSummaries"][number];

const T1 = "-1001";
const T2 = "-1002";
const T3 = "-1003";

async function withStore(
  options: StoreOptions,
  fn: (store: ChatThreadStore) => Promise<void> | void,
): Promise<void> {
  const store = new ChatThreadStore(":memory:", options);
  try {
    await fn(store);
  } finally {
    store.close();
  }
}

function addMsg(
  store: ChatThreadStore,
  content: string,
  telegramMessageId: number,
  threadKey = T1,
  role: "user" | "assistant" = "user",
) {
  return store.appendEvent({
    threadKey,
    kind: role === "assistant" ? "assistant" : "message",
    role,
    content,
    telegramMessageId,
  });
}

function addImage(store: ChatThreadStore, threadKey: string, msgId: number) {
  store.appendEvent({
    threadKey,
    kind: "message",
    role: "user",
    content: `img ${msgId}`,
    telegramMessageId: msgId,
    attachments: [
      { kind: "photo", fileId: `f-${msgId}`, fileUniqueId: `u-${msgId}` },
    ],
  });
}

function seedSummaries(
  store: ChatThreadStore,
  threadKey: string,
  expectedStartSeq: number,
  nextStartSeq: number,
  insertSummaries: SummaryInsert[],
) {
  store.commitCompaction({
    threadKey,
    expectedEpoch: 1,
    expectedStartSeq,
    nextStartSeq,
    supersedeIds: [],
    insertSummaries,
  });
}

const mkSummarizer = (
  fn: (req: AgentSummarizeRequest) => Promise<string> | string,
): ContextSummarizer => ({
  async summarize(req) {
    return fn(req);
  },
});

const neverSummarize = (msg = "Should not summarize"): ContextSummarizer =>
  mkSummarizer(() => {
    throw new Error(msg);
  });

const constSummarize = (reply: string): ContextSummarizer =>
  mkSummarizer(() => reply);

async function expectWithinBudgetFollowUp(
  store: ChatThreadStore,
  threadKey = T1,
  options?: CompactThreadOptions,
) {
  expect(
    await compactThreadIfNeeded(
      store,
      neverSummarize("Should not re-compact immediately"),
      threadKey,
      options,
    ),
  ).toEqual({ compacted: false, reason: "within-budget" });
}

describe("compactThreadIfNeeded", () => {
  test("returns within-budget no-op without calling summarizer when under maxContextChars", async () => {
    await withStore(
      { maxContextChars: 500, retainContextChars: 250, maxSummaryChars: 125 },
      async (store) => {
        const calls: AgentSummarizeRequest[] = [];
        addMsg(store, "Alice: Hello", 1);

        const result = await compactThreadIfNeeded(
          store,
          mkSummarizer((req) => {
            calls.push(req);
            return "unused";
          }),
          T1,
        );

        expect(result).toEqual({ compacted: false, reason: "within-budget" });
        expect(calls).toEqual([]);
        expect(store.getPromptSnapshot(T1).epoch).toBe(1);
      },
    );
  });

  test("first compaction summarizes evicted raw batch into Tier 1 episode and retains raw tail", async () => {
    await withStore(
      {
        maxContextChars: 400,
        retainContextChars: 120,
        maxSummaryChars: 160,
        maxRecentSummaries: 4,
      },
      async (store) => {
        const calls: AgentSummarizeRequest[] = [];
        addMsg(store, `Alice: ${"A".repeat(160)}`, 1);
        addMsg(store, `Bot reply ${"B".repeat(160)}`, 2, T1, "assistant");
        addMsg(store, `Bob: ${"C".repeat(90)}`, 3);

        const result = await compactThreadIfNeeded(
          store,
          mkSummarizer((req) => {
            calls.push(req);
            return "- Alice shared A, Assistant replied with B.";
          }),
          T1,
        );

        expect(result).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 2,
        });
        expect(calls).toEqual([
          {
            mode: "episode",
            threadKey: T1,
            content: `Alice: ${"A".repeat(160)}\nAssistant: Bot reply ${"B".repeat(160)}`,
            targetChars: 40,
          },
        ]);

        const snap = store.getPromptSnapshot(T1);
        expect(snap.epoch).toBe(2);
        expect(snap.messages).toEqual([
          {
            role: "user",
            content: [
              "[Conversation memory — earlier messages compacted for context]",
              "[Recent episodes (oldest to newest)]",
              "(Episode 1)",
              "- Alice shared A, Assistant replied…",
              "[End of conversation memory]",
              "",
              `Bob: ${"C".repeat(90)}`,
            ].join("\n"),
          },
        ]);

        // Subsequent check is within budget (hard clamping prevented infinite loop!)
        await expectWithinBudgetFollowUp(store);
      },
    );
  });

  test("chunks large bursts into sequential Tier 1 episodes and truncates oversized single events only for summarizer input", async () => {
    await withStore(
      {
        maxContextChars: 500,
        retainContextChars: 80,
        maxSummaryChars: 240,
        maxRecentSummaries: 4,
      },
      async (store) => {
        const calls: AgentSummarizeRequest[] = [];
        addMsg(store, `Alice: ${"X".repeat(180)}`, 1);
        addMsg(store, `Bob: ${"Y".repeat(70)}`, 2);
        addMsg(store, `Cara: ${"Z".repeat(70)}`, 3);
        addMsg(store, `Dan: ${"W".repeat(200)}`, 4);
        addMsg(store, "Eve: recent tail", 5);

        const result = await compactThreadIfNeeded(
          store,
          mkSummarizer((req) => {
            calls.push(req);
            return `- Chunk ${calls.length}`;
          }),
          T1,
          { maxChunkChars: 160 },
        );

        expect(result).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 2,
        });
        // Oversized events 1 & 4 truncated to <= 160 chars; events 2 & 3 fit together (152 <= 160).
        expect(calls).toHaveLength(3);
        for (const call of calls) {
          expect(call.mode).toBe("episode");
          expect(call.content.length).toBeLessThanOrEqual(160);
        }
        expect(calls[0]!.content.endsWith("... [truncated]")).toBe(true);
        expect(calls[1]!.content).toBe(
          `Bob: ${"Y".repeat(70)}\nCara: ${"Z".repeat(70)}`,
        );
        expect(calls[2]!.content.endsWith("... [truncated]")).toBe(true);

        const content = store.getPromptSnapshot(T1).messages[0]!.content;
        expect(content).toContain("(Episode 1)\n- Chunk 1");
        expect(content).toContain("(Episode 2)\n- Chunk 2");
        expect(content).toContain("(Episode 3)\n- Chunk 3");
        expect(content).toContain("Eve: recent tail");
      },
    );
  });

  test("progressively folds oldest Tier 1 episodes and prior Tier 2 archive while keeping newest Tier 1 detailed", async () => {
    await withStore(
      {
        maxContextChars: 1_000,
        retainContextChars: 200,
        maxSummaryChars: 240,
        maxRecentSummaries: 2,
      },
      async (store) => {
        const calls: AgentSummarizeRequest[] = [];
        const e1 = addMsg(store, "Alice: Old 1", 1);
        const e2 = addMsg(store, "Bob: Old 2", 2);
        const e3 = addMsg(store, `Cara: ${"C".repeat(850)}`, 3);
        addMsg(store, "Dan: Latest message", 4);

        seedSummaries(store, T1, e1.seq!, e3.seq!, [
          {
            tier: 1,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "- Episode one detail",
          },
          {
            tier: 1,
            seqFrom: e2.seq!,
            seqTo: e2.seq!,
            content: "- Episode two detail",
          },
        ]);

        // Creating Episode 3 puts active episodes at 3 > maxRecentSummaries (2): folds Ep 1 into Archive.
        const result1 = await compactThreadIfNeeded(
          store,
          mkSummarizer((req) => {
            calls.push(req);
            return req.mode === "episode"
              ? "- Episode three detail"
              : "- Archive of episode one";
          }),
          T1,
        );

        expect(result1).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 3,
        });
        expect(calls.map((c) => c.mode)).toEqual(["episode", "archive"]);
        expect(calls[1]!.content).toBe("(Episode 1)\n- Episode one detail");

        const content1 = store.getPromptSnapshot(T1).messages[0]!.content;
        expect(content1).toContain(
          "[Earlier background]\n- Archive of episode one",
        );
        expect(content1).toContain("(Episode 1)\n- Episode two detail");
        expect(content1).toContain("(Episode 2)\n- Episode three detail");
        expect(content1).not.toContain("- Episode one detail");

        // Trigger another compaction to verify existing Tier 2 archive is folded with oldest Tier 1 (Ep 2).
        calls.length = 0;
        addMsg(store, `Eve: ${"E".repeat(850)}`, 5);
        addMsg(store, "Frank: Follow-up", 6);

        const result2 = await compactThreadIfNeeded(
          store,
          mkSummarizer((req) => {
            calls.push(req);
            return req.mode === "episode"
              ? "- Episode four detail"
              : "- Updated archive through episode two";
          }),
          T1,
        );
        expect(result2).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 4,
        });
        expect(calls.map((c) => c.mode)).toEqual(["episode", "archive"]);
        expect(calls[1]!.content).toBe(
          [
            "[Previous earlier background]",
            "- Archive of episode one",
            "",
            "(Episode 1)",
            "- Episode two detail",
          ].join("\n"),
        );

        const content2 = store.getPromptSnapshot(T1).messages[0]!.content;
        expect(content2).toContain(
          "[Earlier background]\n- Updated archive through episode two",
        );
        expect(content2).toContain("(Episode 1)\n- Episode three detail");
        expect(content2).toContain("(Episode 2)\n- Episode four detail");
        expect(content2).not.toContain("- Episode two detail");
      },
    );
  });

  test("falls back to folding all episodes into Tier 2 when even 1 remaining episode cannot fit beside archive", async () => {
    const budget = {
      maxContextChars: 600,
      retainContextChars: 100,
      maxSummaryChars: 60,
      maxRecentSummaries: 2,
    };

    await withStore(budget, async (store) => {
      const e1 = addMsg(store, "Alice: Old", 1);
      const e2 = addMsg(store, `Bob: ${"B".repeat(520)}`, 2);
      addMsg(store, "Cara: Recent", 3);

      seedSummaries(store, T1, e1.seq!, e2.seq!, [
        { tier: 1, seqFrom: e1.seq!, seqTo: e1.seq!, content: "X".repeat(55) },
      ]);

      const result = await compactThreadIfNeeded(
        store,
        mkSummarizer((req) =>
          req.mode === "episode" ? "Y".repeat(30) : "Z".repeat(100),
        ),
        T1,
      );
      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 3,
      });

      const content = store.getPromptSnapshot(T1).messages[0]!.content;
      // Archive target base is 27, newest episode is 30 -> 60 - 30 = 30 >= 12 (20%)
      expect(content).toContain("[Earlier background]");
      expect(content).toContain("Y".repeat(30));
    });

    // Extreme case where remaining episode alone leaves < 20% for archive
    await withStore(budget, async (store) => {
      const s1 = addMsg(store, "A", 1, T2);
      const s2 = addMsg(store, "B", 2, T2);
      seedSummaries(store, T2, s1.seq!, s2.seq!, [
        { tier: 1, seqFrom: s1.seq!, seqTo: s1.seq!, content: "P".repeat(20) },
        { tier: 1, seqFrom: s2.seq!, seqTo: s2.seq!, content: "Q".repeat(55) },
      ]);

      const result = await compactThreadIfNeeded(
        store,
        constSummarize("Archive consolidated"),
        T2,
      );
      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 3,
      });
      const content = store.getPromptSnapshot(T2).messages[0]!.content;
      expect(content).toContain("[Earlier background]\nArchive consolidated");
      expect(content).not.toContain("[Recent episodes");
    });
  });

  test("handles maxSummaryChars = 0 by committing pure start_seq jump and superseding old summaries", async () => {
    let summarizeCalled = false;
    const guardSummarizer = mkSummarizer(() => {
      summarizeCalled = true;
      return "should not run";
    });

    await withStore(
      { maxContextChars: 100, retainContextChars: 50, maxSummaryChars: 0 },
      async (store) => {
        const e1 = addMsg(store, "Old event", 1);
        const e2 = addMsg(store, "A".repeat(70), 2);
        addMsg(store, "B".repeat(40), 3);
        seedSummaries(store, T1, e1.seq!, e2.seq!, [
          {
            tier: 2,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "- Seeded archive",
          },
          {
            tier: 1,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "- Seeded episode",
          },
        ]);

        const res = await compactThreadIfNeeded(store, guardSummarizer, T1);
        expect(summarizeCalled).toBe(false);
        expect(res).toEqual({ compacted: true, reason: "compacted", epoch: 3 });
        expect(store.getPromptSnapshot(T1)).toEqual({
          threadKey: T1,
          epoch: 3,
          messages: [{ role: "user", content: "B".repeat(40) }],
        });
        expect(await compactThreadIfNeeded(store, guardSummarizer, T1)).toEqual(
          { compacted: false, reason: "within-budget" },
        );
      },
    );

    // Summary-cleanup path when raw events are already within budget
    await withStore(
      { maxContextChars: 500, retainContextChars: 250, maxSummaryChars: 0 },
      async (store) => {
        const s1 = addMsg(store, "Old message", 1, T2);
        const s2 = addMsg(store, "Recent within-budget message", 2, T2);
        seedSummaries(store, T2, s1.seq!, s2.seq!, [
          {
            tier: 2,
            seqFrom: s1.seq!,
            seqTo: s1.seq!,
            content: "- Prior archive",
          },
          {
            tier: 1,
            seqFrom: s1.seq!,
            seqTo: s1.seq!,
            content: "- Prior episode",
          },
        ]);

        const res = await compactThreadIfNeeded(store, guardSummarizer, T2);
        expect(summarizeCalled).toBe(false);
        expect(res).toEqual({ compacted: true, reason: "compacted", epoch: 3 });
        expect(store.getPromptSnapshot(T2)).toEqual({
          threadKey: T2,
          epoch: 3,
          messages: [{ role: "user", content: "Recent within-budget message" }],
        });
        expect(await compactThreadIfNeeded(store, guardSummarizer, T2)).toEqual(
          { compacted: false, reason: "within-budget" },
        );
      },
    );
  });

  test("leaves epoch and start_seq untouched on empty summary or summarizer error", async () => {
    await withStore(
      { maxContextChars: 400, retainContextChars: 100, maxSummaryChars: 50 },
      async (store) => {
        addMsg(store, "A".repeat(320), 1);
        addMsg(store, "B".repeat(90), 2);
        const before = store.getPromptSnapshot(T1);

        expect(
          await compactThreadIfNeeded(store, constSummarize("   \n  "), T1),
        ).toEqual({ compacted: false, reason: "empty-summary" });
        expect(store.getPromptSnapshot(T1)).toEqual(before);

        await expect(
          compactThreadIfNeeded(
            store,
            neverSummarize("OpenRouter timeout"),
            T1,
          ),
        ).rejects.toThrow("OpenRouter timeout");
        expect(store.getPromptSnapshot(T1)).toEqual(before);
      },
    );
  });

  test("returns conflict when thread epoch advances concurrently before commit", async () => {
    await withStore(
      { maxContextChars: 400, retainContextChars: 100, maxSummaryChars: 50 },
      async (store) => {
        const e1 = addMsg(store, "A".repeat(320), 1);
        const e2 = addMsg(store, "B".repeat(90), 2);

        const result = await compactThreadIfNeeded(
          store,
          mkSummarizer(() => {
            seedSummaries(store, T1, e1.seq!, e2.seq!, [
              {
                tier: 1,
                seqFrom: e1.seq!,
                seqTo: e1.seq!,
                content: "- Concurrent summary",
              },
            ]);
            return "- Stale summary";
          }),
          T1,
        );

        expect(result).toEqual({
          compacted: false,
          reason: "conflict",
          epoch: 2,
        });
        const content = store.getPromptSnapshot(T1).messages[0]!.content;
        expect(content).toContain("- Concurrent summary");
        expect(content).not.toContain("- Stale summary");
      },
    );
  });

  test("stays within budget on follow-up even at full summary capacity with retained raw tail", async () => {
    await withStore(
      {
        maxContextChars: 500,
        retainContextChars: 100,
        maxSummaryChars: 160,
        maxRecentSummaries: 3,
      },
      async (store) => {
        const e1 = addMsg(store, "Alice: Old 1", 1);
        const e2 = addMsg(store, "Bob: Old 2", 2);
        const e3 = addMsg(store, "Cara: Old 3", 3);
        const e4 = addMsg(store, `Dan: ${"D".repeat(160)}`, 4);
        addMsg(store, `Eve: ${"E".repeat(45)}`, 5);
        addMsg(store, `Frank: ${"F".repeat(40)}`, 6);

        seedSummaries(store, T1, e1.seq!, e4.seq!, [
          {
            tier: 2,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "A".repeat(40),
          },
          {
            tier: 1,
            seqFrom: e2.seq!,
            seqTo: e2.seq!,
            content: "B".repeat(40),
          },
          {
            tier: 1,
            seqFrom: e3.seq!,
            seqTo: e3.seq!,
            content: "C".repeat(40),
          },
          {
            tier: 1,
            seqFrom: e3.seq!,
            seqTo: e3.seq!,
            content: "D".repeat(40),
          },
        ]);

        const first = await compactThreadIfNeeded(
          store,
          mkSummarizer((req) =>
            req.mode === "episode" ? "G".repeat(50) : "H".repeat(80),
          ),
          T1,
        );
        expect(first).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 3,
        });

        const totalChars = store
          .getPromptSnapshot(T1)
          .messages.reduce((sum, m) => sum + m.content.length, 0);
        expect(totalChars).toBeLessThanOrEqual(500);
        await expectWithinBudgetFollowUp(store);
      },
    );
  });

  test("settles in one compaction under small, tight, and sub-overhead maxContextChars budgets", async () => {
    // 1. Small maxContextChars (500) with omitted maxSummaryChars
    await withStore({ maxContextChars: 500 }, async (store) => {
      for (let i = 1; i <= 8; i += 1) {
        addMsg(store, `User ${i}: ${"X".repeat(70)}`, i);
      }
      expect(
        await compactThreadIfNeeded(store, constSummarize("Z".repeat(60)), T1),
      ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
      await expectWithinBudgetFollowUp(store);
    });

    // 2. Tiny maxContextChars (150) where memory wrapper alone exceeds maxContextChars
    await withStore(
      { maxContextChars: 150, retainContextChars: 75, maxSummaryChars: 50 },
      async (store) => {
        for (let i = 1; i <= 5; i += 1) {
          addMsg(store, `Msg ${i}: ${"Y".repeat(35)}`, i, T2);
        }
        expect(
          await compactThreadIfNeeded(
            store,
            neverSummarize("Summarizer should not be called when degraded"),
            T2,
          ),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
        await expectWithinBudgetFollowUp(store, T2);
      },
    );

    // 3. Tight explicit budget where maxSummaryChars + overhead + retainContextChars > maxContextChars
    await withStore(
      {
        maxContextChars: 400,
        retainContextChars: 120,
        maxSummaryChars: 160,
        maxRecentSummaries: 4,
      },
      async (store) => {
        addMsg(store, `Alice: ${"A".repeat(200)}`, 1, T3);
        addMsg(store, `Bob: ${"B".repeat(120)}`, 2, T3);
        addMsg(store, `Cara: ${"C".repeat(80)}`, 3, T3);
        addMsg(store, `Dan: ${"D".repeat(20)}`, 4, T3);
        expect(
          await compactThreadIfNeeded(
            store,
            constSummarize("S".repeat(160)),
            T3,
          ),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
        await expectWithinBudgetFollowUp(store, T3);
      },
    );
  });

  test("compacts many short consecutive user messages in a single pass", async () => {
    await withStore(
      { maxContextChars: 100, retainContextChars: 60, maxSummaryChars: 0 },
      async (store) => {
        for (let i = 1; i <= 60; i += 1) {
          addMsg(store, "x", i);
        }
        expect(
          await compactThreadIfNeeded(store, neverSummarize(), T1),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
        await expectWithinBudgetFollowUp(store);
      },
    );
  });

  test("batches archive folding under maxChunkChars and commits a single Tier 2 archive atomically", async () => {
    await withStore(
      {
        maxContextChars: 1_000,
        retainContextChars: 100,
        maxSummaryChars: 300,
        maxRecentSummaries: 2,
      },
      async (store) => {
        const archiveCalls: AgentSummarizeRequest[] = [];
        const e1 = addMsg(store, "Alice: Old 1", 1);
        const e2 = addMsg(store, "Bob: Old 2", 2);
        const e3 = addMsg(store, "Cara: Old 3", 3);
        const e4 = addMsg(store, "Dan: Old 4", 4);
        const e5 = addMsg(store, "Eve: Latest", 5);

        // Seed 5 Tier 1 episodes (70 chars each) so 3+ must fold into Tier 2, exceeding maxChunkChars=120.
        seedSummaries(store, T1, e1.seq!, e5.seq!, [
          {
            tier: 1,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "1".repeat(70),
          },
          {
            tier: 1,
            seqFrom: e2.seq!,
            seqTo: e2.seq!,
            content: "2".repeat(70),
          },
          {
            tier: 1,
            seqFrom: e3.seq!,
            seqTo: e3.seq!,
            content: "3".repeat(70),
          },
          {
            tier: 1,
            seqFrom: e4.seq!,
            seqTo: e4.seq!,
            content: "4".repeat(70),
          },
          {
            tier: 1,
            seqFrom: e4.seq!,
            seqTo: e4.seq!,
            content: "5".repeat(70),
          },
        ]);

        // Empty summary on a later archive batch aborts cleanly without committing.
        expect(
          await compactThreadIfNeeded(
            store,
            mkSummarizer((req) => {
              archiveCalls.push(req);
              return archiveCalls.length === 1 ? "Intermediate archive" : "   ";
            }),
            T1,
            { maxChunkChars: 120 },
          ),
        ).toEqual({ compacted: false, reason: "empty-summary" });
        expect(store.getPromptSnapshot(T1).epoch).toBe(2);

        archiveCalls.length = 0;
        const result = await compactThreadIfNeeded(
          store,
          mkSummarizer((req) => {
            archiveCalls.push(req);
            return `Archive batch ${archiveCalls.length}`;
          }),
          T1,
          { maxChunkChars: 120 },
        );

        expect(result).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 3,
        });
        expect(archiveCalls.length).toBeGreaterThanOrEqual(3);
        for (const call of archiveCalls) {
          expect(call.mode).toBe("archive");
          expect(call.content.length).toBeLessThanOrEqual(120);
        }
        expect(archiveCalls[1]!.content).toContain(
          "[Previous earlier background]\nArchive batch 1",
        );

        const content = store.getPromptSnapshot(T1).messages[0]!.content;
        expect(content).toContain(
          `[Earlier background]\nArchive batch ${archiveCalls.length}`,
        );
        expect(content).toContain(`(Episode 1)\n${"4".repeat(70)}`);
        expect(content).toContain(`(Episode 2)\n${"5".repeat(70)}`);
        expect(content).not.toContain("1".repeat(70));
        await expectWithinBudgetFollowUp(store, T1, { maxChunkChars: 120 });
      },
    );
  });

  test("supports soft thresholdRatio for chars and images while preserving hard default", async () => {
    await withStore(
      { maxContextChars: 500, retainContextChars: 150, maxSummaryChars: 100 },
      async (store) => {
        // Total rendered length: "Alice: " (7) + 190 + "\n" (1) + "Bob: " (5) + 196 = 399 (< 400)
        addMsg(store, `Alice: ${"A".repeat(190)}`, 1);
        addMsg(store, `Bob: ${"B".repeat(196)}`, 2);
        expect(store.planCompaction(T1, { thresholdRatio: 0.8 })).toBeNull();
        expect(store.planCompaction(T1)).toBeNull();

        // Bump total rendered chars to exactly 400 (80% of 500).
        addMsg(store, "!", 3);
        expect(
          store.planCompaction(T1, { thresholdRatio: 0.8 }),
        ).not.toBeNull();
        for (const ratio of [
          undefined,
          1,
          1.5,
          0,
          -0.5,
          Number.NaN,
          Number.POSITIVE_INFINITY,
        ]) {
          expect(
            store.planCompaction(
              T1,
              ratio === undefined ? undefined : { thresholdRatio: ratio },
            ),
          ).toBeNull();
        }

        expect(
          await compactThreadIfNeeded(
            store,
            constSummarize("- Compacted at soft threshold"),
            T1,
            { thresholdRatio: 0.8 },
          ),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
        expect(store.planCompaction(T1, { thresholdRatio: 0.8 })).toBeNull();
      },
    );

    // Verify exact 100% hard threshold is NOT triggered (strictly > maxContextChars).
    await withStore(
      { maxContextChars: 100, retainContextChars: 50, maxSummaryChars: 0 },
      (store) => {
        addMsg(store, "A".repeat(49), 1, T2);
        addMsg(store, "B".repeat(50), 2, T2);
        expect(store.planCompaction(T2)).toBeNull();
        expect(
          store.planCompaction(T2, { thresholdRatio: 0.8 }),
        ).not.toBeNull();
      },
    );

    const imageCases = [
      { maxActiveImages: 10, belowCount: 7, triggerCount: 8 },
      { maxActiveImages: 5, belowCount: 3, triggerCount: 4 },
      { maxActiveImages: 2, belowCount: 1, triggerCount: 2 },
      // Single allowed image must never be evicted at soft threshold.
      { maxActiveImages: 1, belowCount: 1, triggerCount: null },
    ];

    for (const tc of imageCases) {
      await withStore(
        {
          maxContextChars: 100_000,
          retainContextChars: 50_000,
          maxSummaryChars: 10_000,
          maxActiveImages: tc.maxActiveImages,
          imageContextCharWeight: 10,
        },
        (store) => {
          for (let i = 1; i <= tc.belowCount; i += 1) {
            addImage(store, T3, i);
          }
          addMsg(store, "hello", 999, T3);
          expect(store.planCompaction(T3, { thresholdRatio: 0.8 })).toBeNull();
          expect(store.planCompaction(T3)).toBeNull();

          if (tc.triggerCount !== null) {
            for (let i = tc.belowCount + 1; i <= tc.triggerCount; i += 1) {
              addImage(store, T3, i);
            }
            expect(
              store.planCompaction(T3, { thresholdRatio: 0.8 }),
            ).not.toBeNull();
            expect(store.planCompaction(T3)).toBeNull();
          }
        },
      );
    }
  });

  test("settles strictly below soft threshold in one pass even when retainContextChars + maxSummaryChars >= soft limit", async () => {
    await withStore(
      {
        maxContextChars: 1_000,
        retainContextChars: 650,
        maxSummaryChars: 200,
        maxRecentSummaries: 4,
      },
      async (store) => {
        addMsg(store, `Alice: ${"A".repeat(220)}`, 1);
        addMsg(store, `Bob: ${"B".repeat(220)}`, 2);
        addMsg(store, `Cara: ${"C".repeat(220)}`, 3);
        addMsg(store, `Dan: ${"D".repeat(160)}`, 4);
        expect(
          store.planCompaction(T1, { thresholdRatio: 0.8 }),
        ).not.toBeNull();
        expect(store.planCompaction(T1)).toBeNull();

        expect(
          await compactThreadIfNeeded(
            store,
            constSummarize("S".repeat(200)),
            T1,
            {
              thresholdRatio: 0.8,
            },
          ),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
        expect(store.planCompaction(T1, { thresholdRatio: 0.8 })).toBeNull();
      },
    );

    // Same invariant when maxSummaryChars = 0.
    await withStore(
      { maxContextChars: 1_000, retainContextChars: 900, maxSummaryChars: 0 },
      async (store) => {
        for (let i = 1; i <= 5; i += 1) {
          addMsg(store, `U${i}: ${"X".repeat(170)}`, i, T2);
        }
        expect(
          await compactThreadIfNeeded(
            store,
            neverSummarize("Should not summarize when maxSummaryChars = 0"),
            T2,
            { thresholdRatio: 0.8 },
          ),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
        expect(store.planCompaction(T2, { thresholdRatio: 0.8 })).toBeNull();
      },
    );
  });

  test("supports emergency thresholdRatio > 1 for chars and images while compacting back to normal budget", async () => {
    expect(DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO).toBe(2);

    await withStore(
      { maxContextChars: 500, retainContextChars: 200, maxSummaryChars: 100 },
      async (store) => {
        // Total rendered chars: 500 + "\n" (1) + 499 = 1000 (exactly 200% of 500).
        addMsg(store, "A".repeat(500), 1);
        addMsg(store, "B".repeat(499), 2);
        expect(
          store.planCompaction(T1, { thresholdRatio: 0.8 }),
        ).not.toBeNull();
        expect(store.planCompaction(T1)).not.toBeNull();
        expect(store.planCompaction(T1, { thresholdRatio: 1 })).not.toBeNull();
        expect(store.planCompaction(T1, { thresholdRatio: 2 })).toBeNull();

        // Bump to > 1000: emergency compaction triggers and compacts back to normal retainContextChars.
        addMsg(store, "!", 3);
        addMsg(store, "tail", 4);
        expect(store.planCompaction(T1, { thresholdRatio: 2 })).not.toBeNull();
        expect(store.planCompaction(T1, { thresholdRatio: 2.5 })).toBeNull();

        expect(
          await compactThreadIfNeeded(
            store,
            constSummarize("- Compacted emergency overflow"),
            T1,
            { thresholdRatio: 2 },
          ),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });

        const totalChars = store
          .getPromptSnapshot(T1)
          .messages.reduce((sum, msg) => sum + msg.content.length, 0);
        expect(totalChars).toBeLessThanOrEqual(500);
        expect(store.planCompaction(T1)).toBeNull();
        expect(store.planCompaction(T1, { thresholdRatio: 0.8 })).toBeNull();
      },
    );

    // Emergency threshold for active images: maxActiveImages = 3, ratio = 2 -> triggers at > 6 (i.e. 7).
    await withStore(
      {
        maxContextChars: 100_000,
        retainContextChars: 50_000,
        maxSummaryChars: 10_000,
        maxActiveImages: 3,
        imageContextCharWeight: 10,
      },
      async (store) => {
        for (let i = 1; i <= 6; i += 1) {
          addImage(store, T2, i);
        }
        expect(store.planCompaction(T2)).not.toBeNull();
        expect(store.planCompaction(T2, { thresholdRatio: 2 })).toBeNull();

        addImage(store, T2, 7);
        expect(store.planCompaction(T2, { thresholdRatio: 2 })).not.toBeNull();

        expect(
          await compactThreadIfNeeded(
            store,
            constSummarize("- Compacted image burst"),
            T2,
            { thresholdRatio: 2 },
          ),
        ).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
        expect(store.getThreadDetail(T2)?.activeImages).toBe(1);
      },
    );
  });

  test("compacts isolated guest threads and passes the guest threadKey to the summarizer", async () => {
    const guestThreadKey = "guest:dm:101:202";
    const seenRequests: Array<{ mode: string; threadKey: string }> = [];
    const summarizer = mkSummarizer((req) => {
      seenRequests.push({ mode: req.mode, threadKey: req.threadKey });
      return "- Alice asked about WAL checkpoints; assistant recommended keeping defaults.";
    });

    await withStore(
      {
        maxContextChars: 600,
        retainContextChars: 180,
        maxSummaryChars: 200,
      },
      async (store) => {
        addMsg(store, `Alice: ${"A".repeat(250)}`, 1, guestThreadKey);
        addMsg(store, `Bob: ${"B".repeat(250)}`, 2, guestThreadKey);
        addMsg(store, `Alice: ${"C".repeat(120)}`, 3, guestThreadKey);

        const result = await compactThreadIfNeeded(
          store,
          summarizer,
          guestThreadKey,
        );
        expect(result).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 2,
        });
        expect(seenRequests).toEqual([
          { mode: "episode", threadKey: guestThreadKey },
        ]);
        const detail = store.getThreadDetail(guestThreadKey);
        expect(detail?.isGuest).toBe(true);
        expect(detail?.guestScope).toBe("dm");
        expect(detail?.activeEpisodeCount).toBe(1);
      },
    );
  });
});
