import type { Database, Statement } from "bun:sqlite";
import { DEFAULT_MODEL } from "../agent.ts";
import { DEFAULT_TRANSCRIPTION_MODEL } from "../audio-transcriber.ts";
import { runWriteTransaction } from "../sqlite-helpers.ts";
import {
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  DEFAULT_MAX_PHOTO_DIMENSION,
  DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST,
} from "../telegram-media.ts";
import {
  type ChatThreadStoreOptions,
  DEFAULT_MAX_ACTIVE_IMAGES,
  DEFAULT_MAX_CONTEXT_CHARS,
  DEFAULT_MAX_RECENT_SUMMARIES,
} from "../thread-store.ts";
import {
  buildRuntimeSettingsDefaults,
  cloneRuntimeSettings,
  cloneSettingValue,
  DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT,
  DEFAULT_RUNTIME_SETTINGS,
  normalizeDomainList,
  normalizeTriggerAlias,
  type RuntimeSettingKey,
  type RuntimeSettings,
  type RuntimeSettingsDefaultsInput,
  type RuntimeSettingsSnapshot,
  SETTING_KEY_SET,
  SETTING_KEYS,
  SettingsValidationError,
  validateRuntimeSettingsPatch,
  valuesEqual,
} from "./settings-schema.ts";

export {
  DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT,
  DEFAULT_RUNTIME_SETTINGS,
  normalizeDomainList,
  normalizeTriggerAlias,
  type RuntimeSettingKey,
  type RuntimeSettings,
  type RuntimeSettingsDefaultsInput,
  type RuntimeSettingsSnapshot,
  SettingsValidationError,
};

interface SettingRow {
  key: string;
  value_json: string;
}

function buildDefaults(input: RuntimeSettingsDefaultsInput): RuntimeSettings {
  const defaults = buildRuntimeSettingsDefaults({
    ...input,
    model: input.model?.trim() || DEFAULT_MODEL,
    maxContextChars: input.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS,
  });
  defaults.maxRecentSummaries = DEFAULT_MAX_RECENT_SUMMARIES;
  defaults.maxActiveImages = DEFAULT_MAX_ACTIVE_IMAGES;
  defaults.maxImagesPerRequest = DEFAULT_MAX_IMAGES_PER_REQUEST;
  defaults.maxImageBytes = DEFAULT_MAX_IMAGE_BYTES;
  defaults.maxTotalImageBytesPerRequest =
    DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST;
  defaults.maxPhotoDimension = DEFAULT_MAX_PHOTO_DIMENSION;
  defaults.transcriptionModel = DEFAULT_TRANSCRIPTION_MODEL;
  return defaults;
}

export function resolveThreadStoreBudgets(
  settings: Pick<
    RuntimeSettings,
    | "maxContextChars"
    | "retainContextPercent"
    | "maxSummaryPercent"
    | "maxRecentSummaries"
    | "maxActiveImages"
    | "imageContextCharWeight"
  >,
): ChatThreadStoreOptions {
  const retainContextChars = Math.floor(
    (settings.maxContextChars * settings.retainContextPercent) / 100,
  );
  const maxSummaryChars =
    settings.maxSummaryPercent === 0
      ? 0
      : Math.floor(
          (settings.maxContextChars * settings.maxSummaryPercent) / 100,
        );

  return {
    maxContextChars: settings.maxContextChars,
    retainContextChars,
    maxSummaryChars,
    maxRecentSummaries: settings.maxRecentSummaries,
    maxActiveImages: settings.maxActiveImages,
    imageContextCharWeight: settings.imageContextCharWeight,
  };
}

export class RuntimeSettingsStore {
  private readonly db: Database;
  private readonly defaults: RuntimeSettings;
  private current: RuntimeSettings;
  private overriddenKeys = new Set<RuntimeSettingKey>();

  private readonly selectAllStmt: Statement<SettingRow, []>;
  private readonly upsertStmt: Statement<never, [string, string, number]>;
  private readonly deleteStmt: Statement<never, [string]>;
  private readonly deleteAllStmt: Statement<never, []>;

  constructor(db: Database, defaultsInput: RuntimeSettingsDefaultsInput = {}) {
    this.db = db;
    this.defaults = buildDefaults(defaultsInput);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS bot_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL CHECK(json_valid(value_json)),
        updated_at INTEGER NOT NULL
      );
    `);

    this.selectAllStmt = this.db.prepare(
      "SELECT key, value_json FROM bot_settings",
    );
    this.upsertStmt = this.db.prepare(`
      INSERT INTO bot_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `);
    this.deleteStmt = this.db.prepare("DELETE FROM bot_settings WHERE key = ?");
    this.deleteAllStmt = this.db.prepare("DELETE FROM bot_settings");

    this.current = cloneRuntimeSettings(this.defaults);
    this.reloadFromDb();
  }

  private reloadFromDb(): void {
    const rows = this.selectAllStmt.all();
    const rawPatch: Record<string, unknown> = {};
    for (const row of rows) {
      if (!SETTING_KEY_SET.has(row.key)) {
        continue;
      }
      try {
        rawPatch[row.key] = JSON.parse(row.value_json);
      } catch {
        // Ignore corrupted JSON rows safely and fall back to default.
      }
    }

    const { next, fieldErrors } = validateRuntimeSettingsPatch(
      this.defaults,
      rawPatch,
    );

    if (Object.keys(fieldErrors).length === 0) {
      this.current = next;
    } else {
      // Apply valid keys individually so a single stale override cannot break boot.
      let merged = cloneRuntimeSettings(this.defaults);
      for (const [key, value] of Object.entries(rawPatch)) {
        if (fieldErrors[key]) {
          continue;
        }
        const single = validateRuntimeSettingsPatch(merged, { [key]: value });
        if (Object.keys(single.fieldErrors).length === 0) {
          merged = single.next;
        }
      }
      this.current = merged;
    }

    this.recomputeOverriddenKeys();
  }

  private recomputeOverriddenKeys(): void {
    const nextOverrides = new Set<RuntimeSettingKey>();
    for (const key of SETTING_KEYS) {
      if (!valuesEqual(this.current[key], this.defaults[key])) {
        nextOverrides.add(key);
      }
    }
    this.overriddenKeys = nextOverrides;
  }

  get(): RuntimeSettings {
    return this.current;
  }

  getDefaults(): RuntimeSettings {
    return cloneRuntimeSettings(this.defaults);
  }

  getSnapshot(): RuntimeSettingsSnapshot {
    return {
      settings: cloneRuntimeSettings(this.current),
      defaults: cloneRuntimeSettings(this.defaults),
      overriddenKeys: [...this.overriddenKeys],
    };
  }

  validatePatch(patch: unknown): {
    next: RuntimeSettings;
    fieldErrors: Record<string, string>;
  } {
    return validateRuntimeSettingsPatch(this.current, patch);
  }

  update(patch: unknown): RuntimeSettingsSnapshot {
    const { next, fieldErrors } = validateRuntimeSettingsPatch(
      this.current,
      patch,
    );
    if (Object.keys(fieldErrors).length > 0) {
      throw new SettingsValidationError(
        "Invalid settings values.",
        fieldErrors,
      );
    }

    const now = Date.now();
    runWriteTransaction(this.db, () => {
      for (const key of SETTING_KEYS) {
        const nextVal = next[key];
        const defaultVal = this.defaults[key];
        if (valuesEqual(nextVal, defaultVal)) {
          this.deleteStmt.run(key);
        } else {
          this.upsertStmt.run(key, JSON.stringify(nextVal), now);
        }
      }
    });

    this.current = next;
    this.recomputeOverriddenKeys();
    return this.getSnapshot();
  }

  reset(keys?: readonly string[]): RuntimeSettingsSnapshot {
    if (keys === undefined || keys.length === 0) {
      runWriteTransaction(this.db, () => {
        this.deleteAllStmt.run();
      });
      this.current = cloneRuntimeSettings(this.defaults);
      this.overriddenKeys.clear();
      return this.getSnapshot();
    }

    const patch: Record<string, unknown> = {};
    for (const key of keys) {
      if (!SETTING_KEY_SET.has(key)) {
        throw new SettingsValidationError(`Unknown setting key "${key}".`, {
          [key]: `Unknown setting key "${key}".`,
        });
      }
      const typedKey = key as RuntimeSettingKey;
      patch[typedKey] = cloneSettingValue(this.defaults[typedKey]);
    }

    return this.update(patch);
  }
}
