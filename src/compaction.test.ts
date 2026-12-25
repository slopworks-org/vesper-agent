import { describe, expect, test } from "bun:test";
import type { AgentSummarizeRequest } from "./agent.ts";
import {
  compactThreadIfNeeded,
  DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO,
} from "./compaction.ts";
import { ChatThreadStore } from "./thread-store.ts";

function appendTestImage(
  store: ChatThreadStore,
  threadKey: string,
  msgId: number,
): void {
  store.appendEvent({
    threadKey,
    kind: "message",
    role: "user",
    content: `img ${msgId}`,
    telegramMessageId: msgId,
    attachments: [
      {
        kind: "photo",
        fileId: `f-${msgId}`,
        fileUniqueId: `u-${msgId}`,
      },
    ],
  });
}

describe("compactThreadIfNeeded", () => {
  test("returns within-budget no-op without calling summarizer when under maxContextChars", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 250,
      maxSummaryChars: 125,
    });
    const calls: AgentSummarizeRequest[] = [];

    try {
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Hello",
        telegramMessageId: 1,
      });

      const result = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            calls.push(req);
            return "unused";
          },
        },
        "-1001",
      );

      expect(result).toEqual({ compacted: false, reason: "within-budget" });
      expect(calls).toEqual([]);
      expect(store.getPromptSnapshot("-1001").epoch).toBe(1);
    } finally {
      store.close();
    }
  });

  test("first compaction summarizes evicted raw batch into Tier 1 episode and retains raw tail", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 400,
      retainContextChars: 120,
      maxSummaryChars: 160,
      maxRecentSummaries: 4,
    });
    const calls: AgentSummarizeRequest[] = [];

    try {
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Alice: ${"A".repeat(160)}`,
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: `Bot reply ${"B".repeat(160)}`,
        telegramMessageId: 2,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Bob: ${"C".repeat(90)}`,
        telegramMessageId: 3,
      });

      const result = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            calls.push(req);
            return "- Alice shared A, Assistant replied with B.";
          },
        },
        "-1001",
      );

      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        mode: "episode",
        threadKey: "-1001",
        content: `Alice: ${"A".repeat(160)}\nAssistant: Bot reply ${"B".repeat(160)}`,
        targetChars: 40,
      });

      const snap = store.getPromptSnapshot("-1001");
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
      const secondRun = await compactThreadIfNeeded(
        store,
        {
          async summarize() {
            throw new Error("Should not summarize again");
          },
        },
        "-1001",
      );
      expect(secondRun).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      store.close();
    }
  });

  test("chunks large bursts into sequential Tier 1 episodes and truncates oversized single events only for summarizer input", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 80,
      maxSummaryChars: 240,
      maxRecentSummaries: 4,
    });
    const calls: AgentSummarizeRequest[] = [];

    try {
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Alice: ${"X".repeat(180)}`,
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Bob: ${"Y".repeat(70)}`,
        telegramMessageId: 2,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Cara: ${"Z".repeat(70)}`,
        telegramMessageId: 3,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Dan: ${"W".repeat(200)}`,
        telegramMessageId: 4,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Eve: recent tail",
        telegramMessageId: 5,
      });

      const result = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            calls.push(req);
            return `- Chunk ${calls.length}`;
          },
        },
        "-1001",
        { maxChunkChars: 160 },
      );

      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });

      // Oversized events 1 & 4 were truncated in summarizer input to <= 160 chars;
      // events 2 & 3 fit together in a single chunk (75 + 1 + 76 = 152 <= 160).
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

      const snap = store.getPromptSnapshot("-1001");
      expect(snap.messages[0]!.content).toContain("(Episode 1)\n- Chunk 1");
      expect(snap.messages[0]!.content).toContain("(Episode 2)\n- Chunk 2");
      expect(snap.messages[0]!.content).toContain("(Episode 3)\n- Chunk 3");
      expect(snap.messages[0]!.content).toContain("Eve: recent tail");
    } finally {
      store.close();
    }
  });

  test("progressively folds oldest Tier 1 episodes and prior Tier 2 archive while keeping newest Tier 1 detailed", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 1_000,
      retainContextChars: 200,
      maxSummaryChars: 240,
      maxRecentSummaries: 2,
    });
    const calls: AgentSummarizeRequest[] = [];

    try {
      // Pre-seed 2 existing Tier 1 episodes in epoch 2
      const e1 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Old 1",
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Bob: Old 2",
        telegramMessageId: 2,
      });
      const e3 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Cara: ${"C".repeat(850)}`,
        telegramMessageId: 3,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Dan: Latest message",
        telegramMessageId: 4,
      });

      store.commitCompaction({
        threadKey: "-1001",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e3.seq!,
        supersedeIds: [],
        insertSummaries: [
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
        ],
      });

      // Now totalChars > 1000, creating Episode 3 puts active episodes at 3 > maxRecentSummaries (2)
      // Minimum fold prefix is 1: folds Episode 1 into Archive while keeping Episodes 2 & 3 in Tier 1.
      const result1 = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            calls.push(req);
            if (req.mode === "episode") {
              return "- Episode three detail";
            }
            return "- Archive of episode one";
          },
        },
        "-1001",
      );

      expect(result1).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 3,
      });
      expect(calls.map((c) => c.mode)).toEqual(["episode", "archive"]);
      expect(calls[1]!.content).toBe("(Episode 1)\n- Episode one detail");

      const snap1 = store.getPromptSnapshot("-1001");
      expect(snap1.messages[0]!.content).toContain(
        "[Earlier background]\n- Archive of episode one",
      );
      expect(snap1.messages[0]!.content).toContain(
        "(Episode 1)\n- Episode two detail",
      );
      expect(snap1.messages[0]!.content).toContain(
        "(Episode 2)\n- Episode three detail",
      );
      expect(snap1.messages[0]!.content).not.toContain("- Episode one detail");

      // Trigger another compaction to verify existing Tier 2 archive is folded with oldest Tier 1 (Episode 2)
      calls.length = 0;
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Eve: ${"E".repeat(850)}`,
        telegramMessageId: 5,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Frank: Follow-up",
        telegramMessageId: 6,
      });

      const result2 = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            calls.push(req);
            if (req.mode === "episode") {
              return "- Episode four detail";
            }
            return "- Updated archive through episode two";
          },
        },
        "-1001",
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

      const snap2 = store.getPromptSnapshot("-1001");
      expect(snap2.messages[0]!.content).toContain(
        "[Earlier background]\n- Updated archive through episode two",
      );
      expect(snap2.messages[0]!.content).toContain(
        "(Episode 1)\n- Episode three detail",
      );
      expect(snap2.messages[0]!.content).toContain(
        "(Episode 2)\n- Episode four detail",
      );
      expect(snap2.messages[0]!.content).not.toContain("- Episode two detail");
    } finally {
      store.close();
    }
  });

  test("falls back to folding all episodes into Tier 2 when even 1 remaining episode cannot fit beside archive", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 600,
      retainContextChars: 100,
      maxSummaryChars: 60,
      maxRecentSummaries: 2,
    });

    try {
      const e1 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Old",
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Bob: ${"B".repeat(520)}`,
        telegramMessageId: 2,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Cara: Recent",
        telegramMessageId: 3,
      });

      // Seed an existing 55-char Tier 1 episode; adding new 30-char episode exceeds maxSummaryChars=60
      // and leaves only 60 - 30 = 30 vs archiveTargetBase=27 -> test where newest episode is 55 chars
      store.commitCompaction({
        threadKey: "-1001",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e2.seq!,
        supersedeIds: [],
        insertSummaries: [
          {
            tier: 1,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "X".repeat(55),
          },
        ],
      });

      const result = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            if (req.mode === "episode") {
              return "Y".repeat(30);
            }
            return "Z".repeat(100);
          },
        },
        "-1001",
      );

      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 3,
      });
      const snap = store.getPromptSnapshot("-1001");
      // Archive target base is floor(60 * 0.45) = 27, newest episode is 30 -> 60 - 30 = 30 >= 12 (20%)
      // So newest episode stays in Tier 1 and archive is clamped to 27 chars.
      expect(snap.messages[0]!.content).toContain("[Earlier background]");
      expect(snap.messages[0]!.content).toContain("Y".repeat(30));

      // Now force extreme case where remaining episode alone leaves < 20% for archive
      const storeExtreme = new ChatThreadStore(":memory:", {
        maxContextChars: 600,
        retainContextChars: 100,
        maxSummaryChars: 60,
        maxRecentSummaries: 2,
      });
      try {
        const s1 = storeExtreme.appendEvent({
          threadKey: "-1002",
          kind: "message",
          role: "user",
          content: "A",
          telegramMessageId: 1,
        });
        const s2 = storeExtreme.appendEvent({
          threadKey: "-1002",
          kind: "message",
          role: "user",
          content: "B",
          telegramMessageId: 2,
        });
        storeExtreme.commitCompaction({
          threadKey: "-1002",
          expectedEpoch: 1,
          expectedStartSeq: s1.seq!,
          nextStartSeq: s2.seq!,
          supersedeIds: [],
          insertSummaries: [
            {
              tier: 1,
              seqFrom: s1.seq!,
              seqTo: s1.seq!,
              content: "P".repeat(20),
            },
            {
              tier: 1,
              seqFrom: s2.seq!,
              seqTo: s2.seq!,
              content: "Q".repeat(55),
            },
          ],
        });

        const extremeResult = await compactThreadIfNeeded(
          storeExtreme,
          {
            async summarize() {
              return "Archive consolidated";
            },
          },
          "-1002",
        );
        expect(extremeResult).toEqual({
          compacted: true,
          reason: "compacted",
          epoch: 3,
        });
        const extremeSnap = storeExtreme.getPromptSnapshot("-1002");
        expect(extremeSnap.messages[0]!.content).toContain(
          "[Earlier background]\nArchive consolidated",
        );
        expect(extremeSnap.messages[0]!.content).not.toContain(
          "[Recent episodes",
        );
      } finally {
        storeExtreme.close();
      }
    } finally {
      store.close();
    }
  });

  test("handles maxSummaryChars = 0 by committing pure start_seq jump and superseding old summaries", async () => {
    const storeOverflow = new ChatThreadStore(":memory:", {
      maxContextChars: 100,
      retainContextChars: 50,
      maxSummaryChars: 0,
    });
    let summarizeCalled = false;

    try {
      const e1 = storeOverflow.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Old event",
        telegramMessageId: 1,
      });
      const e2 = storeOverflow.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "A".repeat(70),
        telegramMessageId: 2,
      });
      storeOverflow.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "B".repeat(40),
        telegramMessageId: 3,
      });

      storeOverflow.commitCompaction({
        threadKey: "-1001",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e2.seq!,
        supersedeIds: [],
        insertSummaries: [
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
        ],
      });

      const overflowResult = await compactThreadIfNeeded(
        storeOverflow,
        {
          async summarize() {
            summarizeCalled = true;
            return "should not run";
          },
        },
        "-1001",
      );

      expect(summarizeCalled).toBe(false);
      expect(overflowResult).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 3,
      });
      expect(storeOverflow.getPromptSnapshot("-1001")).toEqual({
        threadKey: "-1001",
        epoch: 3,
        messages: [{ role: "user", content: "B".repeat(40) }],
      });
      expect(
        await compactThreadIfNeeded(
          storeOverflow,
          {
            async summarize() {
              summarizeCalled = true;
              return "should not run";
            },
          },
          "-1001",
        ),
      ).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      storeOverflow.close();
    }

    // Summary-cleanup path when raw events are already within budget
    const storeCleanup = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 250,
      maxSummaryChars: 0,
    });
    try {
      const s1 = storeCleanup.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "Old message",
        telegramMessageId: 1,
      });
      const s2 = storeCleanup.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "Recent within-budget message",
        telegramMessageId: 2,
      });

      storeCleanup.commitCompaction({
        threadKey: "-1002",
        expectedEpoch: 1,
        expectedStartSeq: s1.seq!,
        nextStartSeq: s2.seq!,
        supersedeIds: [],
        insertSummaries: [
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
        ],
      });

      const cleanupResult = await compactThreadIfNeeded(
        storeCleanup,
        {
          async summarize() {
            summarizeCalled = true;
            return "should not run";
          },
        },
        "-1002",
      );

      expect(summarizeCalled).toBe(false);
      expect(cleanupResult).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 3,
      });
      expect(storeCleanup.getPromptSnapshot("-1002")).toEqual({
        threadKey: "-1002",
        epoch: 3,
        messages: [{ role: "user", content: "Recent within-budget message" }],
      });
      expect(
        await compactThreadIfNeeded(
          storeCleanup,
          {
            async summarize() {
              summarizeCalled = true;
              return "should not run";
            },
          },
          "-1002",
        ),
      ).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      storeCleanup.close();
    }
  });

  test("leaves epoch and start_seq untouched on empty summary or summarizer error", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 400,
      retainContextChars: 100,
      maxSummaryChars: 50,
    });

    try {
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "A".repeat(320),
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "B".repeat(90),
        telegramMessageId: 2,
      });

      const before = store.getPromptSnapshot("-1001");

      const emptyResult = await compactThreadIfNeeded(
        store,
        {
          async summarize() {
            return "   \n  ";
          },
        },
        "-1001",
      );
      expect(emptyResult).toEqual({
        compacted: false,
        reason: "empty-summary",
      });
      expect(store.getPromptSnapshot("-1001")).toEqual(before);

      await expect(
        compactThreadIfNeeded(
          store,
          {
            async summarize() {
              throw new Error("OpenRouter timeout");
            },
          },
          "-1001",
        ),
      ).rejects.toThrow("OpenRouter timeout");
      expect(store.getPromptSnapshot("-1001")).toEqual(before);
    } finally {
      store.close();
    }
  });

  test("returns conflict when thread epoch advances concurrently before commit", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 400,
      retainContextChars: 100,
      maxSummaryChars: 50,
    });

    try {
      const e1 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "A".repeat(320),
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "B".repeat(90),
        telegramMessageId: 2,
      });

      const result = await compactThreadIfNeeded(
        store,
        {
          async summarize() {
            // Simulate concurrent compaction winning first
            store.commitCompaction({
              threadKey: "-1001",
              expectedEpoch: 1,
              expectedStartSeq: e1.seq!,
              nextStartSeq: e2.seq!,
              supersedeIds: [],
              insertSummaries: [
                {
                  tier: 1,
                  seqFrom: e1.seq!,
                  seqTo: e1.seq!,
                  content: "- Concurrent summary",
                },
              ],
            });
            return "- Stale summary";
          },
        },
        "-1001",
      );

      expect(result).toEqual({
        compacted: false,
        reason: "conflict",
        epoch: 2,
      });
      expect(store.getPromptSnapshot("-1001").messages[0]!.content).toContain(
        "- Concurrent summary",
      );
      expect(
        store.getPromptSnapshot("-1001").messages[0]!.content,
      ).not.toContain("- Stale summary");
    } finally {
      store.close();
    }
  });

  test("stays within budget on follow-up even at full summary capacity with retained raw tail", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 100,
      maxSummaryChars: 160,
      maxRecentSummaries: 3,
    });

    try {
      const e1 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Old 1",
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Bob: Old 2",
        telegramMessageId: 2,
      });
      const e3 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Cara: Old 3",
        telegramMessageId: 3,
      });
      const e4 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Dan: ${"D".repeat(160)}`,
        telegramMessageId: 4,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Eve: ${"E".repeat(45)}`,
        telegramMessageId: 5,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Frank: ${"F".repeat(40)}`,
        telegramMessageId: 6,
      });

      // Seed Tier 2 archive + 3 Tier 1 episodes totaling 160 chars (full summary capacity).
      store.commitCompaction({
        threadKey: "-1001",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e4.seq!,
        supersedeIds: [],
        insertSummaries: [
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
        ],
      });

      const first = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            return req.mode === "episode" ? "G".repeat(50) : "H".repeat(80);
          },
        },
        "-1001",
      );
      expect(first).toEqual({ compacted: true, reason: "compacted", epoch: 3 });

      const snap = store.getPromptSnapshot("-1001");
      const totalChars = snap.messages.reduce(
        (sum, message) => sum + message.content.length,
        0,
      );
      expect(totalChars).toBeLessThanOrEqual(500);

      const followUp = await compactThreadIfNeeded(
        store,
        {
          async summarize() {
            throw new Error("Should not re-compact immediately");
          },
        },
        "-1001",
      );
      expect(followUp).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      store.close();
    }
  });

  test("settles in one compaction under small, tight, and sub-overhead maxContextChars budgets", async () => {
    // 1. Small maxContextChars (500) with omitted maxSummaryChars (defaults take overhead into account)
    const storeDefault = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
    });
    try {
      for (let i = 1; i <= 8; i += 1) {
        storeDefault.appendEvent({
          threadKey: "-1001",
          kind: "message",
          role: "user",
          content: `User ${i}: ${"X".repeat(70)}`,
          telegramMessageId: i,
        });
      }

      const result = await compactThreadIfNeeded(
        storeDefault,
        {
          async summarize() {
            return "Z".repeat(60);
          },
        },
        "-1001",
      );
      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });

      const followUp = await compactThreadIfNeeded(
        storeDefault,
        {
          async summarize() {
            throw new Error("Should not re-compact immediately");
          },
        },
        "-1001",
      );
      expect(followUp).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      storeDefault.close();
    }

    // 2. Tiny maxContextChars (150) where memory wrapper alone exceeds maxContextChars
    const storeTiny = new ChatThreadStore(":memory:", {
      maxContextChars: 150,
      retainContextChars: 75,
      maxSummaryChars: 50,
    });
    try {
      for (let i = 1; i <= 5; i += 1) {
        storeTiny.appendEvent({
          threadKey: "-1002",
          kind: "message",
          role: "user",
          content: `Msg ${i}: ${"Y".repeat(35)}`,
          telegramMessageId: i,
        });
      }

      const result = await compactThreadIfNeeded(
        storeTiny,
        {
          async summarize() {
            throw new Error("Summarizer should not be called when degraded");
          },
        },
        "-1002",
      );
      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });
      expect(
        await compactThreadIfNeeded(
          storeTiny,
          {
            async summarize() {
              throw new Error("Should not re-compact immediately");
            },
          },
          "-1002",
        ),
      ).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      storeTiny.close();
    }

    // 3. Tight explicit budget where maxSummaryChars + overhead + retainContextChars > maxContextChars
    const storeTight = new ChatThreadStore(":memory:", {
      maxContextChars: 400,
      retainContextChars: 120,
      maxSummaryChars: 160,
      maxRecentSummaries: 4,
    });
    try {
      storeTight.appendEvent({
        threadKey: "-1003",
        kind: "message",
        role: "user",
        content: `Alice: ${"A".repeat(200)}`,
        telegramMessageId: 1,
      });
      storeTight.appendEvent({
        threadKey: "-1003",
        kind: "message",
        role: "user",
        content: `Bob: ${"B".repeat(120)}`,
        telegramMessageId: 2,
      });
      storeTight.appendEvent({
        threadKey: "-1003",
        kind: "message",
        role: "user",
        content: `Cara: ${"C".repeat(80)}`,
        telegramMessageId: 3,
      });
      storeTight.appendEvent({
        threadKey: "-1003",
        kind: "message",
        role: "user",
        content: `Dan: ${"D".repeat(20)}`,
        telegramMessageId: 4,
      });

      const result = await compactThreadIfNeeded(
        storeTight,
        {
          async summarize() {
            return "S".repeat(160);
          },
        },
        "-1003",
      );
      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });
      expect(
        await compactThreadIfNeeded(
          storeTight,
          {
            async summarize() {
              throw new Error("Should not re-compact immediately");
            },
          },
          "-1003",
        ),
      ).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      storeTight.close();
    }
  });

  test("compacts many short consecutive user messages in a single pass", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 100,
      retainContextChars: 60,
      maxSummaryChars: 0,
    });

    try {
      for (let i = 1; i <= 60; i += 1) {
        store.appendEvent({
          threadKey: "-1001",
          kind: "message",
          role: "user",
          content: "x",
          telegramMessageId: i,
        });
      }

      const first = await compactThreadIfNeeded(
        store,
        {
          async summarize() {
            throw new Error("Should not summarize");
          },
        },
        "-1001",
      );
      expect(first).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
      expect(
        await compactThreadIfNeeded(
          store,
          {
            async summarize() {
              throw new Error("Should not re-compact");
            },
          },
          "-1001",
        ),
      ).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      store.close();
    }
  });

  test("batches archive folding under maxChunkChars and commits a single Tier 2 archive atomically", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 1_000,
      retainContextChars: 100,
      maxSummaryChars: 300,
      maxRecentSummaries: 2,
    });
    const archiveCalls: AgentSummarizeRequest[] = [];

    try {
      const e1 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Old 1",
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Bob: Old 2",
        telegramMessageId: 2,
      });
      const e3 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Cara: Old 3",
        telegramMessageId: 3,
      });
      const e4 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Dan: Old 4",
        telegramMessageId: 4,
      });
      const e5 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Eve: Latest",
        telegramMessageId: 5,
      });

      // Seed 5 Tier 1 episodes (70 chars each) so 3+ must fold into Tier 2, exceeding maxChunkChars=120.
      store.commitCompaction({
        threadKey: "-1001",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e5.seq!,
        supersedeIds: [],
        insertSummaries: [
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
        ],
      });

      // Verify empty summary on a later archive batch aborts cleanly without committing.
      const abortResult = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            archiveCalls.push(req);
            return archiveCalls.length === 1 ? "Intermediate archive" : "   ";
          },
        },
        "-1001",
        { maxChunkChars: 120 },
      );
      expect(abortResult).toEqual({
        compacted: false,
        reason: "empty-summary",
      });
      expect(store.getPromptSnapshot("-1001").epoch).toBe(2);

      archiveCalls.length = 0;
      const result = await compactThreadIfNeeded(
        store,
        {
          async summarize(req) {
            archiveCalls.push(req);
            return `Archive batch ${archiveCalls.length}`;
          },
        },
        "-1001",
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

      const snap = store.getPromptSnapshot("-1001");
      expect(snap.messages[0]!.content).toContain(
        `[Earlier background]\nArchive batch ${archiveCalls.length}`,
      );
      expect(snap.messages[0]!.content).toContain(
        `(Episode 1)\n${"4".repeat(70)}`,
      );
      expect(snap.messages[0]!.content).toContain(
        `(Episode 2)\n${"5".repeat(70)}`,
      );
      expect(snap.messages[0]!.content).not.toContain("1".repeat(70));
      expect(
        await compactThreadIfNeeded(
          store,
          {
            async summarize() {
              throw new Error("Should not re-compact immediately");
            },
          },
          "-1001",
          { maxChunkChars: 120 },
        ),
      ).toEqual({ compacted: false, reason: "within-budget" });
    } finally {
      store.close();
    }
  });

  test("supports soft thresholdRatio for chars and images while preserving hard default", async () => {
    const charStore = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 150,
      maxSummaryChars: 100,
    });
    try {
      // Total rendered length: "Alice: " (7) + 190 + "\n" (1) + "Bob: " (5) + 196 = 399 (< 400)
      charStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Alice: ${"A".repeat(190)}`,
        telegramMessageId: 1,
      });
      charStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Bob: ${"B".repeat(196)}`,
        telegramMessageId: 2,
      });
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 0.8 }),
      ).toBeNull();
      expect(charStore.planCompaction("-1001")).toBeNull();

      // Bump total rendered chars to exactly 400 (80% of 500).
      charStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "!",
        telegramMessageId: 3,
      });
      // Soft threshold triggers at >= 80%; default and invalid ratios stay hard (> 100%).
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 0.8 }),
      ).not.toBeNull();
      expect(charStore.planCompaction("-1001")).toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 1 }),
      ).toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 1.5 }),
      ).toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 0 }),
      ).toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: -0.5 }),
      ).toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: Number.NaN }),
      ).toBeNull();
      expect(
        charStore.planCompaction("-1001", {
          thresholdRatio: Number.POSITIVE_INFINITY,
        }),
      ).toBeNull();

      const softResult = await compactThreadIfNeeded(
        charStore,
        {
          async summarize() {
            return "- Compacted at soft threshold";
          },
        },
        "-1001",
        { thresholdRatio: 0.8 },
      );
      expect(softResult).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 0.8 }),
      ).toBeNull();
    } finally {
      charStore.close();
    }

    // Verify exact 100% hard threshold is NOT triggered (strictly > maxContextChars).
    const exactHardStore = new ChatThreadStore(":memory:", {
      maxContextChars: 100,
      retainContextChars: 50,
      maxSummaryChars: 0,
    });
    try {
      exactHardStore.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "A".repeat(49),
        telegramMessageId: 1,
      });
      exactHardStore.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "B".repeat(50),
        telegramMessageId: 2,
      });
      // Coalesced user content: 49 + "\n" (1) + 50 = 100
      expect(exactHardStore.planCompaction("-1002")).toBeNull();
      expect(
        exactHardStore.planCompaction("-1002", { thresholdRatio: 0.8 }),
      ).not.toBeNull();
    } finally {
      exactHardStore.close();
    }

    const imageCases: Array<{
      maxActiveImages: number;
      belowCount: number;
      triggerCount: number | null;
    }> = [
      { maxActiveImages: 10, belowCount: 7, triggerCount: 8 },
      { maxActiveImages: 5, belowCount: 3, triggerCount: 4 },
      { maxActiveImages: 2, belowCount: 1, triggerCount: 2 },
      // Single allowed image must never be evicted at soft threshold.
      { maxActiveImages: 1, belowCount: 1, triggerCount: null },
    ];

    for (const tc of imageCases) {
      const imgStore = new ChatThreadStore(":memory:", {
        maxContextChars: 100_000,
        retainContextChars: 50_000,
        maxSummaryChars: 10_000,
        maxActiveImages: tc.maxActiveImages,
        imageContextCharWeight: 10,
      });
      try {
        for (let i = 1; i <= tc.belowCount; i += 1) {
          appendTestImage(imgStore, "-1003", i);
        }
        // Extra text event so rows.length > 1 even when belowCount === 1.
        imgStore.appendEvent({
          threadKey: "-1003",
          kind: "message",
          role: "user",
          content: "hello",
          telegramMessageId: 999,
        });
        expect(
          imgStore.planCompaction("-1003", { thresholdRatio: 0.8 }),
        ).toBeNull();
        expect(imgStore.planCompaction("-1003")).toBeNull();

        if (tc.triggerCount !== null) {
          for (let i = tc.belowCount + 1; i <= tc.triggerCount; i += 1) {
            appendTestImage(imgStore, "-1003", i);
          }
          expect(
            imgStore.planCompaction("-1003", { thresholdRatio: 0.8 }),
          ).not.toBeNull();
          expect(imgStore.planCompaction("-1003")).toBeNull();
        }
      } finally {
        imgStore.close();
      }
    }
  });

  test("settles strictly below soft threshold in one pass even when retainContextChars + maxSummaryChars >= soft limit", async () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 1_000,
      retainContextChars: 650,
      maxSummaryChars: 200,
      maxRecentSummaries: 4,
    });

    try {
      // Seed enough messages to exceed 80% soft threshold (800) while staying under hard 1,000.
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
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Cara: ${"C".repeat(220)}`,
        telegramMessageId: 3,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: `Dan: ${"D".repeat(160)}`,
        telegramMessageId: 4,
      });
      expect(
        store.planCompaction("-1001", { thresholdRatio: 0.8 }),
      ).not.toBeNull();
      expect(store.planCompaction("-1001")).toBeNull();

      // Return a full-capacity summary (200 chars).
      const result = await compactThreadIfNeeded(
        store,
        {
          async summarize() {
            return "S".repeat(200);
          },
        },
        "-1001",
        { thresholdRatio: 0.8 },
      );
      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });

      // Must settle strictly below the 80% soft threshold in one pass (no thrashing).
      expect(store.planCompaction("-1001", { thresholdRatio: 0.8 })).toBeNull();
    } finally {
      store.close();
    }

    // Same invariant when maxSummaryChars = 0.
    const noSummaryStore = new ChatThreadStore(":memory:", {
      maxContextChars: 1_000,
      retainContextChars: 900,
      maxSummaryChars: 0,
    });
    try {
      for (let i = 1; i <= 5; i += 1) {
        noSummaryStore.appendEvent({
          threadKey: "-1002",
          kind: "message",
          role: "user",
          content: `U${i}: ${"X".repeat(170)}`,
          telegramMessageId: i,
        });
      }
      const res = await compactThreadIfNeeded(
        noSummaryStore,
        {
          async summarize() {
            throw new Error("Should not summarize when maxSummaryChars = 0");
          },
        },
        "-1002",
        { thresholdRatio: 0.8 },
      );
      expect(res).toEqual({ compacted: true, reason: "compacted", epoch: 2 });
      expect(
        noSummaryStore.planCompaction("-1002", { thresholdRatio: 0.8 }),
      ).toBeNull();
    } finally {
      noSummaryStore.close();
    }
  });

  test("supports emergency thresholdRatio > 1 for chars and images while compacting back to normal budget", async () => {
    expect(DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO).toBe(2);

    const charStore = new ChatThreadStore(":memory:", {
      maxContextChars: 500,
      retainContextChars: 200,
      maxSummaryChars: 100,
    });
    try {
      // Total rendered chars: 500 + "\n" (1) + 499 = 1000 (exactly 200% of 500).
      charStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "A".repeat(500),
        telegramMessageId: 1,
      });
      charStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "B".repeat(499),
        telegramMessageId: 2,
      });
      // Soft (0.8) and hard (undefined / 1) trigger, but emergency (2.0) is strict >.
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 0.8 }),
      ).not.toBeNull();
      expect(charStore.planCompaction("-1001")).not.toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 1 }),
      ).not.toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 2 }),
      ).toBeNull();

      // Bump to 1002 (> 1000): emergency compaction triggers and compacts back to normal retainContextChars.
      charStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "!",
        telegramMessageId: 3,
      });
      charStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "tail",
        telegramMessageId: 4,
      });
      const plan = charStore.planCompaction("-1001", { thresholdRatio: 2 });
      expect(plan).not.toBeNull();
      // Ratio 2.5 is still above total chars (~1007 <= 1250), so it does not trigger.
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 2.5 }),
      ).toBeNull();

      const result = await compactThreadIfNeeded(
        charStore,
        {
          async summarize() {
            return "- Compacted emergency overflow";
          },
        },
        "-1001",
        { thresholdRatio: 2 },
      );
      expect(result).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });
      const snap = charStore.getPromptSnapshot("-1001");
      const totalChars = snap.messages.reduce(
        (sum, msg) => sum + msg.content.length,
        0,
      );
      // Must compact down to normal healthy budget (<= maxContextChars, well below 2x).
      expect(totalChars).toBeLessThanOrEqual(500);
      expect(charStore.planCompaction("-1001")).toBeNull();
      expect(
        charStore.planCompaction("-1001", { thresholdRatio: 0.8 }),
      ).toBeNull();
    } finally {
      charStore.close();
    }

    // Emergency threshold for active images: maxActiveImages = 3, ratio = 2 -> triggers at > 6 (i.e. 7).
    const imgStore = new ChatThreadStore(":memory:", {
      maxContextChars: 100_000,
      retainContextChars: 50_000,
      maxSummaryChars: 10_000,
      maxActiveImages: 3,
      imageContextCharWeight: 10,
    });
    try {
      for (let i = 1; i <= 6; i += 1) {
        appendTestImage(imgStore, "-1002", i);
      }
      expect(imgStore.planCompaction("-1002")).not.toBeNull();
      expect(
        imgStore.planCompaction("-1002", { thresholdRatio: 2 }),
      ).toBeNull();

      appendTestImage(imgStore, "-1002", 7);
      expect(
        imgStore.planCompaction("-1002", { thresholdRatio: 2 }),
      ).not.toBeNull();

      const imgResult = await compactThreadIfNeeded(
        imgStore,
        {
          async summarize() {
            return "- Compacted image burst";
          },
        },
        "-1002",
        { thresholdRatio: 2 },
      );
      expect(imgResult).toEqual({
        compacted: true,
        reason: "compacted",
        epoch: 2,
      });
      // Retains baseRetainImageTarget = max(1, floor(3 * 0.5)) = 1, not multiplied by ratio.
      expect(imgStore.getThreadDetail("-1002")?.activeImages).toBe(1);
    } finally {
      imgStore.close();
    }
  });
});
