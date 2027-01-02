import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createLogger, resolveLogFormat, serializeError } from "./log.ts";
import { DEFAULT_DATABASE_PATH } from "./thread-store.ts";

export interface BackupResult {
  sourcePath: string;
  destinationPath: string;
  sizeBytes: number;
}

function defaultBackupPath(sourcePath: string, now = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const base = basename(sourcePath, ".sqlite");
  return join(dirname(sourcePath), "backups", `${base}-${stamp}.sqlite`);
}

export function backupSqliteDatabase(
  sourcePath: string,
  destinationPath?: string,
): BackupResult {
  if (
    !sourcePath ||
    sourcePath === ":memory:" ||
    sourcePath.startsWith("file::memory:")
  ) {
    throw new Error(
      `Cannot back up non-file SQLite database: "${sourcePath}".`,
    );
  }

  const resolvedSource = resolve(sourcePath);
  if (!existsSync(resolvedSource)) {
    throw new Error(`Source SQLite database not found: ${resolvedSource}`);
  }

  const resolvedDestination = resolve(
    destinationPath?.trim() || defaultBackupPath(resolvedSource),
  );
  if (resolvedDestination === resolvedSource) {
    throw new Error("Backup destination must differ from the source database.");
  }
  if (existsSync(resolvedDestination)) {
    throw new Error(
      `Backup destination already exists: ${resolvedDestination}`,
    );
  }

  mkdirSync(dirname(resolvedDestination), { recursive: true });

  const sourceDb = new Database(resolvedSource);
  try {
    sourceDb.run("PRAGMA busy_timeout = 5000;");
    sourceDb.query("VACUUM INTO ?").run(resolvedDestination);
  } catch (error) {
    rmSync(resolvedDestination, { force: true });
    throw error;
  } finally {
    sourceDb.close();
  }

  const verifyDb = new Database(resolvedDestination, { readonly: true });
  try {
    const row = verifyDb
      .query<{ integrity_check: string }, []>("PRAGMA integrity_check;")
      .get();
    if (row?.integrity_check !== "ok") {
      throw new Error(
        `Backup integrity check failed: ${row?.integrity_check ?? "unknown"}`,
      );
    }
    const fkViolations = verifyDb.query("PRAGMA foreign_key_check;").all();
    if (fkViolations.length > 0) {
      throw new Error(
        `Backup foreign key check failed with ${fkViolations.length} violation(s).`,
      );
    }
  } catch (error) {
    verifyDb.close();
    rmSync(resolvedDestination, { force: true });
    throw error;
  }
  verifyDb.close();

  const { size } = statSync(resolvedDestination);
  return {
    sourcePath: resolvedSource,
    destinationPath: resolvedDestination,
    sizeBytes: size,
  };
}

export function runDbBackupCli(
  args: readonly string[] = Bun.argv.slice(2),
): number {
  const logger = createLogger(resolveLogFormat(Bun.env));
  const sourcePath = Bun.env.DATABASE_PATH?.trim() || DEFAULT_DATABASE_PATH;
  const destinationArg = args[0];

  try {
    const result = backupSqliteDatabase(sourcePath, destinationArg);
    logger.info("db_backup_complete", {
      sourcePath: result.sourcePath,
      destinationPath: result.destinationPath,
      sizeBytes: result.sizeBytes,
    });
    return 0;
  } catch (error) {
    logger.error("db_backup_failed", {
      sourcePath,
      destinationPath: destinationArg,
      ...serializeError(error),
    });
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = runDbBackupCli();
}
