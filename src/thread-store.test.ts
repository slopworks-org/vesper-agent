import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChatThreadStore,
  DEFAULT_MAX_RECENT_SUMMARIES,
  getThreadKey,
} from "./thread-store.ts";

describe("getThreadKey", () => {
  test("returns chat id for regular group messages", () => {
    expect(getThreadKey({ chat: { id: -100123 } })).toBe("-100123");
    expect(
      getThreadKey({
        chat: { id: -100123 },
        is_topic_message: false,
        message_thread_id: 99,
      }),
    ).toBe("-100123");
  });

  test("includes message_thread_id for topic messages", () => {
    expect(
      getThreadKey({
        chat: { id: -100123 },
        is_topic_message: true,
        message_thread_id: 42,
      }),
    ).toBe("-100123:42");
  });
});

describe("ChatThreadStore", () => {
  test("validates store budget options", () => {
    expect(
      () => new ChatThreadStore(":memory:", { maxContextChars: 0 }),
    ).toThrow("maxContextChars");
    expect(
      () => new ChatThreadStore(":memory:", { retainContextChars: -1 }),
    ).toThrow("retainContextChars");
    expect(
      () => new ChatThreadStore(":memory:", { maxSummaryChars: -1 }),
    ).toThrow("maxSummaryChars");
    expect(
      () => new ChatThreadStore(":memory:", { maxRecentSummaries: 0 }),
    ).toThrow("maxRecentSummaries");
    expect(
      () => new ChatThreadStore(":memory:", { maxRecentSummaries: 1.5 }),
    ).toThrow("maxRecentSummaries");
    expect(DEFAULT_MAX_RECENT_SUMMARIES).toBe(4);
  });

  test("creates parent directories, enables WAL mode, and persists across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-store-"));
    const dbPath = join(dir, "nested", "vesper.sqlite");

    try {
      const store1 = new ChatThreadStore(dbPath);
      store1.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Hello",
        telegramMessageId: 1,
        senderId: 10,
        senderName: "Alice",
      });
      store1.close();

      const rawDb = new Database(dbPath, { readonly: true });
      const journalMode = rawDb
        .query<{ journal_mode: string }, []>("PRAGMA journal_mode;")
        .get();
      rawDb.close();
      expect(journalMode?.journal_mode.toLowerCase()).toBe("wal");

      const store2 = new ChatThreadStore(dbPath);
      const snapshot = store2.getPromptSnapshot("-1001");
      store2.close();

      expect(snapshot).toEqual({
        threadKey: "-1001",
        epoch: 1,
        messages: [{ role: "user", content: "Alice: Hello" }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deduplicates redelivered message events per thread while allowing edits", () => {
    const store = new ChatThreadStore(":memory:");
    try {
      const first = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Original",
        telegramMessageId: 50,
      });
      const duplicate = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: Mutated duplicate should be ignored",
        telegramMessageId: 50,
      });
      const sameIdOtherThread = store.appendEvent({
        threadKey: "-1001:7",
        kind: "message",
        role: "user",
        content: "Alice: Topic message 50",
        telegramMessageId: 50,
      });
      const edit1 = store.appendEvent({
        threadKey: "-1001",
        kind: "edit",
        role: "user",
        content: "Alice (edited): Updated",
        telegramMessageId: 50,
      });
      const edit2 = store.appendEvent({
        threadKey: "-1001",
        kind: "edit",
        role: "user",
        content: "Alice (edited): Updated again",
        telegramMessageId: 50,
      });

      expect(first.inserted).toBe(true);
      expect(duplicate).toEqual({ inserted: false, seq: null });
      expect(sameIdOtherThread.inserted).toBe(true);
      expect(edit1.inserted).toBe(true);
      expect(edit2.inserted).toBe(true);

      expect(store.getPromptSnapshot("-1001")).toEqual({
        threadKey: "-1001",
        epoch: 1,
        messages: [
          {
            role: "user",
            content:
              "Alice: Original\nAlice (edited): Updated\nAlice (edited): Updated again",
          },
        ],
      });
    } finally {
      store.close();
    }
  });

  test("coalesces user events and keeps prior turns byte-identical within an epoch", () => {
    const store = new ChatThreadStore(":memory:");
    try {
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Андрей: Привет",
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Борис: Прив, @bot",
        telegramMessageId: 2,
      });

      const turn1 = store.getPromptSnapshot("-1001");
      expect(turn1).toEqual({
        threadKey: "-1001",
        epoch: 1,
        messages: [
          { role: "user", content: "Андрей: Привет\nБорис: Прив, @bot" },
        ],
      });

      store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "Привет! Чем помочь?",
        telegramMessageId: 3,
        replyToMessageId: 2,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Андрей: Подскажи время",
        telegramMessageId: 4,
      });

      const turn2 = store.getPromptSnapshot("-1001");
      expect(turn2.epoch).toBe(1);
      expect(turn2.messages[0]).toEqual(turn1.messages[0]);
      expect(turn2.messages[1]).toEqual({
        role: "assistant",
        content: "Привет! Чем помочь?",
      });
      expect(turn2.messages[2]).toEqual({
        role: "user",
        content: "Андрей: Подскажи время",
      });
    } finally {
      store.close();
    }
  });

  test("getPromptSnapshot is a pure read and does not silently drop events over budget", () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 100,
      retainContextChars: 50,
    });

    try {
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "A".repeat(60),
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "B".repeat(60),
        telegramMessageId: 2,
      });

      const snap1 = store.getPromptSnapshot("-1001");
      const snap2 = store.getPromptSnapshot("-1001");

      expect(snap1.epoch).toBe(1);
      expect(snap1.messages).toEqual([
        { role: "user", content: "A".repeat(60) },
        { role: "assistant", content: "B".repeat(60) },
      ]);
      expect(snap2).toEqual(snap1);
    } finally {
      store.close();
    }
  });

  test("plans and commits compaction preferring a user boundary and preserves append-only rows across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-compact-"));
    const dbPath = join(dir, "compact.sqlite");

    try {
      const store = new ChatThreadStore(dbPath, {
        maxContextChars: 100,
        retainContextChars: 50,
        maxSummaryChars: 50,
      });

      const s1 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "A".repeat(30),
        telegramMessageId: 1,
      });
      const s2 = store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "B".repeat(30),
        telegramMessageId: 2,
      });
      const s3 = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "C".repeat(25),
        telegramMessageId: 3,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "D".repeat(15),
        telegramMessageId: 4,
      });

      // Total = 100 <= 100: no compaction needed
      expect(store.planCompaction("-1001")).toBeNull();

      // Push over maxContextChars: suffix C(25) + D(15) + E(10) = 50 <= 50, starts on user C
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "E".repeat(10),
        telegramMessageId: 5,
      });

      const plan = store.planCompaction("-1001");
      expect(plan).not.toBeNull();
      expect(plan?.expectedEpoch).toBe(1);
      expect(plan?.expectedStartSeq).toBe(s1.seq!);
      expect(plan?.nextStartSeq).toBe(s3.seq!);
      expect(plan?.evictedEvents).toEqual([
        { seq: s1.seq!, role: "user", content: "A".repeat(30) },
        { seq: s2.seq!, role: "assistant", content: "B".repeat(30) },
      ]);

      const commitResult = store.commitCompaction({
        threadKey: "-1001",
        expectedEpoch: plan!.expectedEpoch,
        expectedStartSeq: plan!.expectedStartSeq,
        nextStartSeq: plan!.nextStartSeq,
        supersedeIds: [],
        insertSummaries: [
          {
            tier: 1,
            seqFrom: s1.seq!,
            seqTo: s2.seq!,
            content: "- A and B talked.",
          },
        ],
      });
      expect(commitResult).toEqual({ committed: true, epoch: 2 });

      const compacted = store.getPromptSnapshot("-1001");
      expect(compacted).toEqual({
        threadKey: "-1001",
        epoch: 2,
        messages: [
          {
            role: "user",
            content: [
              "[Conversation memory — earlier messages compacted for context]",
              "[Recent episodes (oldest to newest)]",
              "(Episode 1)",
              "- A and B talked.",
              "[End of conversation memory]",
              "",
              "C".repeat(25),
            ].join("\n"),
          },
          { role: "assistant", content: "D".repeat(15) },
          { role: "user", content: "E".repeat(10) },
        ],
      });

      // Adding another short message stays in epoch 2 with byte-identical prefix
      store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "F".repeat(10),
        telegramMessageId: 6,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "G".repeat(10),
        telegramMessageId: 7,
      });

      const nextTurn = store.getPromptSnapshot("-1001");
      expect(nextTurn.epoch).toBe(2);
      expect(nextTurn.messages.slice(0, 3)).toEqual(compacted.messages);
      store.close();

      // Reopen store and verify chat_compactions + snapshot persist across restarts
      const reopened = new ChatThreadStore(dbPath, {
        maxContextChars: 100,
        retainContextChars: 50,
        maxSummaryChars: 50,
      });
      expect(reopened.getPromptSnapshot("-1001")).toEqual(nextTurn);
      reopened.close();

      // Verify append-only invariant: all 7 rows remain in chat_events
      const rawDb = new Database(dbPath, { readonly: true });
      const countRow = rawDb
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM chat_events",
        )
        .get();
      rawDb.close();
      expect(countRow?.count).toBe(7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("never drops latest event when planning compaction even if it exceeds retainTarget", () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 100,
      retainContextChars: 50,
      maxSummaryChars: 0,
    });

    try {
      const s1 = store.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "U".repeat(30),
        telegramMessageId: 1,
      });
      const s2 = store.appendEvent({
        threadKey: "-1002",
        kind: "assistant",
        role: "assistant",
        content: "A".repeat(40),
        telegramMessageId: 2,
      });
      const s3 = store.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "L".repeat(80),
        telegramMessageId: 3,
      });

      const plan = store.planCompaction("-1002");
      expect(plan).not.toBeNull();
      expect(plan?.nextStartSeq).toBe(s3.seq!);
      expect(plan?.evictedEvents.map((e) => e.seq)).toEqual([s1.seq!, s2.seq!]);

      const commit = store.commitCompaction({
        threadKey: "-1002",
        expectedEpoch: plan!.expectedEpoch,
        expectedStartSeq: plan!.expectedStartSeq,
        nextStartSeq: plan!.nextStartSeq,
        supersedeIds: [],
        insertSummaries: [],
      });
      expect(commit).toEqual({ committed: true, epoch: 2 });

      expect(store.getPromptSnapshot("-1002")).toEqual({
        threadKey: "-1002",
        epoch: 2,
        messages: [{ role: "user", content: "L".repeat(80) }],
      });
    } finally {
      store.close();
    }
  });

  test("formats Tier 2 archive before chronological Tier 1 episodes and handles leading-assistant tail", () => {
    const store = new ChatThreadStore(":memory:");

    try {
      const e1 = store.appendEvent({
        threadKey: "-1003",
        kind: "message",
        role: "user",
        content: "Alice: Old msg",
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1003",
        kind: "assistant",
        role: "assistant",
        content: "Assistant tail",
        telegramMessageId: 2,
      });
      store.appendEvent({
        threadKey: "-1003",
        kind: "message",
        role: "user",
        content: "Bob: New msg",
        telegramMessageId: 3,
      });

      const commit = store.commitCompaction({
        threadKey: "-1003",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e2.seq!,
        supersedeIds: [],
        insertSummaries: [
          {
            tier: 1,
            seqFrom: 2,
            seqTo: 3,
            content: "- Second episode",
          },
          {
            tier: 2,
            seqFrom: 1,
            seqTo: 1,
            content: "- Distant background",
          },
          {
            tier: 1,
            seqFrom: 1,
            seqTo: 2,
            content: "- First episode",
          },
        ],
      });
      expect(commit).toEqual({ committed: true, epoch: 2 });

      const snapshot = store.getPromptSnapshot("-1003");
      expect(snapshot.messages).toEqual([
        {
          role: "user",
          content: [
            "[Conversation memory — earlier messages compacted for context]",
            "[Earlier background]",
            "- Distant background",
            "",
            "[Recent episodes (oldest to newest)]",
            "(Episode 1)",
            "- First episode",
            "",
            "(Episode 2)",
            "- Second episode",
            "[End of conversation memory]",
          ].join("\n"),
        },
        { role: "assistant", content: "Assistant tail" },
        { role: "user", content: "Bob: New msg" },
      ]);
    } finally {
      store.close();
    }
  });

  test("rejects stale commitCompaction on optimistic concurrency conflict and keeps superseded compactions append-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-conflict-"));
    const dbPath = join(dir, "conflict.sqlite");

    try {
      const store = new ChatThreadStore(dbPath);
      const e1 = store.appendEvent({
        threadKey: "-1004",
        kind: "message",
        role: "user",
        content: "Alice: One",
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1004",
        kind: "message",
        role: "user",
        content: "Bob: Two",
        telegramMessageId: 2,
      });
      const e3 = store.appendEvent({
        threadKey: "-1004",
        kind: "message",
        role: "user",
        content: "Cara: Three",
        telegramMessageId: 3,
      });

      const firstCommit = store.commitCompaction({
        threadKey: "-1004",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e2.seq!,
        supersedeIds: [],
        insertSummaries: [
          { tier: 1, seqFrom: e1.seq!, seqTo: e1.seq!, content: "- Ep 1" },
        ],
      });
      expect(firstCommit).toEqual({ committed: true, epoch: 2 });

      // Stale epoch conflict
      const staleEpochCommit = store.commitCompaction({
        threadKey: "-1004",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e3.seq!,
        supersedeIds: [],
        insertSummaries: [
          { tier: 1, seqFrom: e1.seq!, seqTo: e2.seq!, content: "- Stale" },
        ],
      });
      expect(staleEpochCommit).toEqual({ committed: false, epoch: 2 });

      // Stale start_seq conflict
      const staleSeqCommit = store.commitCompaction({
        threadKey: "-1004",
        expectedEpoch: 2,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e3.seq!,
        supersedeIds: [],
        insertSummaries: [
          { tier: 1, seqFrom: e1.seq!, seqTo: e2.seq!, content: "- Stale" },
        ],
      });
      expect(staleSeqCommit).toEqual({ committed: false, epoch: 2 });

      // Supersede active episode cleanly in epoch 3
      const plan = store.planCompaction("-1004");
      expect(plan).toBeNull();
      const rawDbForId = new Database(dbPath, { readonly: true });
      const activeRow = rawDbForId
        .query<{ id: number }, []>(
          "SELECT id FROM chat_compactions WHERE thread_key = '-1004' AND superseded_epoch IS NULL",
        )
        .get();
      rawDbForId.close();

      const secondCommit = store.commitCompaction({
        threadKey: "-1004",
        expectedEpoch: 2,
        expectedStartSeq: e2.seq!,
        nextStartSeq: e3.seq!,
        supersedeIds: [activeRow!.id],
        insertSummaries: [
          { tier: 2, seqFrom: e1.seq!, seqTo: e2.seq!, content: "- Archive" },
        ],
      });
      expect(secondCommit).toEqual({ committed: true, epoch: 3 });

      expect(store.getPromptSnapshot("-1004").messages).toEqual([
        {
          role: "user",
          content: [
            "[Conversation memory — earlier messages compacted for context]",
            "[Earlier background]",
            "- Archive",
            "[End of conversation memory]",
            "",
            "Cara: Three",
          ].join("\n"),
        },
      ]);
      store.close();

      // Verify superseded compaction row was preserved in SQLite
      const rawDb = new Database(dbPath, { readonly: true });
      const rows = rawDb
        .query<
          {
            tier: number;
            created_epoch: number;
            superseded_epoch: number | null;
          },
          []
        >(
          "SELECT tier, created_epoch, superseded_epoch FROM chat_compactions ORDER BY id ASC",
        )
        .all();
      rawDb.close();

      expect(rows).toEqual([
        { tier: 1, created_epoch: 2, superseded_epoch: 3 },
        { tier: 2, created_epoch: 3, superseded_epoch: null },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("accounts for coalescing newline separators across consecutive user events when planning compaction", () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 100,
      retainContextChars: 60,
      maxSummaryChars: 0,
    });

    try {
      for (let i = 1; i <= 60; i += 1) {
        store.appendEvent({
          threadKey: "-1005",
          kind: "message",
          role: "user",
          content: "a",
          telegramMessageId: i,
        });
      }

      const plan = store.planCompaction("-1005");
      expect(plan).not.toBeNull();
      expect(plan?.evictedEvents).toHaveLength(30);

      const commit = store.commitCompaction({
        threadKey: "-1005",
        expectedEpoch: plan!.expectedEpoch,
        expectedStartSeq: plan!.expectedStartSeq,
        nextStartSeq: plan!.nextStartSeq,
        supersedeIds: [],
        insertSummaries: [],
      });
      expect(commit).toEqual({ committed: true, epoch: 2 });

      const snapshot = store.getPromptSnapshot("-1005");
      expect(snapshot.messages).toHaveLength(1);
      // 30 retained 1-char user messages joined by 29 "\n" separators = 59 chars <= 60
      expect(snapshot.messages[0]!.content.length).toBe(59);
      expect(store.planCompaction("-1005")).toBeNull();
    } finally {
      store.close();
    }
  });

  test("enforces unique active Tier 2 archive per thread and deterministic episode tie-breaking by id", () => {
    const store = new ChatThreadStore(":memory:");

    try {
      const e1 = store.appendEvent({
        threadKey: "-1006",
        kind: "message",
        role: "user",
        content: "Alice: First",
        telegramMessageId: 1,
      });
      const e2 = store.appendEvent({
        threadKey: "-1006",
        kind: "message",
        role: "user",
        content: "Bob: Second",
        telegramMessageId: 2,
      });

      const firstCommit = store.commitCompaction({
        threadKey: "-1006",
        expectedEpoch: 1,
        expectedStartSeq: e1.seq!,
        nextStartSeq: e2.seq!,
        supersedeIds: [],
        insertSummaries: [
          { tier: 2, seqFrom: e1.seq!, seqTo: e1.seq!, content: "- Archive 1" },
          {
            tier: 1,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "- Tie episode A",
          },
          {
            tier: 1,
            seqFrom: e1.seq!,
            seqTo: e1.seq!,
            content: "- Tie episode B",
          },
        ],
      });
      expect(firstCommit).toEqual({ committed: true, epoch: 2 });

      // Attempting to insert a second active Tier 2 archive without superseding the first must fail and roll back.
      expect(() =>
        store.commitCompaction({
          threadKey: "-1006",
          expectedEpoch: 2,
          expectedStartSeq: e2.seq!,
          nextStartSeq: e2.seq!,
          supersedeIds: [],
          insertSummaries: [
            {
              tier: 2,
              seqFrom: e1.seq!,
              seqTo: e2.seq!,
              content: "- Duplicate archive",
            },
          ],
        }),
      ).toThrow();

      const snapshot = store.getPromptSnapshot("-1006");
      expect(snapshot.epoch).toBe(2);
      expect(snapshot.messages[0]!.content).toBe(
        [
          "[Conversation memory — earlier messages compacted for context]",
          "[Earlier background]",
          "- Archive 1",
          "",
          "[Recent episodes (oldest to newest)]",
          "(Episode 1)",
          "- Tie episode A",
          "",
          "(Episode 2)",
          "- Tie episode B",
          "[End of conversation memory]",
          "",
          "Bob: Second",
        ].join("\n"),
      );
    } finally {
      store.close();
    }
  });

  test("validates image budget options and stores attachments atomically without duplicating on dedup", () => {
    expect(
      () => new ChatThreadStore(":memory:", { maxActiveImages: 0 }),
    ).toThrow("maxActiveImages");
    expect(
      () => new ChatThreadStore(":memory:", { imageContextCharWeight: -1 }),
    ).toThrow("imageContextCharWeight");

    const store = new ChatThreadStore(":memory:");
    try {
      const first = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: [photo] Look",
        telegramMessageId: 10,
        attachments: [
          {
            kind: "photo",
            fileId: "f1",
            fileUniqueId: "u1",
            mimeType: "image/jpeg",
            width: 800,
            height: 600,
            fileSize: 12_345,
            hasSpoiler: true,
          },
        ],
      });
      const dup = store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: [photo] Duplicate",
        telegramMessageId: 10,
        attachments: [
          {
            kind: "photo",
            fileId: "f-dup",
            fileUniqueId: "u-dup",
          },
        ],
      });

      expect(first.inserted).toBe(true);
      expect(dup).toEqual({ inserted: false, seq: null });
      expect(store.hasActiveEventWithAttachments("-1001", 10)).toBe(true);
      expect(store.hasActiveEventWithAttachments("-1001", 99)).toBe(false);

      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Bob: Plain text follow-up",
        telegramMessageId: 11,
      });

      const snapshot = store.getPromptSnapshot("-1001");
      expect(snapshot.messages).toEqual([
        {
          role: "user",
          content: "Alice: [photo] Look\nBob: Plain text follow-up",
          parts: [
            { type: "text", text: "Alice: [photo] Look" },
            {
              type: "image",
              attachment: {
                id: 1,
                eventSeq: first.seq!,
                telegramMessageId: 10,
                kind: "photo",
                fileId: "f1",
                fileUniqueId: "u1",
                mimeType: "image/jpeg",
                fileName: undefined,
                width: 800,
                height: 600,
                fileSize: 12_345,
                hasSpoiler: true,
                mediaGroupId: undefined,
              },
            },
            { type: "text", text: "Bob: Plain text follow-up" },
          ],
        },
      ]);
    } finally {
      store.close();
    }
  });

  test("triggers compaction on maxActiveImages, evicts old images, and updates hasActiveEventWithAttachments", () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 50_000,
      retainContextChars: 25_000,
      maxSummaryChars: 4_000,
      maxActiveImages: 4,
      imageContextCharWeight: 100,
    });

    try {
      const seqs: number[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const res = store.appendEvent({
          threadKey: "-1002",
          kind: "message",
          role: "user",
          content: `Alice: [photo] img ${i}`,
          telegramMessageId: i,
          attachments: [
            {
              kind: "photo",
              fileId: `f-${i}`,
              fileUniqueId: `u-${i}`,
            },
          ],
        });
        seqs.push(res.seq!);
      }

      const plan = store.planCompaction("-1002");
      expect(plan).not.toBeNull();
      // maxActiveImages=4 -> retainImageTarget = floor(4 * 0.5) = 2, so 3 images evicted, 2 retained.
      expect(plan!.evictedEvents).toHaveLength(3);
      expect(plan!.nextStartSeq).toBe(seqs[3]!);

      const committed = store.commitCompaction({
        threadKey: "-1002",
        expectedEpoch: plan!.expectedEpoch,
        expectedStartSeq: plan!.expectedStartSeq,
        nextStartSeq: plan!.nextStartSeq,
        supersedeIds: [],
        insertSummaries: [
          {
            tier: 1,
            seqFrom: seqs[0]!,
            seqTo: seqs[2]!,
            content: "- Alice shared images 1-3.",
          },
        ],
      });
      expect(committed).toEqual({ committed: true, epoch: 2 });
      expect(store.hasActiveEventWithAttachments("-1002", 1)).toBe(false);
      expect(store.hasActiveEventWithAttachments("-1002", 4)).toBe(true);

      const snapshot = store.getPromptSnapshot("-1002");
      expect(snapshot.messages[0]!.parts?.[0]).toEqual({
        type: "text",
        text: expect.stringContaining("[Conversation memory"),
      });
      const remainingImages =
        snapshot.messages[0]!.parts?.filter((p) => p.type === "image") ?? [];
      expect(remainingImages).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("attachToEvent appends attachments to an existing event atomically with monotonic sort_order", () => {
    const store = new ChatThreadStore(":memory:");
    try {
      const inserted = store.appendEvent({
        threadKey: "-1003",
        kind: "message",
        role: "user",
        content: "Alice: [photo] Look",
        telegramMessageId: 42,
        attachments: [
          {
            kind: "photo",
            fileId: "first-f",
            fileUniqueId: "first-u",
          },
        ],
      });

      store.attachToEvent(inserted.seq!, [
        {
          kind: "photo",
          fileId: "replied-f",
          fileUniqueId: "replied-u",
        },
      ]);

      const snapshot = store.getPromptSnapshot("-1003");
      expect(snapshot.messages[0]?.parts).toHaveLength(3);
      expect(
        snapshot.messages[0]?.parts
          ?.filter((p) => p.type === "image")
          .map((p) => p.attachment.fileUniqueId),
      ).toEqual(["first-u", "replied-u"]);

      expect(() =>
        store.attachToEvent(999_999, [
          { kind: "photo", fileId: "missing", fileUniqueId: "u-missing" },
        ]),
      ).toThrow("missing event seq");
    } finally {
      store.close();
    }
  });

  test("listKnownUsers deduplicates users, uses latest non-null name, excludes synthetic IDs and assistant rows, and respects limit", () => {
    const store = new ChatThreadStore(":memory:");
    try {
      // User 101: earlier name, then newer name, then newer message with null name
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Alice: first",
        telegramMessageId: 1,
        senderId: 101,
        senderName: "Alice Old",
        createdAt: 1_000,
      });
      store.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "Alice New: second",
        telegramMessageId: 2,
        senderId: 101,
        senderName: "Alice New",
        createdAt: 2_000,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "edit",
        role: "user",
        content: "Alice New (edited): edit",
        telegramMessageId: 1,
        senderId: 101,
        createdAt: 5_000,
      });

      // User 202: seen between 2000 and 5000
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Bob: hi",
        telegramMessageId: 3,
        senderId: 202,
        senderName: "Bob",
        createdAt: 3_500,
      });

      // User 303: no senderName ever provided
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "User: anon name",
        telegramMessageId: 4,
        senderId: 303,
        createdAt: 1_500,
      });

      // Synthetic Telegram IDs, null/non-positive senderId, and assistant events must be excluded
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Channel: auto",
        telegramMessageId: 5,
        senderId: 777_000,
        senderName: "Telegram",
        createdAt: 9_000,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Channel Bot: post",
        telegramMessageId: 6,
        senderId: 136_817_688,
        senderName: "Channel",
        createdAt: 9_100,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "Admin: anon",
        telegramMessageId: 7,
        senderId: 1_087_968_824,
        senderName: "GroupAnonymousBot",
        createdAt: 9_200,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "NoId: test",
        telegramMessageId: 8,
        senderId: 0,
        senderName: "Zero",
        createdAt: 9_300,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "Assistant reply",
        telegramMessageId: 9,
        senderId: 999,
        senderName: "Vesper",
        createdAt: 9_400,
      });

      expect(store.listKnownUsers()).toEqual([
        { userId: 101, senderName: "Alice New", lastSeenAt: 5_000 },
        { userId: 202, senderName: "Bob", lastSeenAt: 3_500 },
        { userId: 303, senderName: null, lastSeenAt: 1_500 },
      ]);

      expect(store.listKnownUsers(2)).toEqual([
        { userId: 101, senderName: "Alice New", lastSeenAt: 5_000 },
        { userId: 202, senderName: "Bob", lastSeenAt: 3_500 },
      ]);
    } finally {
      store.close();
    }
  });
});
