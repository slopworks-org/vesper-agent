import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatThreadStore, getThreadKey } from "./thread-store.ts";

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

  test("compacts in one batch jump preferring a user boundary without deleting events", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-compact-"));
    const dbPath = join(dir, "compact.sqlite");

    try {
      const store = new ChatThreadStore(dbPath, {
        maxContextChars: 100,
        retainContextChars: 50,
      });

      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "A".repeat(30),
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "B".repeat(30),
        telegramMessageId: 2,
      });
      store.appendEvent({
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

      // Total = 100 <= 100: stays in epoch 1
      const beforeCompact = store.getPromptSnapshot("-1001");
      expect(beforeCompact.epoch).toBe(1);
      expect(beforeCompact.messages).toHaveLength(4);

      // Push over maxContextChars: suffix C(25) + D(15) + E(10) = 50 <= 50, starts on user C
      store.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "E".repeat(10),
        telegramMessageId: 5,
      });

      const compacted = store.getPromptSnapshot("-1001");
      expect(compacted).toEqual({
        threadKey: "-1001",
        epoch: 2,
        messages: [
          { role: "user", content: "C".repeat(25) },
          { role: "assistant", content: "D".repeat(15) },
          { role: "user", content: "E".repeat(10) },
        ],
      });

      // Adding another short message stays in epoch 2 with stable prefix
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

  test("advances past assistant boundary to user boundary and never drops latest event", () => {
    const store = new ChatThreadStore(":memory:", {
      maxContextChars: 100,
      retainContextChars: 50,
    });

    try {
      store.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "U".repeat(30),
        telegramMessageId: 1,
      });
      store.appendEvent({
        threadKey: "-1002",
        kind: "assistant",
        role: "assistant",
        content: "A".repeat(40),
        telegramMessageId: 2,
      });
      store.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "L".repeat(80),
        telegramMessageId: 3,
      });

      // Latest event alone (80) > retainContextChars (50), must still be kept!
      const snap = store.getPromptSnapshot("-1002");
      expect(snap).toEqual({
        threadKey: "-1002",
        epoch: 2,
        messages: [{ role: "user", content: "L".repeat(80) }],
      });
    } finally {
      store.close();
    }
  });
});
