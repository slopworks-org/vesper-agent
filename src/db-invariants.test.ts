import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeSettingsStore } from "./admin/settings-store.ts";
import { LATEST_SCHEMA_VERSION, migrateDatabase } from "./db-migrations.ts";
import { DEFAULT_KARMA_POLICY, KarmaStore } from "./karma-store.ts";
import { McpServerStore } from "./mcp-store.ts";
import { ProactiveTriggerStore } from "./proactive-store.ts";
import { ReminderStore } from "./reminder-store.ts";
import {
  configureSqliteConnection,
  runReadTransaction,
  runWriteTransaction,
} from "./sqlite-helpers.ts";
import { ChatThreadStore } from "./thread-store.ts";

interface AllStores {
  threadStore: ChatThreadStore;
  reminderStore: ReminderStore;
  karmaStore: KarmaStore;
  proactiveStore: ProactiveTriggerStore;
  mcpStore: McpServerStore;
  settingsStore: RuntimeSettingsStore;
  db: Database;
}

function initAllStores(
  dbPath = ":memory:",
  nowMs = 1_750_000_000_000,
): AllStores {
  const threadStore = new ChatThreadStore(dbPath);
  const db = threadStore.getDatabase();
  const reminderStore = new ReminderStore(db, () => nowMs);
  const karmaStore = new KarmaStore(db, () => nowMs);
  const proactiveStore = new ProactiveTriggerStore(db, { nowMs: () => nowMs });
  const mcpStore = new McpServerStore(db, () => nowMs);
  const settingsStore = new RuntimeSettingsStore(db);
  return {
    threadStore,
    reminderStore,
    karmaStore,
    proactiveStore,
    mcpStore,
    settingsStore,
    db,
  };
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts")
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "vesper-db-invariants-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("DB invariants", () => {
  test("configures WAL, NORMAL synchronous, busy_timeout >= 5000, and foreign_keys = ON on file-backed DB", () => {
    withTempDir((dir) => {
      const store = new ChatThreadStore(join(dir, "vesper.sqlite"));
      try {
        const db = store.getDatabase();
        expect(
          db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys;").get()
            ?.foreign_keys,
        ).toBe(1);
        expect(
          db
            .query<{ journal_mode: string }, []>("PRAGMA journal_mode;")
            .get()
            ?.journal_mode.toLowerCase(),
        ).toBe("wal");
        expect(
          db.query<{ synchronous: number }, []>("PRAGMA synchronous;").get()
            ?.synchronous,
        ).toBe(1);
        const busyTimeout = db
          .query<{ timeout: number }, []>("PRAGMA busy_timeout;")
          .get()?.timeout;
        expect(busyTimeout).toBeGreaterThanOrEqual(5000);
      } finally {
        store.close();
      }
    });
  });

  test("every user table has a PRIMARY KEY, is STRICT, sets user_version, and every FK has ON DELETE action plus non-partial covering index", () => {
    const stores = initAllStores();
    try {
      const { db } = stores;
      expect(
        db.query<{ user_version: number }, []>("PRAGMA user_version;").get()
          ?.user_version,
      ).toBe(LATEST_SCHEMA_VERSION);

      const tableRows = db
        .query<{ name: string; sql: string }, []>(
          "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
      const tables = tableRows.map((r) => r.name);

      expect(tables).toEqual(
        expect.arrayContaining([
          "bot_settings",
          "chat_compactions",
          "chat_event_attachments",
          "chat_event_voices",
          "chat_events",
          "chat_threads",
          "karma_evaluation_logs",
          "karma_events",
          "mcp_servers",
          "proactive_trigger_logs",
          "reminders",
          "user_karma",
        ]),
      );

      for (const row of tableRows) {
        expect(
          /\bSTRICT\s*$/i.test(row.sql),
          `Table ${row.name} must be declared STRICT`,
        ).toBe(true);
      }

      // Verify SQLite actually enforces STRICT storage typing
      expect(() =>
        db.run(
          "INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at) VALUES ('strict-test', 'not-a-number', 1, 100)",
        ),
      ).toThrow(/cannot store TEXT value in INTEGER column/i);

      for (const table of tables) {
        const cols = db
          .query<{ name: string; pk: number }, []>(
            `PRAGMA table_info(${table})`,
          )
          .all();
        expect(cols.some((c) => c.pk > 0)).toBe(true);

        const fks = db
          .query<
            {
              id: number;
              seq: number;
              table: string;
              from: string;
              to: string;
              on_delete: string;
            },
            []
          >(`PRAGMA foreign_key_list(${table})`)
          .all();

        if (fks.length === 0) continue;

        const fkGroups = new Map<
          number,
          { onDelete: string; cols: string[] }
        >();
        for (const fk of fks.toSorted((a, b) => a.id - b.id || a.seq - b.seq)) {
          const group = fkGroups.get(fk.id);
          if (group) {
            group.cols.push(fk.from);
          } else {
            fkGroups.set(fk.id, { onDelete: fk.on_delete, cols: [fk.from] });
          }
        }

        const nonPartialIndexCols: string[][] = [];
        const indexes = db
          .query<{ name: string; partial: number }, []>(
            `PRAGMA index_list(${table})`,
          )
          .all();
        for (const idx of indexes) {
          if (idx.partial !== 0) continue;
          const idxCols = db
            .query<{ name: string | null; seqno: number }, []>(
              `PRAGMA index_info(${idx.name})`,
            )
            .all()
            .toSorted((a, b) => a.seqno - b.seqno)
            .map((c) => c.name ?? "");
          nonPartialIndexCols.push(idxCols);
        }

        for (const [, fkGroup] of fkGroups) {
          expect(fkGroup.onDelete).not.toBe("NO ACTION");
          const hasCoveringIndex = nonPartialIndexCols.some((idxCols) =>
            fkGroup.cols.every((col, i) => idxCols[i] === col),
          );
          expect(
            hasCoveringIndex,
            `Table ${table} FK (${fkGroup.cols.join(", ")}) missing non-partial leading index`,
          ).toBe(true);
        }
      }
    } finally {
      stores.threadStore.close();
    }
  });

  test("populated database exercising all stores passes foreign_key_check and integrity_check", () => {
    const now = 1_750_000_000_000;
    const stores = initAllStores(":memory:", now);
    try {
      const e1 = stores.threadStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "hello",
        telegramMessageId: 1,
        senderId: 42,
        senderName: "Alice",
        chatTitle: "Main",
        createdAt: now,
        isTrigger: true,
      });
      expect(e1.inserted).toBe(true);
      stores.threadStore.attachToEvent(e1.seq!, [
        {
          kind: "photo",
          fileId: "f1",
          fileUniqueId: "u1",
          sourceRole: "primary",
        },
      ]);
      stores.threadStore.attachVoicesToEvent(e1.seq!, [
        {
          fileId: "v1",
          fileUniqueId: "vu1",
          duration: 5,
          sourceRole: "primary",
        },
      ]);
      const e2 = stores.threadStore.appendEvent({
        threadKey: "-1001",
        kind: "assistant",
        role: "assistant",
        content: "hi!",
        createdAt: now + 1000,
      });
      const plan = stores.threadStore.planCompaction("-1001");
      expect(plan).toBeNull();
      stores.threadStore.commitCompaction({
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
            content: "User said hello",
          },
        ],
      });

      const clearEv = stores.threadStore.appendEvent({
        threadKey: "-1002",
        kind: "message",
        role: "user",
        content: "temp",
        telegramMessageId: 1,
        createdAt: now,
      });
      stores.threadStore.attachToEvent(clearEv.seq!, [
        { kind: "photo", fileId: "cf1", fileUniqueId: "cu1" },
      ]);
      stores.threadStore.attachVoicesToEvent(clearEv.seq!, [
        { fileId: "cv1", fileUniqueId: "cvu1", duration: 3 },
      ]);
      expect(stores.threadStore.clearThread("-1002").cleared).toBe(true);
      expect(
        stores.db
          .query<{ count: number }, [number]>(
            "SELECT COUNT(*) AS count FROM chat_event_attachments WHERE event_seq = ?",
          )
          .get(clearEv.seq!)?.count,
      ).toBe(0);
      expect(
        stores.db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM chat_event_voices WHERE thread_key = '-1002'",
          )
          .get()?.count,
      ).toBe(0);

      const r1 = stores.reminderStore.create({
        threadKey: "-1001",
        chatId: -1001,
        message: "check",
        dueAt: now,
      });
      const claimed = stores.reminderStore.claimDue(now, 10);
      expect(claimed).toHaveLength(1);
      expect(
        stores.reminderStore.markSent(r1.id, claimed[0]!.claimToken, now),
      ).toBe(true);
      const r2 = stores.reminderStore.create({
        threadKey: "-1001",
        chatId: -1001,
        message: "cancel me",
        dueAt: now + 10_000,
      });
      expect(
        stores.reminderStore.cancel(r2.id, { allowAnyUser: true }),
      ).toEqual({
        cancelled: true,
      });

      stores.karmaStore.recordOffense(
        {
          userId: 42,
          senderName: "Alice",
          threadKey: "-1001",
          severity: "severe",
          category: "insult",
          confidence: 0.9,
          excerpt: "bad",
        },
        DEFAULT_KARMA_POLICY,
        now,
      );
      stores.karmaStore.adjustUser(
        { userId: 42, delta: -10, note: "manual" },
        DEFAULT_KARMA_POLICY,
        now,
      );
      stores.karmaStore.resetUser(
        { userId: 42, note: "reset" },
        DEFAULT_KARMA_POLICY,
        now,
      );
      stores.karmaStore.recordEvaluationLog(
        {
          threadKey: "-1001",
          userId: 42,
          mode: "hybrid",
          outcome: "gate_skipped",
        },
        now,
      );

      stores.proactiveStore.record({
        threadKey: "-1001",
        chatId: -1001,
        messageExcerpt: "hi",
        action: "silent",
        outcome: "silent",
        probabilities: {
          react: 0.1,
          reply_world: 0.1,
          reply_memory: 0.1,
          reply_social: 0.1,
        },
      });

      const server = stores.mcpStore.create({
        name: "Test MCP",
        url: "https://example.com/mcp",
      });
      stores.mcpStore.update(server.id, { enabled: false });

      stores.settingsStore.update({ maxContextChars: 80_000 });

      expect(stores.db.query("PRAGMA foreign_key_check;").all()).toEqual([]);
      expect(
        stores.db
          .query<{ integrity_check: string }, []>("PRAGMA integrity_check;")
          .get()?.integrity_check,
      ).toBe("ok");
    } finally {
      stores.threadStore.close();
    }
  });

  test("rejects invalid FK orphans and CHECK constraint violations directly in SQLite", () => {
    const stores = initAllStores();
    try {
      const { db } = stores;
      const now = 1_750_000_000_000;

      // Seed valid parent rows for child constraint tests
      const ev = stores.threadStore.appendEvent({
        threadKey: "-1001",
        kind: "message",
        role: "user",
        content: "valid",
        createdAt: now,
      });
      db.run(
        "INSERT INTO user_karma (user_id, score, score_updated_at, updated_at) VALUES (1, 100, ?, ?)",
        [now, now],
      );

      // FK orphan rejections
      expect(() =>
        db.run(
          "INSERT INTO chat_events (thread_key, kind, role, content, created_at) VALUES ('missing', 'message', 'user', 'x', ?)",
          [now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO chat_event_attachments (event_seq, kind, file_id, file_unique_id) VALUES (99999, 'photo', 'f', 'u')",
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO chat_event_voices (event_seq, thread_key, file_id, file_unique_id, duration, created_at, updated_at) VALUES (99999, '-1001', 'f', 'u', 1, ?, ?)",
          [now, now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO chat_event_voices (event_seq, thread_key, file_id, file_unique_id, duration, created_at, updated_at) VALUES (?, 'missing-thread', 'f', 'u', 1, ?, ?)",
          [ev.seq!, now, now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO chat_compactions (thread_key, tier, seq_from, seq_to, content, created_epoch, created_at) VALUES ('missing', 1, 1, 1, 'x', 1, ?)",
          [now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO karma_events (user_id, kind, delta, score_after, created_at) VALUES (99999, 'offense', -10, 90, ?)",
          [now],
        ),
      ).toThrow();

      // CHECK constraint rejections
      expect(() =>
        db.run(
          "INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at) VALUES ('bad-epoch', 0, 1, ?)",
          [now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO chat_compactions (thread_key, tier, seq_from, seq_to, content, created_epoch, created_at) VALUES ('-1001', 1, 5, 2, 'bad range', 1, ?)",
          [now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO user_karma (user_id, score, score_updated_at, updated_at) VALUES (2, 101, ?, ?)",
          [now, now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO user_karma (user_id, score, score_updated_at, blocked_until, permanently_blocked, updated_at) VALUES (3, 0, ?, ?, 1, ?)",
          [now, now + 1000, now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO karma_events (user_id, kind, delta, score_after, created_at) VALUES (1, 'invalid_kind', 0, 100, ?)",
          [now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO karma_evaluation_logs (created_at, thread_key, user_id, mode, outcome) VALUES (?, '-1001', 1, 'hybrid', 'bad_outcome')",
          [now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO proactive_trigger_logs (thread_key, chat_id, message_excerpt, action, outcome, prob_react, prob_world, prob_memory, prob_social, created_at) VALUES ('-1001', -1001, 'x', 'bad_action', 'silent', 0, 0, 0, 0, ?)",
          [now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO reminders (thread_key, chat_id, message, due_at, status, created_at, updated_at, delivered_at) VALUES ('-1001', -1001, 'x', ?, 'sent', ?, ?, NULL)",
          [now, now, now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO reminders (thread_key, chat_id, message, due_at, status, created_at, updated_at, claim_token) VALUES ('-1001', -1001, 'x', ?, 'pending', ?, ?, 'tok')",
          [now, now, now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO mcp_servers (id, name, url, timeout_ms, created_at, updated_at) VALUES ('s1', 'n', 'https://example.com', 500, ?, ?)",
          [now, now],
        ),
      ).toThrow();
      expect(() =>
        db.run(
          "INSERT INTO bot_settings (key, value_json, updated_at) VALUES ('model', '{not json', ?)",
          [now],
        ),
      ).toThrow();
    } finally {
      stores.threadStore.close();
    }
  });

  test("runWriteTransaction uses BEGIN IMMEDIATE and rejects async/thenable callbacks with rollback", () => {
    withTempDir((dir) => {
      const dbPath = join(dir, "tx.sqlite");
      const db1 = new Database(dbPath);
      const db2 = new Database(dbPath);
      try {
        configureSqliteConnection(db1);
        configureSqliteConnection(db2);
        db2.run("PRAGMA busy_timeout = 0;");
        db1.run("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT NOT NULL);");

        // BEGIN IMMEDIATE acquires the write lock immediately before any write statement runs
        runWriteTransaction(db1, () => {
          expect(db1.inTransaction).toBe(true);
          expect(() =>
            db2.run("INSERT INTO t (val) VALUES ('contend')"),
          ).toThrow();
        });

        // Async callback inside write transaction throws and rolls back prior writes
        expect(() =>
          runWriteTransaction(db1, () => {
            db1.run("INSERT INTO t (val) VALUES ('should_rollback')");
            return Promise.resolve("oops");
          }),
        ).toThrow("Async or thenable callbacks are not allowed");
        expect(
          db1
            .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM t")
            .get()?.count,
        ).toBe(0);

        // Read transaction also rejects async/thenable callbacks
        expect(() =>
          runReadTransaction(db1, () => Promise.resolve(42)),
        ).toThrow("Async or thenable callbacks are not allowed");
      } finally {
        db2.close();
        db1.close();
      }
    });
  });

  test("source hygiene: zero INSERT OR REPLACE / REPLACE INTO, zero raw .transaction( outside sqlite-helpers.ts, zero CREATE TABLE outside db-migrations.ts, zero ensureColumns", () => {
    const srcDir = join(import.meta.dir);
    const files = collectSourceFiles(srcDir);
    expect(files.length).toBeGreaterThan(10);

    for (const filePath of files) {
      const content = readFileSync(filePath, "utf8");
      const isSqliteHelpers = filePath === join(srcDir, "sqlite-helpers.ts");
      const isDbMigrations = filePath === join(srcDir, "db-migrations.ts");

      expect(
        /\bINSERT\s+OR\s+REPLACE\b/i.test(content),
        `Forbidden INSERT OR REPLACE in ${filePath}`,
      ).toBe(false);
      expect(
        /\bREPLACE\s+INTO\b/i.test(content),
        `Forbidden REPLACE INTO in ${filePath}`,
      ).toBe(false);
      expect(
        /\bensureColumns\b/.test(content),
        `Forbidden legacy ensureColumns in ${filePath}`,
      ).toBe(false);
      if (!isSqliteHelpers) {
        expect(
          /\.transaction\s*\(/.test(content),
          `Raw .transaction( call found outside src/sqlite-helpers.ts in ${filePath}`,
        ).toBe(false);
      }
      if (!isDbMigrations) {
        expect(
          /\bCREATE\s+TABLE\b/i.test(content),
          `Scattered CREATE TABLE DDL found outside src/db-migrations.ts in ${filePath}`,
        ).toBe(false);
      }
    }
  });

  test("key queries use indexed plans without full table scan or TEMP B-TREE", () => {
    const now = 1_750_000_000_000;
    const stores = initAllStores(":memory:", now);
    try {
      const { db } = stores;
      for (let i = 0; i < 40; i++) {
        stores.karmaStore.recordEvaluationLog(
          {
            threadKey: `-100${i % 3}`,
            userId: (i % 5) + 1,
            mode: "hybrid",
            outcome: i % 2 === 0 ? "gate_skipped" : "escalated",
          },
          now + i,
        );
        stores.proactiveStore.record({
          threadKey: `-100${i % 3}`,
          chatId: -1001,
          messageExcerpt: `m-${i}`,
          action: i % 2 === 0 ? "silent" : "react",
          outcome: i % 2 === 0 ? "silent" : "shadow",
          probabilities: {
            react: 0.1,
            reply_world: 0.1,
            reply_memory: 0.1,
            reply_social: 0.1,
          },
          createdAt: now + i,
        });
        stores.reminderStore.create({
          threadKey: `-100${i % 3}`,
          chatId: -1001,
          message: `r-${i}`,
          dueAt: now + i,
        });
      }
      db.run("ANALYZE");

      const explain = (sql: string, ...params: Array<string | number>) =>
        db
          .query<{ detail: string }, Array<string | number>>(
            `EXPLAIN QUERY PLAN ${sql}`,
          )
          .all(...params)
          .map((r) => r.detail)
          .join(" | ");

      const karmaPruneSkip = explain(
        `DELETE FROM karma_evaluation_logs
         WHERE id IN (
           SELECT id FROM karma_evaluation_logs
           WHERE outcome = 'gate_skipped'
           ORDER BY created_at ASC, id ASC
           LIMIT ?
         )`,
        1,
      );
      expect(karmaPruneSkip).toContain("idx_karma_eval_logs_outcome_created");
      expect(karmaPruneSkip).not.toContain("TEMP B-TREE");

      const karmaPruneOther = explain(
        `DELETE FROM karma_evaluation_logs
         WHERE id IN (
           SELECT id FROM karma_evaluation_logs
           WHERE outcome != 'gate_skipped'
           ORDER BY created_at ASC, id ASC
           LIMIT ?
         )`,
        1,
      );
      expect(karmaPruneOther).toContain(
        "idx_karma_eval_logs_non_skipped_created",
      );
      expect(karmaPruneOther).not.toContain("TEMP B-TREE");

      const proactivePruneSilent = explain(
        `DELETE FROM proactive_trigger_logs
         WHERE id IN (
           SELECT id FROM proactive_trigger_logs
           INDEXED BY idx_proactive_trigger_logs_silent_created
           WHERE action = 'silent' AND outcome != 'error'
           ORDER BY created_at ASC, id ASC
           LIMIT ?
         )`,
        1,
      );
      expect(proactivePruneSilent).toContain(
        "idx_proactive_trigger_logs_silent_created",
      );
      expect(proactivePruneSilent).not.toContain("TEMP B-TREE");

      const proactivePruneNonSilent = explain(
        `DELETE FROM proactive_trigger_logs
         WHERE id IN (
           SELECT id FROM proactive_trigger_logs
           WHERE action != 'silent' OR outcome = 'error'
           ORDER BY created_at ASC, id ASC
           LIMIT ?
         )`,
        1,
      );
      expect(proactivePruneNonSilent).toContain(
        "idx_proactive_trigger_logs_triggered_created",
      );
      expect(proactivePruneNonSilent).not.toContain("TEMP B-TREE");

      const reminderClaim = explain(
        `SELECT id FROM reminders
         WHERE status = 'pending' AND due_at <= ?
         ORDER BY due_at ASC, id ASC
         LIMIT ?`,
        now + 100,
        10,
      );
      expect(reminderClaim).toContain("idx_reminders_status_due");
      expect(reminderClaim).not.toContain("SCAN reminders");
      expect(reminderClaim).not.toContain("TEMP B-TREE");
    } finally {
      stores.threadStore.close();
    }
  });

  test("ChatThreadStore.listThreads runs O(1) batched queries regardless of thread count and enforces limit", () => {
    const store = new ChatThreadStore(":memory:");
    try {
      const db = store.getDatabase();
      const now = 1_750_000_000_000;

      const addThread = (index: number) => {
        const key = `-100${index}`;
        const ev = store.appendEvent({
          threadKey: key,
          kind: "message",
          role: "user",
          content: `msg-${index}`,
          telegramMessageId: 1,
          chatTitle: `Chat ${index}`,
          createdAt: now + index,
        });
        store.attachToEvent(ev.seq!, [
          { kind: "photo", fileId: `f-${index}`, fileUniqueId: `u-${index}` },
        ]);
        store.attachVoicesToEvent(ev.seq!, [
          {
            fileId: `v-${index}`,
            fileUniqueId: `vu-${index}`,
            duration: 3,
          },
        ]);
      };

      const countListQueries = (limit?: number) => {
        let count = 0;
        const originalQuery = db.query.bind(db);
        const originalPrepare = db.prepare.bind(db);
        db.query = ((...args: Parameters<Database["query"]>) => {
          count += 1;
          return originalQuery(...args);
        }) as Database["query"];
        db.prepare = ((...args: Parameters<Database["prepare"]>) => {
          count += 1;
          return originalPrepare(...args);
        }) as Database["prepare"];
        try {
          const result = store.listThreads(limit);
          return { count, result };
        } finally {
          db.query = originalQuery;
          db.prepare = originalPrepare;
        }
      };

      addThread(1);
      addThread(2);
      const small = countListQueries();
      expect(small.result).toHaveLength(2);

      for (let i = 3; i <= 25; i++) {
        addThread(i);
      }
      const large = countListQueries();
      expect(large.result).toHaveLength(25);
      expect(large.count).toBe(small.count);

      // Enforces limit and matches getThreadDetail summary fields
      const limited = store.listThreads(5);
      expect(limited).toHaveLength(5);
      expect(limited.map((t) => t.threadKey)).toEqual([
        "-10025",
        "-10024",
        "-10023",
        "-10022",
        "-10021",
      ]);
      const detail = store.getThreadDetail("-10025");
      expect(detail).not.toBeNull();
      expect(limited[0]).toMatchObject({
        threadKey: detail!.threadKey,
        totalEvents: detail!.totalEvents,
        activeEvents: detail!.activeEvents,
        activeChars: detail!.activeChars,
        activeImages: detail!.activeImages,
        hasArchive: detail!.hasArchive,
        activeEpisodeCount: detail!.activeEpisodeCount,
      });

      // Parity across compacted thread (start_seq > 1), superseded media, empty thread, and guest threads
      const c1 = store.appendEvent({
        threadKey: "-10099",
        kind: "message",
        role: "user",
        content: "old msg",
        telegramMessageId: 1,
        createdAt: now + 100,
      });
      store.attachToEvent(c1.seq!, [
        { kind: "photo", fileId: "old-f", fileUniqueId: "old-u" },
      ]);
      store.attachVoicesToEvent(c1.seq!, [
        { fileId: "old-v", fileUniqueId: "old-vu", duration: 2 },
      ]);
      const c2 = store.appendEvent({
        threadKey: "-10099",
        kind: "message",
        role: "user",
        content: "kept msg",
        telegramMessageId: 2,
        createdAt: now + 101,
      });
      store.attachToEvent(c2.seq!, [
        { kind: "photo", fileId: "sup-f", fileUniqueId: "sup-u" },
      ]);
      store.attachVoicesToEvent(c2.seq!, [
        { fileId: "sup-v", fileUniqueId: "sup-vu", duration: 4 },
      ]);
      store.appendEvent({
        threadKey: "-10099",
        kind: "edit",
        role: "user",
        content: "kept edit",
        telegramMessageId: 2,
        createdAt: now + 102,
        supersedePriorMessageAttachments: true,
        supersedePriorMessageVoices: true,
        attachments: [
          { kind: "photo", fileId: "live-f", fileUniqueId: "live-u" },
        ],
        voices: [{ fileId: "live-v", fileUniqueId: "live-vu", duration: 5 }],
      });
      expect(
        store.commitCompaction({
          threadKey: "-10099",
          expectedEpoch: 1,
          expectedStartSeq: 1,
          nextStartSeq: c2.seq!,
          supersedeIds: [],
          insertSummaries: [
            {
              tier: 1,
              seqFrom: c1.seq!,
              seqTo: c1.seq!,
              content: "Compacted episode summary",
            },
          ],
        }).committed,
      ).toBe(true);

      // Empty thread
      db.run(
        "INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at, chat_title) VALUES ('-10098', 1, 1, ?, 'Empty')",
        [now + 103],
      );

      // Guest threads (DM and group)
      store.appendEvent({
        threadKey: "guest:dm:10:20",
        kind: "message",
        role: "user",
        content: "guest dm",
        chatTitle: "Guest DM",
        createdAt: now + 104,
      });
      store.appendEvent({
        threadKey: "guest:group:-100555:7",
        kind: "message",
        role: "user",
        content: "guest group",
        chatTitle: "Guest Group",
        createdAt: now + 105,
      });

      const parityThreads = store.listThreads(100);
      for (const key of [
        "-10099",
        "-10098",
        "guest:dm:10:20",
        "guest:group:-100555:7",
      ]) {
        const listed = parityThreads.find((t) => t.threadKey === key);
        const full = store.getThreadDetail(key);
        expect(listed).toBeDefined();
        expect(full).not.toBeNull();
        expect(listed).toEqual({
          threadKey: full!.threadKey,
          chatId: full!.chatId,
          topicId: full!.topicId,
          isGuest: full!.isGuest,
          guestScope: full!.guestScope,
          chatTitle: full!.chatTitle,
          epoch: full!.epoch,
          startSeq: full!.startSeq,
          updatedAt: full!.updatedAt,
          totalEvents: full!.totalEvents,
          activeEvents: full!.activeEvents,
          activeChars: full!.activeChars,
          maxContextChars: full!.maxContextChars,
          contextUsagePercent: full!.contextUsagePercent,
          activeImages: full!.activeImages,
          hasArchive: full!.hasArchive,
          activeEpisodeCount: full!.activeEpisodeCount,
        });
      }
      expect(parityThreads.find((t) => t.threadKey === "-10099")).toMatchObject(
        {
          totalEvents: 3,
          activeEvents: 2,
          activeImages: 1,
          activeEpisodeCount: 1,
        },
      );
    } finally {
      store.close();
    }
  });

  test("upgrades a messy v0 SQLite database to STRICT v1 schema without data loss and enforces live constraints", () => {
    withTempDir((dir) => {
      const dbPath = join(dir, "legacy.sqlite");
      const now = 1_750_000_000_000;

      // Seed legacy v0 schema (user_version = 0, non-STRICT, missing legacy columns, no CHECKs/FKs)
      const legacyDb = new Database(dbPath);
      legacyDb.run(`
        CREATE TABLE chat_threads (
          thread_key TEXT PRIMARY KEY,
          epoch INTEGER NOT NULL DEFAULT 1,
          start_seq INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE chat_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          telegram_message_id INTEGER,
          reply_to_message_id INTEGER,
          sender_id INTEGER,
          sender_name TEXT,
          created_at INTEGER
        );
        CREATE TABLE chat_event_attachments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_seq INTEGER NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          kind TEXT NOT NULL,
          file_id TEXT NOT NULL,
          file_unique_id TEXT NOT NULL,
          mime_type TEXT,
          file_name TEXT,
          width INTEGER,
          height INTEGER,
          file_size INTEGER,
          has_spoiler INTEGER NOT NULL DEFAULT 0,
          media_group_id TEXT
        );
        CREATE TABLE reminders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_key TEXT NOT NULL,
          chat_id INTEGER NOT NULL,
          topic_id INTEGER,
          reply_to_message_id INTEGER,
          created_by_user_id INTEGER,
          created_by_name TEXT,
          message TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          status TEXT NOT NULL,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          delivered_at INTEGER
        );
        CREATE TABLE user_karma (
          user_id INTEGER PRIMARY KEY,
          sender_name TEXT,
          score REAL NOT NULL DEFAULT 100,
          score_updated_at INTEGER NOT NULL,
          last_offense_at INTEGER,
          strike_count INTEGER NOT NULL DEFAULT 0,
          last_strike_at INTEGER,
          blocked_until INTEGER,
          permanently_blocked INTEGER NOT NULL DEFAULT 0,
          warning_sent INTEGER NOT NULL DEFAULT 0,
          last_cooldown_reply_at INTEGER,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE karma_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          thread_key TEXT,
          kind TEXT NOT NULL,
          severity TEXT,
          category TEXT,
          confidence REAL,
          delta REAL NOT NULL,
          score_after REAL NOT NULL,
          multiplier REAL,
          excerpt TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE karma_evaluation_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL,
          thread_key TEXT NOT NULL,
          telegram_message_id INTEGER,
          user_id INTEGER NOT NULL,
          sender_name TEXT,
          message_excerpt TEXT,
          mode TEXT NOT NULL,
          sidecar_variant TEXT,
          sidecar_confidence REAL,
          sidecar_severity TEXT,
          sidecar_category TEXT,
          sidecar_latency_ms INTEGER,
          outcome TEXT NOT NULL,
          remote_toxic INTEGER,
          remote_confidence REAL,
          remote_severity TEXT,
          remote_category TEXT
        );
        CREATE TABLE chat_compactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_key TEXT NOT NULL,
          tier INTEGER NOT NULL,
          seq_from INTEGER NOT NULL,
          seq_to INTEGER NOT NULL,
          content TEXT NOT NULL,
          created_epoch INTEGER NOT NULL,
          superseded_epoch INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE proactive_trigger_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_key TEXT NOT NULL,
          chat_id INTEGER NOT NULL,
          topic_id INTEGER,
          chat_title TEXT,
          telegram_message_id INTEGER,
          sender_id INTEGER,
          sender_name TEXT,
          message_excerpt TEXT NOT NULL,
          action TEXT NOT NULL,
          outcome TEXT NOT NULL,
          reason TEXT,
          prob_react REAL NOT NULL,
          prob_world REAL NOT NULL,
          prob_memory REAL NOT NULL,
          prob_social REAL NOT NULL,
          latency_ms INTEGER,
          model_variant TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE mcp_servers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          auth_header_name TEXT,
          auth_header_value TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          timeout_ms INTEGER NOT NULL DEFAULT 15000,
          tool_access_mode TEXT NOT NULL DEFAULT 'all',
          tool_list_json TEXT NOT NULL DEFAULT '[]',
          cached_tools_json TEXT NOT NULL DEFAULT '[]',
          last_status TEXT NOT NULL DEFAULT 'unknown',
          last_error TEXT,
          last_checked_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE bot_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      legacyDb.run(
        "INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at) VALUES ('-1001', 1, 1, ?)",
        [now],
      );
      // Dirty TEXT values in integer columns ('abc', '-5')
      legacyDb.run(
        "INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at) VALUES ('-dirty', 'abc', '-5', ?)",
        [now],
      );
      legacyDb.run(
        "INSERT INTO chat_events (thread_key, kind, role, content, created_at) VALUES ('-1001', 'message', 'user', 'legacy msg', ?)",
        [now],
      );
      // Duplicate (thread_key, telegram_message_id) message rows (keep earliest seq)
      legacyDb.run(
        "INSERT INTO chat_events (thread_key, kind, role, content, telegram_message_id, created_at) VALUES ('-1001', 'message', 'user', 'dup first', 77, ?)",
        [now],
      );
      legacyDb.run(
        "INSERT INTO chat_events (thread_key, kind, role, content, telegram_message_id, created_at) VALUES ('-1001', 'message', 'user', 'dup second', 77, ?)",
        [now + 1],
      );
      // Valid orphan event with NULL created_at -> backfills thread with updated_at = 0
      legacyDb.run(
        "INSERT INTO chat_events (thread_key, kind, role, content, created_at) VALUES ('-orphan-ok', 'message', 'user', 'orphan msg', NULL)",
      );
      // Invalid kind orphan event -> must NOT create a phantom thread
      legacyDb.run(
        "INSERT INTO chat_events (thread_key, kind, role, content, created_at) VALUES ('-phantom-bad', 'bogus_kind', 'user', 'drop me', ?)",
        [now],
      );
      // Duplicate active tier-2 chat_compactions rows (keep earliest seq_from active)
      legacyDb.run(
        "INSERT INTO chat_compactions (thread_key, tier, seq_from, seq_to, content, created_epoch, superseded_epoch, created_at) VALUES ('-1001', 2, 1, 2, 'archive first', 2, NULL, ?)",
        [now],
      );
      legacyDb.run(
        "INSERT INTO chat_compactions (thread_key, tier, seq_from, seq_to, content, created_epoch, superseded_epoch, created_at) VALUES ('-1001', 2, 5, 3, 'archive dup', 'abc', NULL, ?)",
        [now + 1],
      );
      // Simulate high-water mark after prior cleared threads
      legacyDb.run(
        "UPDATE sqlite_sequence SET seq = 50 WHERE name = 'chat_events'",
      );
      // Orphan attachment row whose event_seq does not exist
      legacyDb.run(
        "INSERT INTO chat_event_attachments (event_seq, kind, file_id, file_unique_id) VALUES (9999, 'photo', 'orphan', 'orphan-u')",
      );
      // Valid attachment on existing event seq=1 with dirty negative text sort_order
      legacyDb.run(
        "INSERT INTO chat_event_attachments (event_seq, sort_order, kind, file_id, file_unique_id) VALUES (1, '-5', 'photo', 'valid', 'valid-u')",
      );
      legacyDb.run(
        "INSERT INTO proactive_trigger_logs (thread_key, chat_id, message_excerpt, action, outcome, prob_react, prob_world, prob_memory, prob_social, latency_ms, created_at) VALUES ('-1001', -1001, 'dirty lat', 'silent', 'silent', 0, 0, 0, 0, '-5', ?)",
        [now],
      );
      legacyDb.run(
        "INSERT INTO mcp_servers (id, name, url, timeout_ms, created_at, updated_at) VALUES ('dirty-mcp', 'Dirty', 'https://example.com/mcp', 'abc', ?, ?)",
        [now, now],
      );
      legacyDb.run(
        "INSERT INTO reminders (thread_key, chat_id, message, due_at, status, created_at, updated_at) VALUES ('-1001', -1001, 'legacy reminder', ?, 'pending', ?, ?)",
        [now, now, now],
      );
      legacyDb.run(
        "INSERT INTO reminders (thread_key, chat_id, message, due_at, status, created_at, updated_at) VALUES ('-1001', -1001, 'legacy sending', ?, 'sending', ?, ?)",
        [now - 600_000, now - 600_000, now - 600_000],
      );
      // Legacy 'sent' reminder missing delivered_at
      legacyDb.run(
        "INSERT INTO reminders (thread_key, chat_id, message, due_at, status, created_at, updated_at, delivered_at) VALUES ('-1001', -1001, 'legacy sent', ?, 'sent', ?, ?, NULL)",
        [now - 1000, now - 1000, now - 500],
      );
      // Permanently blocked user with stray non-null blocked_until and dirty strike_count text
      legacyDb.run(
        "INSERT INTO user_karma (user_id, score, score_updated_at, strike_count, blocked_until, permanently_blocked, updated_at) VALUES (99, 0, ?, 'abc', ?, 1, ?)",
        [now, now + 86_400_000, now],
      );
      legacyDb.close();

      // Initialize all 6 stores against the legacy DB
      const stores = initAllStores(dbPath, now);
      try {
        expect(
          stores.db
            .query<{ user_version: number }, []>("PRAGMA user_version;")
            .get()?.user_version,
        ).toBe(LATEST_SCHEMA_VERSION);

        // Every table in sqlite_master is now STRICT
        const upgradedTables = stores.db
          .query<{ name: string; sql: string }, []>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all();
        expect(upgradedTables.length).toBe(12);
        for (const table of upgradedTables) {
          expect(
            /\bSTRICT\s*$/i.test(table.sql),
            `Upgraded table ${table.name} must be STRICT`,
          ).toBe(true);
        }

        // Orphan attachment removed, valid attachment preserved with clamped sort_order
        expect(
          stores.db
            .query<{ file_id: string; sort_order: number }, []>(
              "SELECT file_id, sort_order FROM chat_event_attachments",
            )
            .all(),
        ).toEqual([{ file_id: "valid", sort_order: 0 }]);

        // Duplicate (thread_key, telegram_message_id) deduplicated to earliest row
        expect(
          stores.db
            .query<{ content: string }, []>(
              "SELECT content FROM chat_events WHERE thread_key = '-1001' AND telegram_message_id = 77",
            )
            .all(),
        ).toEqual([{ content: "dup first" }]);

        // Orphan thread with NULL created_at backfilled cleanly; invalid kind row did not create phantom thread
        expect(
          stores.db
            .query<{ thread_key: string; updated_at: number }, []>(
              "SELECT thread_key, updated_at FROM chat_threads WHERE thread_key IN ('-orphan-ok', '-phantom-bad')",
            )
            .all(),
        ).toEqual([{ thread_key: "-orphan-ok", updated_at: 0 }]);

        // Dirty TEXT values in integer columns clamped safely after CAST
        expect(
          stores.db
            .query<{ epoch: number; start_seq: number }, []>(
              "SELECT epoch, start_seq FROM chat_threads WHERE thread_key = '-dirty'",
            )
            .get(),
        ).toEqual({ epoch: 1, start_seq: 1 });
        expect(
          stores.db
            .query<{ timeout_ms: number }, []>(
              "SELECT timeout_ms FROM mcp_servers WHERE id = 'dirty-mcp'",
            )
            .get(),
        ).toEqual({ timeout_ms: 1000 });
        expect(
          stores.db
            .query<{ latency_ms: number | null }, []>(
              "SELECT latency_ms FROM proactive_trigger_logs WHERE message_excerpt = 'dirty lat'",
            )
            .get(),
        ).toEqual({ latency_ms: 0 });

        // Duplicate active tier-2 compactions kept earliest seq_from active and superseded the duplicate
        expect(
          stores.db
            .query<
              {
                content: string;
                seq_from: number;
                seq_to: number;
                created_epoch: number;
                superseded_epoch: number | null;
              },
              []
            >(
              "SELECT content, seq_from, seq_to, created_epoch, superseded_epoch FROM chat_compactions ORDER BY seq_from ASC",
            )
            .all(),
        ).toEqual([
          {
            content: "archive first",
            seq_from: 1,
            seq_to: 2,
            created_epoch: 2,
            superseded_epoch: null,
          },
          {
            content: "archive dup",
            seq_from: 5,
            seq_to: 5,
            created_epoch: 1,
            superseded_epoch: 1,
          },
        ]);

        // Legacy 'sent' reminder backfilled delivered_at = updated_at
        expect(stores.reminderStore.getById(3)).toMatchObject({
          status: "sent",
          deliveredAt: now - 500,
          claimToken: null,
        });

        // Permanently blocked user normalized blocked_until = NULL and strike_count clamped to 0
        expect(
          stores.db
            .query<
              {
                blocked_until: number | null;
                permanently_blocked: number;
                strike_count: number;
              },
              []
            >(
              "SELECT blocked_until, permanently_blocked, strike_count FROM user_karma WHERE user_id = 99",
            )
            .get(),
        ).toEqual({
          blocked_until: null,
          permanently_blocked: 1,
          strike_count: 0,
        });

        // sqlite_sequence did not regress below 50
        const insertedEv = stores.threadStore.appendEvent({
          threadKey: "-1001",
          kind: "assistant",
          role: "assistant",
          content: "reply",
          createdAt: now + 1,
        });
        expect(insertedEv.inserted).toBe(true);
        expect(insertedEv.seq).toBeGreaterThan(50);

        // Legacy 'sending' reminder has claim_token = NULL and recovers cleanly via recoverStaleSending
        expect(stores.reminderStore.recoverStaleSending(now - 300_000)).toBe(1);

        // Both legacy pending/recovered reminders can now be claimed with generated claimTokens and completed
        const claimed = stores.reminderStore.claimDue(now, 10);
        expect(claimed).toHaveLength(2);
        expect(claimed.map((r) => r.message)).toEqual([
          "legacy sending",
          "legacy reminder",
        ]);
        expect(claimed.every((r) => typeof r.claimToken === "string")).toBe(
          true,
        );
        for (const r of claimed) {
          expect(stores.reminderStore.markSent(r.id, r.claimToken, now)).toBe(
            true,
          );
        }

        // New STRICT, CHECK, and FOREIGN KEY constraints are LIVE on the upgraded DB
        expect(() =>
          stores.db.run(
            "INSERT INTO chat_threads (thread_key, epoch, start_seq, updated_at) VALUES ('bad-type', 'oops', 1, 1)",
          ),
        ).toThrow(/cannot store TEXT value in INTEGER column/i);
        expect(() =>
          stores.db.run(
            "INSERT INTO reminders (thread_key, chat_id, message, due_at, status, created_at, updated_at, delivered_at) VALUES ('-1001', -1001, 'bad', ?, 'sent', ?, ?, NULL)",
            [now, now, now],
          ),
        ).toThrow();
        expect(() =>
          stores.db.run(
            "INSERT INTO chat_event_attachments (event_seq, kind, file_id, file_unique_id) VALUES (999999, 'photo', 'f', 'u')",
          ),
        ).toThrow();

        // Other stores work cleanly against the upgraded DB
        stores.karmaStore.recordOffense(
          {
            userId: 7,
            severity: "mild",
            category: "insult",
            confidence: 0.8,
          },
          DEFAULT_KARMA_POLICY,
          now,
        );
        stores.karmaStore.recordEvaluationLog(
          {
            threadKey: "-1001",
            userId: 7,
            mode: "hybrid",
            outcome: "gate_skipped",
          },
          now,
        );
        stores.proactiveStore.record({
          threadKey: "-1001",
          chatId: -1001,
          messageExcerpt: "hi",
          action: "silent",
          outcome: "silent",
          probabilities: {
            react: 0,
            reply_world: 0,
            reply_memory: 0,
            reply_social: 0,
          },
        });
        stores.mcpStore.create({
          name: "Legacy MCP",
          url: "https://example.com/mcp",
        });
        stores.settingsStore.update({ maxContextChars: 90_000 });

        expect(stores.db.query("PRAGMA foreign_key_check;").all()).toEqual([]);
        expect(
          stores.db
            .query<{ integrity_check: string }, []>("PRAGMA integrity_check;")
            .get()?.integrity_check,
        ).toBe("ok");

        // Re-running migrateDatabase is idempotent
        migrateDatabase(stores.db);
        expect(
          stores.db
            .query<{ user_version: number }, []>("PRAGMA user_version;")
            .get()?.user_version,
        ).toBe(LATEST_SCHEMA_VERSION);

        // Future schema version throws cleanly
        stores.db.run("PRAGMA user_version = 999;");
        expect(() => migrateDatabase(stores.db)).toThrow(
          "Unsupported database schema version 999",
        );
      } finally {
        stores.threadStore.close();
      }
    });
  });

  test("upgrades a legacy reminders table missing delivered_at and claim_token columns", () => {
    const db = new Database(":memory:");
    const now = 1_750_000_000_000;
    try {
      db.run(`
        CREATE TABLE reminders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_key TEXT NOT NULL,
          chat_id INTEGER NOT NULL,
          topic_id INTEGER,
          reply_to_message_id INTEGER,
          created_by_user_id INTEGER,
          created_by_name TEXT,
          message TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          status TEXT NOT NULL,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      db.run(
        "INSERT INTO reminders (thread_key, chat_id, message, due_at, status, created_at, updated_at) VALUES ('-1001', -1001, 'old sent', ?, 'sent', ?, ?)",
        [now - 1000, now - 1000, now - 250],
      );
      const reminderStore = new ReminderStore(db, () => now);
      expect(reminderStore.getById(1)).toMatchObject({
        status: "sent",
        deliveredAt: now - 250,
        claimToken: null,
      });
      expect(db.query("PRAGMA foreign_key_check;").all()).toEqual([]);
      expect(
        db
          .query<{ integrity_check: string }, []>("PRAGMA integrity_check;")
          .get()?.integrity_check,
      ).toBe("ok");
    } finally {
      db.close();
    }
  });
});
