import type { Database } from "bun:sqlite";
import { runWriteTransaction } from "./sqlite-helpers.ts";

export const LATEST_SCHEMA_VERSION = 1;

interface TableMigrationSpec {
  name: string;
  createSql: (tableName: string) => string;
  buildInsertSql: (
    existingCols: ReadonlySet<string>,
    targetTable: string,
  ) => string;
}

const INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_chat_events_thread_seq
    ON chat_events (thread_key, seq);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_events_dedup_message
    ON chat_events (thread_key, telegram_message_id)
    WHERE kind = 'message' AND telegram_message_id IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_chat_events_known_users
    ON chat_events (sender_id, created_at DESC)
    WHERE role = 'user' AND sender_id IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_chat_event_attachments_event_seq
    ON chat_event_attachments (event_seq, sort_order);`,
  `CREATE INDEX IF NOT EXISTS idx_chat_event_voices_event_seq
    ON chat_event_voices (event_seq, id);`,
  `CREATE INDEX IF NOT EXISTS idx_chat_event_voices_thread_status_seq
    ON chat_event_voices (thread_key, transcript_status, event_seq);`,
  `CREATE INDEX IF NOT EXISTS idx_chat_event_voices_thread_unique
    ON chat_event_voices (thread_key, file_unique_id);`,
  `CREATE INDEX IF NOT EXISTS idx_chat_compactions_thread
    ON chat_compactions (thread_key);`,
  `CREATE INDEX IF NOT EXISTS idx_chat_compactions_active
    ON chat_compactions (thread_key, tier, seq_from)
    WHERE superseded_epoch IS NULL;`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_compactions_active_archive
    ON chat_compactions (thread_key)
    WHERE tier = 2 AND superseded_epoch IS NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_reminders_status_due
    ON reminders (status, due_at);`,
  `CREATE INDEX IF NOT EXISTS idx_reminders_thread_status_due
    ON reminders (thread_key, status, due_at);`,
  `CREATE INDEX IF NOT EXISTS idx_karma_events_user_created
    ON karma_events (user_id, created_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_created
    ON karma_evaluation_logs (created_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_thread_created
    ON karma_evaluation_logs (thread_key, created_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_outcome_created
    ON karma_evaluation_logs (outcome, created_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_non_skipped_created
    ON karma_evaluation_logs (created_at DESC, id DESC)
    WHERE outcome != 'gate_skipped';`,
  `CREATE INDEX IF NOT EXISTS idx_karma_eval_logs_summary
    ON karma_evaluation_logs (outcome, remote_toxic);`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_created
    ON proactive_trigger_logs (created_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_thread_created
    ON proactive_trigger_logs (thread_key, created_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_silent_created
    ON proactive_trigger_logs (created_at DESC, id DESC)
    WHERE action = 'silent' AND outcome != 'error';`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_triggered_created
    ON proactive_trigger_logs (created_at DESC, id DESC)
    WHERE action != 'silent' OR outcome = 'error';`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_summary
    ON proactive_trigger_logs (created_at DESC, outcome, action);`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_trigger_logs_acted_thread
    ON proactive_trigger_logs (thread_key, action, created_at DESC)
    WHERE outcome = 'acted';`,
];

const colOrNull = (cols: ReadonlySet<string>, name: string): string =>
  cols.has(name) ? name : "NULL";

const nullableIntOrNull = (cols: ReadonlySet<string>, name: string): string =>
  cols.has(name)
    ? `CASE WHEN ${name} IS NULL THEN NULL ELSE CAST(${name} AS INTEGER) END`
    : "NULL";

const nullableRealExpr = (name: string): string =>
  `CASE WHEN ${name} IS NULL THEN NULL ELSE CAST(${name} AS REAL) END`;

const TABLE_SPECS: readonly TableMigrationSpec[] = [
  {
    name: "chat_threads",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      thread_key TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL DEFAULT 1 CHECK(epoch >= 1),
      start_seq INTEGER NOT NULL DEFAULT 1 CHECK(start_seq >= 1),
      updated_at INTEGER NOT NULL,
      chat_title TEXT
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (thread_key, epoch, start_seq, updated_at, chat_title)
      SELECT
        thread_key,
        MAX(1, COALESCE(CAST(epoch AS INTEGER), 1)),
        MAX(1, COALESCE(CAST(start_seq AS INTEGER), 1)),
        COALESCE(CAST(updated_at AS INTEGER), 0),
        ${colOrNull(cols, "chat_title")}
      FROM chat_threads
      WHERE thread_key IS NOT NULL;
    `,
  },
  {
    name: "chat_events",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('message', 'edit', 'assistant')),
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      telegram_message_id INTEGER,
      reply_to_message_id INTEGER,
      sender_id INTEGER,
      sender_name TEXT,
      created_at INTEGER NOT NULL,
      is_trigger INTEGER NOT NULL DEFAULT 0 CHECK(is_trigger IN (0, 1)),
      trigger_group TEXT,
      FOREIGN KEY (thread_key) REFERENCES chat_threads(thread_key) ON DELETE CASCADE
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      WITH ranked_events AS (
        SELECT
          CAST(seq AS INTEGER) AS seq,
          thread_key,
          kind,
          role,
          COALESCE(CAST(content AS TEXT), '') AS content,
          ${nullableIntOrNull(cols, "telegram_message_id")} AS telegram_message_id,
          ${nullableIntOrNull(cols, "reply_to_message_id")} AS reply_to_message_id,
          ${nullableIntOrNull(cols, "sender_id")} AS sender_id,
          sender_name,
          COALESCE(CAST(created_at AS INTEGER), 0) AS created_at,
          ${cols.has("is_trigger") ? "CASE WHEN CAST(is_trigger AS INTEGER) = 1 THEN 1 ELSE 0 END" : "0"} AS is_trigger,
          ${colOrNull(cols, "trigger_group")} AS trigger_group,
          CASE
            WHEN kind = 'message' AND telegram_message_id IS NOT NULL
            THEN ROW_NUMBER() OVER (
              PARTITION BY thread_key, kind, CAST(telegram_message_id AS INTEGER)
              ORDER BY CAST(seq AS INTEGER) ASC
            )
            ELSE 1
          END AS dedup_rank
        FROM chat_events
        WHERE thread_key IN (SELECT thread_key FROM chat_threads)
          AND kind IN ('message', 'edit', 'assistant')
          AND role IN ('user', 'assistant')
      )
      INSERT INTO ${target} (
        seq, thread_key, kind, role, content, telegram_message_id,
        reply_to_message_id, sender_id, sender_name, created_at,
        is_trigger, trigger_group
      )
      SELECT
        seq, thread_key, kind, role, content, telegram_message_id,
        reply_to_message_id, sender_id, sender_name, created_at,
        is_trigger, trigger_group
      FROM ranked_events
      WHERE dedup_rank = 1;
    `,
  },
  {
    name: "chat_event_attachments",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0 CHECK(sort_order >= 0),
      kind TEXT NOT NULL CHECK(kind IN ('photo', 'document', 'document_thumbnail', 'sticker')),
      file_id TEXT NOT NULL,
      file_unique_id TEXT NOT NULL,
      mime_type TEXT,
      file_name TEXT,
      width INTEGER,
      height INTEGER,
      file_size INTEGER,
      has_spoiler INTEGER NOT NULL DEFAULT 0 CHECK(has_spoiler IN (0, 1)),
      media_group_id TEXT,
      superseded_by_seq INTEGER,
      prefix_preserved_epoch INTEGER,
      origin_telegram_message_id INTEGER,
      source_role TEXT CHECK(source_role IN ('primary', 'reply', 'external_reply')),
      FOREIGN KEY (event_seq) REFERENCES chat_events(seq) ON DELETE CASCADE
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (
        id, event_seq, sort_order, kind, file_id, file_unique_id,
        mime_type, file_name, width, height, file_size, has_spoiler,
        media_group_id, superseded_by_seq, prefix_preserved_epoch,
        origin_telegram_message_id, source_role
      )
      SELECT
        CAST(id AS INTEGER),
        CAST(event_seq AS INTEGER),
        MAX(0, COALESCE(CAST(sort_order AS INTEGER), 0)),
        kind,
        COALESCE(CAST(file_id AS TEXT), ''),
        COALESCE(CAST(file_unique_id AS TEXT), ''),
        mime_type,
        file_name,
        ${nullableIntOrNull(cols, "width")},
        ${nullableIntOrNull(cols, "height")},
        ${nullableIntOrNull(cols, "file_size")},
        CASE WHEN CAST(has_spoiler AS INTEGER) = 1 THEN 1 ELSE 0 END,
        media_group_id,
        ${nullableIntOrNull(cols, "superseded_by_seq")},
        ${nullableIntOrNull(cols, "prefix_preserved_epoch")},
        ${nullableIntOrNull(cols, "origin_telegram_message_id")},
        ${
          cols.has("source_role")
            ? "CASE WHEN source_role IN ('primary', 'reply', 'external_reply') THEN source_role ELSE NULL END"
            : "NULL"
        }
      FROM chat_event_attachments
      WHERE event_seq IN (SELECT seq FROM chat_events)
        AND kind IN ('photo', 'document', 'document_thumbnail', 'sticker');
    `,
  },
  {
    name: "chat_event_voices",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL,
      thread_key TEXT NOT NULL,
      file_id TEXT NOT NULL,
      file_unique_id TEXT NOT NULL,
      duration INTEGER NOT NULL CHECK(duration >= 0),
      file_size INTEGER,
      mime_type TEXT,
      origin_telegram_message_id INTEGER,
      source_role TEXT NOT NULL DEFAULT 'primary' CHECK(source_role IN ('primary', 'reply', 'external_reply')),
      superseded_by_seq INTEGER,
      prefix_preserved_epoch INTEGER,
      transcript_text TEXT,
      transcript_status TEXT NOT NULL DEFAULT 'pending' CHECK(transcript_status IN ('pending', 'done', 'skipped', 'failed_permanent', 'failed_transient')),
      transcript_error TEXT,
      transcript_attempts INTEGER NOT NULL DEFAULT 0 CHECK(transcript_attempts >= 0),
      prefix_rendered_line TEXT,
      prefix_rendered_epoch INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (event_seq) REFERENCES chat_events(seq) ON DELETE CASCADE,
      FOREIGN KEY (thread_key) REFERENCES chat_threads(thread_key) ON DELETE CASCADE
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (
        id, event_seq, thread_key, file_id, file_unique_id, duration,
        file_size, mime_type, origin_telegram_message_id, source_role,
        superseded_by_seq, prefix_preserved_epoch, transcript_text,
        transcript_status, transcript_error, transcript_attempts,
        prefix_rendered_line, prefix_rendered_epoch, created_at, updated_at
      )
      SELECT
        CAST(id AS INTEGER),
        CAST(event_seq AS INTEGER),
        thread_key,
        COALESCE(CAST(file_id AS TEXT), ''),
        COALESCE(CAST(file_unique_id AS TEXT), ''),
        MAX(0, COALESCE(CAST(duration AS INTEGER), 0)),
        ${nullableIntOrNull(cols, "file_size")},
        mime_type,
        ${nullableIntOrNull(cols, "origin_telegram_message_id")},
        ${
          cols.has("source_role")
            ? "CASE WHEN source_role IN ('primary', 'reply', 'external_reply') THEN source_role ELSE 'primary' END"
            : "'primary'"
        },
        ${nullableIntOrNull(cols, "superseded_by_seq")},
        ${nullableIntOrNull(cols, "prefix_preserved_epoch")},
        transcript_text,
        CASE
          WHEN transcript_status IN ('pending', 'done', 'skipped', 'failed_permanent', 'failed_transient')
          THEN transcript_status
          ELSE 'pending'
        END,
        transcript_error,
        MAX(0, COALESCE(CAST(transcript_attempts AS INTEGER), 0)),
        ${colOrNull(cols, "prefix_rendered_line")},
        ${nullableIntOrNull(cols, "prefix_rendered_epoch")},
        COALESCE(CAST(created_at AS INTEGER), 0),
        COALESCE(CAST(updated_at AS INTEGER), 0)
      FROM chat_event_voices
      WHERE event_seq IN (SELECT seq FROM chat_events)
        AND thread_key IN (SELECT thread_key FROM chat_threads);
    `,
  },
  {
    name: "chat_compactions",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_key TEXT NOT NULL,
      tier INTEGER NOT NULL CHECK(tier IN (1, 2)),
      seq_from INTEGER NOT NULL,
      seq_to INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_epoch INTEGER NOT NULL CHECK(created_epoch >= 1),
      superseded_epoch INTEGER,
      created_at INTEGER NOT NULL,
      CHECK(seq_to >= seq_from),
      FOREIGN KEY (thread_key) REFERENCES chat_threads(thread_key) ON DELETE CASCADE
    ) STRICT;`,
    buildInsertSql: (_cols, target) => `
      WITH ranked_compactions AS (
        SELECT
          CAST(id AS INTEGER) AS id,
          thread_key,
          CAST(tier AS INTEGER) AS tier,
          COALESCE(CAST(seq_from AS INTEGER), 0) AS seq_from,
          MAX(
            COALESCE(CAST(seq_from AS INTEGER), 0),
            COALESCE(CAST(seq_to AS INTEGER), 0)
          ) AS seq_to,
          COALESCE(CAST(content AS TEXT), '') AS content,
          MAX(1, COALESCE(CAST(created_epoch AS INTEGER), 1)) AS created_epoch,
          CASE
            WHEN superseded_epoch IS NULL THEN NULL
            ELSE CAST(superseded_epoch AS INTEGER)
          END AS raw_superseded_epoch,
          COALESCE(CAST(created_at AS INTEGER), 0) AS created_at,
          CASE
            WHEN CAST(tier AS INTEGER) = 2 AND superseded_epoch IS NULL
            THEN ROW_NUMBER() OVER (
              PARTITION BY
                thread_key,
                CAST(tier AS INTEGER),
                CASE WHEN superseded_epoch IS NULL THEN 1 ELSE 0 END
              ORDER BY COALESCE(CAST(seq_from AS INTEGER), 0) ASC, CAST(id AS INTEGER) ASC
            )
            ELSE 1
          END AS archive_rank
        FROM chat_compactions
        WHERE thread_key IN (SELECT thread_key FROM chat_threads)
          AND CAST(tier AS INTEGER) IN (1, 2)
      )
      INSERT INTO ${target} (
        id, thread_key, tier, seq_from, seq_to, content,
        created_epoch, superseded_epoch, created_at
      )
      SELECT
        id,
        thread_key,
        tier,
        seq_from,
        seq_to,
        content,
        created_epoch,
        CASE
          WHEN tier = 2 AND raw_superseded_epoch IS NULL AND archive_rank > 1
          THEN created_epoch
          ELSE raw_superseded_epoch
        END,
        created_at
      FROM ranked_compactions;
    `,
  },
  {
    name: "reminders",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_key TEXT NOT NULL,
      chat_id INTEGER NOT NULL,
      topic_id INTEGER,
      reply_to_message_id INTEGER,
      created_by_user_id INTEGER,
      created_by_name TEXT,
      message TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'sending', 'sent', 'cancelled', 'failed')),
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      delivered_at INTEGER,
      claim_token TEXT,
      CHECK((status = 'sent' AND delivered_at IS NOT NULL) OR (status != 'sent' AND delivered_at IS NULL)),
      CHECK(claim_token IS NULL OR status = 'sending')
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (
        id, thread_key, chat_id, topic_id, reply_to_message_id,
        created_by_user_id, created_by_name, message, due_at,
        status, error_message, created_at, updated_at, delivered_at, claim_token
      )
      SELECT
        CAST(id AS INTEGER),
        COALESCE(CAST(thread_key AS TEXT), ''),
        COALESCE(CAST(chat_id AS INTEGER), 0),
        ${nullableIntOrNull(cols, "topic_id")},
        ${nullableIntOrNull(cols, "reply_to_message_id")},
        ${nullableIntOrNull(cols, "created_by_user_id")},
        created_by_name,
        COALESCE(CAST(message AS TEXT), ''),
        COALESCE(CAST(due_at AS INTEGER), 0),
        status,
        error_message,
        COALESCE(CAST(created_at AS INTEGER), 0),
        COALESCE(CAST(updated_at AS INTEGER), 0),
        ${
          cols.has("delivered_at")
            ? "CASE WHEN status = 'sent' THEN COALESCE(CAST(delivered_at AS INTEGER), COALESCE(CAST(updated_at AS INTEGER), 0)) ELSE NULL END"
            : "CASE WHEN status = 'sent' THEN COALESCE(CAST(updated_at AS INTEGER), 0) ELSE NULL END"
        },
        CASE WHEN status = 'sending' THEN ${cols.has("claim_token") ? "claim_token" : "NULL"} ELSE NULL END
      FROM reminders
      WHERE status IN ('pending', 'sending', 'sent', 'cancelled', 'failed');
    `,
  },
  {
    name: "user_karma",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      user_id INTEGER PRIMARY KEY,
      sender_name TEXT,
      score REAL NOT NULL DEFAULT 100 CHECK(score >= 0 AND score <= 100),
      score_updated_at INTEGER NOT NULL,
      last_offense_at INTEGER,
      strike_count INTEGER NOT NULL DEFAULT 0 CHECK(strike_count >= 0),
      last_strike_at INTEGER,
      blocked_until INTEGER,
      permanently_blocked INTEGER NOT NULL DEFAULT 0 CHECK(permanently_blocked IN (0, 1)),
      warning_sent INTEGER NOT NULL DEFAULT 0 CHECK(warning_sent IN (0, 1)),
      last_cooldown_reply_at INTEGER,
      updated_at INTEGER NOT NULL,
      CHECK(NOT (permanently_blocked = 1 AND blocked_until IS NOT NULL))
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (
        user_id, sender_name, score, score_updated_at, last_offense_at,
        strike_count, last_strike_at, blocked_until, permanently_blocked,
        warning_sent, last_cooldown_reply_at, updated_at
      )
      SELECT
        CAST(user_id AS INTEGER),
        sender_name,
        MIN(100.0, MAX(0.0, COALESCE(CAST(score AS REAL), 100.0))),
        COALESCE(CAST(score_updated_at AS INTEGER), 0),
        ${nullableIntOrNull(cols, "last_offense_at")},
        MAX(0, COALESCE(CAST(strike_count AS INTEGER), 0)),
        ${nullableIntOrNull(cols, "last_strike_at")},
        CASE
          WHEN CAST(permanently_blocked AS INTEGER) = 1 THEN NULL
          ELSE ${nullableIntOrNull(cols, "blocked_until")}
        END,
        CASE WHEN CAST(permanently_blocked AS INTEGER) = 1 THEN 1 ELSE 0 END,
        CASE WHEN CAST(warning_sent AS INTEGER) = 1 THEN 1 ELSE 0 END,
        ${nullableIntOrNull(cols, "last_cooldown_reply_at")},
        COALESCE(CAST(updated_at AS INTEGER), 0)
      FROM user_karma
      WHERE user_id IS NOT NULL;
    `,
  },
  {
    name: "karma_events",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      thread_key TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('offense', 'cliff', 'admin_adjust', 'admin_reset', 'admin_unblock')),
      severity TEXT CHECK(severity IS NULL OR severity IN ('mild', 'moderate', 'severe')),
      category TEXT CHECK(category IS NULL OR category IN ('insult', 'harassment', 'provocation')),
      confidence REAL,
      delta REAL NOT NULL,
      score_after REAL NOT NULL CHECK(score_after >= 0 AND score_after <= 100),
      multiplier REAL,
      excerpt TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES user_karma(user_id) ON DELETE CASCADE
    ) STRICT;`,
    buildInsertSql: (_cols, target) => `
      INSERT INTO ${target} (
        id, user_id, thread_key, kind, severity, category, confidence,
        delta, score_after, multiplier, excerpt, created_at
      )
      SELECT
        CAST(id AS INTEGER),
        CAST(user_id AS INTEGER),
        thread_key,
        kind,
        CASE WHEN severity IN ('mild', 'moderate', 'severe') THEN severity ELSE NULL END,
        CASE WHEN category IN ('insult', 'harassment', 'provocation') THEN category ELSE NULL END,
        ${nullableRealExpr("confidence")},
        COALESCE(CAST(delta AS REAL), 0.0),
        MIN(100.0, MAX(0.0, COALESCE(CAST(score_after AS REAL), 0.0))),
        ${nullableRealExpr("multiplier")},
        excerpt,
        COALESCE(CAST(created_at AS INTEGER), 0)
      FROM karma_events
      WHERE user_id IN (SELECT user_id FROM user_karma)
        AND kind IN ('offense', 'cliff', 'admin_adjust', 'admin_reset', 'admin_unblock');
    `,
  },
  {
    name: "karma_evaluation_logs",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      thread_key TEXT NOT NULL,
      telegram_message_id INTEGER,
      user_id INTEGER NOT NULL,
      sender_name TEXT,
      message_excerpt TEXT,
      mode TEXT NOT NULL CHECK(mode IN ('remote', 'hybrid', 'local')),
      sidecar_variant TEXT,
      sidecar_confidence REAL,
      sidecar_severity TEXT CHECK(sidecar_severity IS NULL OR sidecar_severity IN ('mild', 'moderate', 'severe')),
      sidecar_category TEXT CHECK(sidecar_category IS NULL OR sidecar_category IN ('insult', 'harassment', 'provocation')),
      sidecar_latency_ms INTEGER CHECK(sidecar_latency_ms IS NULL OR sidecar_latency_ms >= 0),
      outcome TEXT NOT NULL CHECK(outcome IN ('gate_skipped', 'escalated', 'local_only', 'remote_only', 'sidecar_fallback')),
      remote_toxic INTEGER CHECK(remote_toxic IS NULL OR remote_toxic IN (0, 1)),
      remote_confidence REAL,
      remote_severity TEXT CHECK(remote_severity IS NULL OR remote_severity IN ('mild', 'moderate', 'severe')),
      remote_category TEXT CHECK(remote_category IS NULL OR remote_category IN ('insult', 'harassment', 'provocation'))
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (
        id, created_at, thread_key, telegram_message_id, user_id, sender_name,
        message_excerpt, mode, sidecar_variant, sidecar_confidence,
        sidecar_severity, sidecar_category, sidecar_latency_ms, outcome,
        remote_toxic, remote_confidence, remote_severity, remote_category
      )
      SELECT
        CAST(id AS INTEGER),
        COALESCE(CAST(created_at AS INTEGER), 0),
        COALESCE(CAST(thread_key AS TEXT), ''),
        ${nullableIntOrNull(cols, "telegram_message_id")},
        COALESCE(CAST(user_id AS INTEGER), 0),
        sender_name,
        message_excerpt,
        mode,
        sidecar_variant,
        ${nullableRealExpr("sidecar_confidence")},
        CASE WHEN sidecar_severity IN ('mild', 'moderate', 'severe') THEN sidecar_severity ELSE NULL END,
        CASE WHEN sidecar_category IN ('insult', 'harassment', 'provocation') THEN sidecar_category ELSE NULL END,
        CASE WHEN sidecar_latency_ms IS NULL THEN NULL ELSE MAX(0, CAST(sidecar_latency_ms AS INTEGER)) END,
        outcome,
        CASE WHEN remote_toxic IS NULL THEN NULL WHEN CAST(remote_toxic AS INTEGER) = 1 THEN 1 ELSE 0 END,
        ${nullableRealExpr("remote_confidence")},
        CASE WHEN remote_severity IN ('mild', 'moderate', 'severe') THEN remote_severity ELSE NULL END,
        CASE WHEN remote_category IN ('insult', 'harassment', 'provocation') THEN remote_category ELSE NULL END
      FROM karma_evaluation_logs
      WHERE mode IN ('remote', 'hybrid', 'local')
        AND outcome IN ('gate_skipped', 'escalated', 'local_only', 'remote_only', 'sidecar_fallback');
    `,
  },
  {
    name: "proactive_trigger_logs",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_key TEXT NOT NULL,
      chat_id INTEGER NOT NULL,
      topic_id INTEGER,
      chat_title TEXT,
      telegram_message_id INTEGER,
      sender_id INTEGER,
      sender_name TEXT,
      message_excerpt TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('silent', 'react', 'reply_world', 'reply_memory', 'reply_social')),
      outcome TEXT NOT NULL CHECK(outcome IN ('shadow', 'acted', 'vetoed', 'cooldown', 'silent', 'skipped', 'error')),
      reason TEXT,
      prob_react REAL NOT NULL,
      prob_world REAL NOT NULL,
      prob_memory REAL NOT NULL,
      prob_social REAL NOT NULL,
      latency_ms INTEGER CHECK(latency_ms IS NULL OR latency_ms >= 0),
      model_variant TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (
        id, thread_key, chat_id, topic_id, chat_title, telegram_message_id,
        sender_id, sender_name, message_excerpt, action, outcome, reason,
        prob_react, prob_world, prob_memory, prob_social, latency_ms,
        model_variant, created_at
      )
      SELECT
        CAST(id AS INTEGER),
        COALESCE(CAST(thread_key AS TEXT), ''),
        COALESCE(CAST(chat_id AS INTEGER), 0),
        ${nullableIntOrNull(cols, "topic_id")},
        chat_title,
        ${nullableIntOrNull(cols, "telegram_message_id")},
        ${nullableIntOrNull(cols, "sender_id")},
        sender_name,
        COALESCE(CAST(message_excerpt AS TEXT), ''),
        action,
        outcome,
        reason,
        COALESCE(CAST(prob_react AS REAL), 0.0),
        COALESCE(CAST(prob_world AS REAL), 0.0),
        COALESCE(CAST(prob_memory AS REAL), 0.0),
        COALESCE(CAST(prob_social AS REAL), 0.0),
        CASE WHEN latency_ms IS NULL THEN NULL ELSE MAX(0, CAST(latency_ms AS INTEGER)) END,
        model_variant,
        COALESCE(CAST(created_at AS INTEGER), 0)
      FROM proactive_trigger_logs
      WHERE action IN ('silent', 'react', 'reply_world', 'reply_memory', 'reply_social')
        AND outcome IN ('shadow', 'acted', 'vetoed', 'cooldown', 'silent', 'skipped', 'error');
    `,
  },
  {
    name: "mcp_servers",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      auth_header_name TEXT,
      auth_header_value TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      timeout_ms INTEGER NOT NULL DEFAULT 15000 CHECK(timeout_ms BETWEEN 1000 AND 60000),
      tool_access_mode TEXT NOT NULL DEFAULT 'all' CHECK(tool_access_mode IN ('all', 'allowlist', 'blocklist')),
      tool_list_json TEXT NOT NULL DEFAULT '[]',
      cached_tools_json TEXT NOT NULL DEFAULT '[]',
      last_status TEXT NOT NULL DEFAULT 'unknown' CHECK(last_status IN ('unknown', 'ok', 'error')),
      last_error TEXT,
      last_checked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;`,
    buildInsertSql: (cols, target) => `
      INSERT INTO ${target} (
        id, name, url, auth_header_name, auth_header_value,
        enabled, timeout_ms, tool_access_mode, tool_list_json,
        cached_tools_json, last_status, last_error, last_checked_at,
        created_at, updated_at
      )
      SELECT
        id,
        COALESCE(CAST(name AS TEXT), ''),
        COALESCE(CAST(url AS TEXT), ''),
        auth_header_name,
        auth_header_value,
        CASE WHEN CAST(enabled AS INTEGER) = 1 THEN 1 ELSE 0 END,
        MIN(60000, MAX(1000, COALESCE(CAST(timeout_ms AS INTEGER), 15000))),
        CASE WHEN tool_access_mode IN ('all', 'allowlist', 'blocklist') THEN tool_access_mode ELSE 'all' END,
        COALESCE(CAST(tool_list_json AS TEXT), '[]'),
        COALESCE(CAST(cached_tools_json AS TEXT), '[]'),
        CASE WHEN last_status IN ('unknown', 'ok', 'error') THEN last_status ELSE 'unknown' END,
        last_error,
        ${nullableIntOrNull(cols, "last_checked_at")},
        COALESCE(CAST(created_at AS INTEGER), 0),
        COALESCE(CAST(updated_at AS INTEGER), 0)
      FROM mcp_servers
      WHERE id IS NOT NULL;
    `,
  },
  {
    name: "bot_settings",
    createSql: (t) => `CREATE TABLE IF NOT EXISTS ${t} (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL CHECK(json_valid(value_json)),
      updated_at INTEGER NOT NULL
    ) STRICT;`,
    buildInsertSql: (_cols, target) => `
      INSERT INTO ${target} (key, value_json, updated_at)
      SELECT key, value_json, COALESCE(CAST(updated_at AS INTEGER), 0)
      FROM bot_settings
      WHERE key IS NOT NULL AND json_valid(value_json);
    `,
  },
];

function getUserTables(db: Database): Set<string> {
  const rows = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all();
  return new Set(rows.map((r) => r.name));
}

function getTableColumns(db: Database, table: string): Set<string> {
  const rows = db
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all();
  return new Set(rows.map((r) => r.name));
}

function snapshotSqliteSequence(db: Database): Map<string, number> {
  const hasSeqTable = db
    .query<{ found: number }, []>(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence' LIMIT 1",
    )
    .get();
  if (!hasSeqTable) return new Map();

  const rows = db
    .query<{ name: string; seq: number }, []>(
      "SELECT name, seq FROM sqlite_sequence",
    )
    .all();
  return new Map(rows.map((r) => [r.name, r.seq]));
}

function restoreSqliteSequence(
  db: Database,
  snapshot: ReadonlyMap<string, number>,
): void {
  if (snapshot.size === 0) return;

  const hasSeqTable = db
    .query<{ found: number }, []>(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence' LIMIT 1",
    )
    .get();
  if (!hasSeqTable) return;

  const canonicalNames = new Set(TABLE_SPECS.map((s) => s.name));
  const selectSeq = db.prepare<{ seq: number }, [string]>(
    "SELECT seq FROM sqlite_sequence WHERE name = ?",
  );
  const insertSeq = db.prepare<never, [string, number]>(
    "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
  );
  const updateSeq = db.prepare<never, [number, string]>(
    "UPDATE sqlite_sequence SET seq = ? WHERE name = ?",
  );

  for (const [name, oldSeq] of snapshot) {
    if (!canonicalNames.has(name)) continue;
    const current = selectSeq.get(name);
    if (!current) {
      insertSeq.run(name, oldSeq);
    } else if (oldSeq > current.seq) {
      updateSeq.run(oldSeq, name);
    }
  }
}

function createCanonicalSchema(db: Database): void {
  for (const spec of TABLE_SPECS) {
    db.run(spec.createSql(spec.name));
  }
  for (const indexSql of INDEX_STATEMENTS) {
    db.run(indexSql);
  }
}

function upgradeFromV0(
  db: Database,
  existingTables: ReadonlySet<string>,
): void {
  const prevForeignKeys =
    db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys;").get()
      ?.foreign_keys ?? 0;

  // SQLite ignores PRAGMA foreign_keys changes inside a transaction.
  if (prevForeignKeys === 1) {
    db.run("PRAGMA foreign_keys = OFF;");
  }

  try {
    runWriteTransaction(db, () => {
      const sequenceSnapshot = snapshotSqliteSequence(db);

      // Ensure chat_threads exists and backfills any orphaned thread_keys from chat_events
      // before rebuilding child tables that reference chat_threads.
      if (
        existingTables.has("chat_events") &&
        !existingTables.has("chat_threads")
      ) {
        db.run(TABLE_SPECS[0]!.createSql("chat_threads"));
      }
      if (existingTables.has("chat_events")) {
        db.run(`
          INSERT OR IGNORE INTO chat_threads (thread_key, epoch, start_seq, updated_at)
          SELECT thread_key, 1, 1, COALESCE(MAX(CAST(created_at AS INTEGER)), 0)
          FROM chat_events
          WHERE kind IN ('message', 'edit', 'assistant')
            AND role IN ('user', 'assistant')
            AND thread_key IS NOT NULL
          GROUP BY thread_key;
        `);
      }

      for (const spec of TABLE_SPECS) {
        if (!existingTables.has(spec.name)) {
          db.run(spec.createSql(spec.name));
          continue;
        }

        const tempName = `${spec.name}__v1`;
        const cols = getTableColumns(db, spec.name);
        db.run(`DROP TABLE IF EXISTS ${tempName};`);
        db.run(spec.createSql(tempName));
        db.run(spec.buildInsertSql(cols, tempName));
        db.run(`DROP TABLE ${spec.name};`);
        db.run(`ALTER TABLE ${tempName} RENAME TO ${spec.name};`);
      }

      for (const indexSql of INDEX_STATEMENTS) {
        db.run(indexSql);
      }

      restoreSqliteSequence(db, sequenceSnapshot);

      const fkViolations = db.query("PRAGMA foreign_key_check;").all();
      if (fkViolations.length > 0) {
        throw new Error(
          `Database migration v0->v1 failed foreign_key_check with ${fkViolations.length} violation(s).`,
        );
      }

      db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION};`);
    });
  } finally {
    if (prevForeignKeys === 1) {
      db.run("PRAGMA foreign_keys = ON;");
    }
  }
}

export function migrateDatabase(db: Database): void {
  const version =
    db.query<{ user_version: number }, []>("PRAGMA user_version;").get()
      ?.user_version ?? 0;

  if (version === LATEST_SCHEMA_VERSION) {
    return;
  }
  if (version > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported database schema version ${version} (max supported: ${LATEST_SCHEMA_VERSION}).`,
    );
  }

  const existingTables = getUserTables(db);
  if (existingTables.size === 0) {
    runWriteTransaction(db, () => {
      createCanonicalSchema(db);
      db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION};`);
    });
    return;
  }

  upgradeFromV0(db, existingTables);
}
