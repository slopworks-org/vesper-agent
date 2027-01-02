import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupSqliteDatabase, runDbBackupCli } from "./db-backup.ts";
import { ChatThreadStore } from "./thread-store.ts";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("backupSqliteDatabase", () => {
  test("creates a verified standalone snapshot from a live WAL store", () => {
    tempDir = mkdtempSync(join(tmpdir(), "vesper-backup-test-"));
    const dbPath = join(tempDir, "vesper.sqlite");
    const backupPath = join(tempDir, "nested", "snapshot.sqlite");

    const store = new ChatThreadStore(dbPath);
    try {
      store.appendEvent({
        threadKey: "-10042",
        kind: "message",
        role: "user",
        content: "Alice: hello backup",
        telegramMessageId: 1,
        senderId: 1001,
        senderName: "Alice",
        createdAt: 1_750_000_000_000,
      });

      const result = backupSqliteDatabase(dbPath, backupPath);
      expect(result.destinationPath).toBe(backupPath);
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(existsSync(backupPath)).toBe(true);

      const restored = new Database(backupPath, { readonly: true });
      try {
        const rows = restored
          .query<{ content: string }, []>("SELECT content FROM chat_events;")
          .all();
        expect(rows).toEqual([{ content: "Alice: hello backup" }]);
      } finally {
        restored.close();
      }
    } finally {
      store.close();
    }
  });

  test("generates a timestamped default path and refuses to overwrite existing backups", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-backup-default-"));
    tempDir = dir;
    const dbPath = join(dir, "vesper.sqlite");
    const store = new ChatThreadStore(dbPath);
    store.close();

    const first = backupSqliteDatabase(dbPath);
    expect(first.destinationPath).toContain(join(dir, "backups", "vesper-"));
    expect(existsSync(first.destinationPath)).toBe(true);

    expect(() => backupSqliteDatabase(dbPath, first.destinationPath)).toThrow(
      "already exists",
    );
    expect(() => backupSqliteDatabase(dbPath, dbPath)).toThrow("must differ");
    expect(() => backupSqliteDatabase(":memory:")).toThrow("non-file");
    expect(() => backupSqliteDatabase(join(dir, "missing.sqlite"))).toThrow(
      "not found",
    );
  });

  test("runDbBackupCli returns 0 on success and 1 on failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-backup-cli-"));
    tempDir = dir;
    const dbPath = join(dir, "vesper.sqlite");
    const backupPath = join(dir, "cli-backup.sqlite");
    const store = new ChatThreadStore(dbPath);
    store.close();

    const prevDbPath = Bun.env.DATABASE_PATH;
    Bun.env.DATABASE_PATH = dbPath;
    try {
      expect(runDbBackupCli([backupPath])).toBe(0);
      expect(existsSync(backupPath)).toBe(true);
      expect(runDbBackupCli([backupPath])).toBe(1);
    } finally {
      if (prevDbPath === undefined) {
        delete Bun.env.DATABASE_PATH;
      } else {
        Bun.env.DATABASE_PATH = prevDbPath;
      }
    }
  });

  test("rejects and deletes a backup with broken foreign keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-backup-fk-"));
    tempDir = dir;
    const dbPath = join(dir, "broken-fk.sqlite");
    const backupPath = join(dir, "should-be-deleted.sqlite");

    const store = new ChatThreadStore(dbPath);
    const db = store.getDatabase();
    db.run("PRAGMA foreign_keys = OFF;");
    db.run(
      "INSERT INTO chat_event_attachments (event_seq, kind, file_id, file_unique_id) VALUES (999999, 'photo', 'f', 'u');",
    );
    store.close();

    expect(() => backupSqliteDatabase(dbPath, backupPath)).toThrow(
      "foreign key check failed",
    );
    expect(existsSync(backupPath)).toBe(false);
  });
});
