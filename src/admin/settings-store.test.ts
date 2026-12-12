import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL } from "../agent.ts";
import {
  resolveThreadStoreBudgets,
  RuntimeSettingsStore,
  SettingsValidationError,
} from "./settings-store.ts";
import {
  cloneRuntimeSettings,
  computeSettingsDiff,
  formatBytes,
  formatCompactNumber,
  formatUptime,
  isSettingsDirty,
  validateDraftSettings,
} from "./web/state.ts";

describe("RuntimeSettingsStore", () => {
  test("returns merged env/code defaults with zero overrides initially", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db, {
      model: "openai/gpt-4.1-mini",
      compactionModel: "google/gemini-2.5-flash",
      maxContextChars: 80_000,
    });

    const snapshot = store.getSnapshot();
    expect(snapshot.settings.model).toBe("openai/gpt-4.1-mini");
    expect(snapshot.settings.compactionModel).toBe("google/gemini-2.5-flash");
    expect(snapshot.settings.maxContextChars).toBe(80_000);
    expect(snapshot.settings.repliesEnabled).toBe(true);
    expect(snapshot.settings.allowedChatIds).toEqual([]);
    expect(snapshot.overriddenKeys).toEqual([]);
    db.close();
  });

  test("persists sparse overrides across store restarts and removes rows when reverted to default", () => {
    const db = new Database(":memory:");
    const store1 = new RuntimeSettingsStore(db);

    const updated = store1.update({
      model: "anthropic/claude-sonnet-4",
      customInstructions: "  Keep replies concise and friendly.  ",
      repliesEnabled: false,
      allowedChatIds: [-1001, -1002, -1001],
      maxContextChars: 64_000,
    });

    expect(updated.settings.model).toBe("anthropic/claude-sonnet-4");
    expect(updated.settings.customInstructions).toBe(
      "Keep replies concise and friendly.",
    );
    expect(updated.settings.repliesEnabled).toBe(false);
    expect(updated.settings.allowedChatIds).toEqual([-1001, -1002]);
    expect(updated.overriddenKeys).toEqual([
      "model",
      "customInstructions",
      "repliesEnabled",
      "allowedChatIds",
      "maxContextChars",
    ]);

    // Reload from same SQLite database
    const store2 = new RuntimeSettingsStore(db);
    expect(store2.get()).toEqual(updated.settings);
    expect(store2.getSnapshot().overriddenKeys).toEqual(updated.overriddenKeys);

    // Setting back to default removes DB row
    const reverted = store2.update({ model: DEFAULT_MODEL });
    expect(reverted.overriddenKeys).not.toContain("model");
    const rows = db
      .prepare<{ key: string }, []>("SELECT key FROM bot_settings")
      .all();
    expect(rows.map((r) => r.key)).not.toContain("model");
    db.close();
  });

  test("validates bounds, unknown keys, and cross-field constraints atomically", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    expect(() =>
      store.update({
        model: "valid/model",
        unknownKey: 123,
      }),
    ).toThrow(SettingsValidationError);

    // Atomic: valid model key must not have been persisted when unknownKey failed
    expect(store.get().model).toBe(DEFAULT_MODEL);

    // Cross-field: retainContextPercent + maxSummaryPercent > 90
    try {
      store.update({ retainContextPercent: 60, maxSummaryPercent: 35 });
      throw new Error("Expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      expect(
        (error as SettingsValidationError).fieldErrors.maxSummaryPercent,
      ).toBeDefined();
    }

    // Cross-field: maxTotalImageBytesPerRequest < maxImageBytes
    try {
      store.update({
        maxImageBytes: 8 * 1024 * 1024,
        maxTotalImageBytesPerRequest: 4 * 1024 * 1024,
      });
      throw new Error("Expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      expect(
        (error as SettingsValidationError).fieldErrors
          .maxTotalImageBytesPerRequest,
      ).toBeDefined();
    }

    // Cross-field: mediaGroupMaxWaitMs < mediaGroupDebounceMs
    try {
      store.update({
        mediaGroupDebounceMs: 3_000,
        mediaGroupMaxWaitMs: 1_500,
      });
      throw new Error("Expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      expect(
        (error as SettingsValidationError).fieldErrors.mediaGroupMaxWaitMs,
      ).toBeDefined();
    }

    // Positive chat IDs rejected for Telegram group allowlist
    try {
      store.update({ allowedChatIds: [12345] });
      throw new Error("Expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      expect(
        (error as SettingsValidationError).fieldErrors.allowedChatIds,
      ).toBeDefined();
    }

    db.close();
  });

  test("supports partial and full reset to defaults", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    store.update({
      model: "openai/gpt-4.1-mini",
      imagesEnabled: false,
      imageDetail: "high",
    });

    const partial = store.reset(["model"]);
    expect(partial.settings.model).toBe(DEFAULT_MODEL);
    expect(partial.settings.imagesEnabled).toBe(false);
    expect(partial.overriddenKeys).toEqual(["imagesEnabled", "imageDetail"]);

    const full = store.reset();
    expect(full.settings).toEqual(store.getDefaults());
    expect(full.overriddenKeys).toEqual([]);
    db.close();
  });

  test("resolves thread store budgets dynamically including zero summary budget", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    const defaultsBudgets = resolveThreadStoreBudgets(store.get());
    expect(defaultsBudgets).toEqual({
      maxContextChars: 120_000,
      retainContextChars: 60_000,
      maxSummaryChars: 30_000,
      maxRecentSummaries: 4,
      maxActiveImages: 10,
      imageContextCharWeight: 4_000,
    });

    store.update({
      maxContextChars: 50_000,
      retainContextPercent: 60,
      maxSummaryPercent: 0,
    });
    expect(resolveThreadStoreBudgets(store.get())).toEqual({
      maxContextChars: 50_000,
      retainContextChars: 30_000,
      maxSummaryChars: 0,
      maxRecentSummaries: 4,
      maxActiveImages: 10,
      imageContextCharWeight: 4_000,
    });
    db.close();
  });
});

describe("admin web state helpers", () => {
  test("computes minimal diffs, dirty flags, client validation, and formatters", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);
    const saved = store.getSnapshot().settings;
    const draft = cloneRuntimeSettings(saved);

    expect(isSettingsDirty(saved, draft)).toBe(false);
    expect(computeSettingsDiff(saved, draft)).toEqual({});

    draft.model = "anthropic/claude-sonnet-4";
    draft.allowedChatIds = [-100999];
    expect(isSettingsDirty(saved, draft)).toBe(true);
    expect(computeSettingsDiff(saved, draft)).toEqual({
      model: "anthropic/claude-sonnet-4",
      allowedChatIds: [-100999],
    });

    expect(validateDraftSettings(draft)).toEqual({});

    draft.retainContextPercent = 70;
    draft.maxSummaryPercent = 30;
    expect(validateDraftSettings(draft).maxSummaryPercent).toBeDefined();

    expect(formatCompactNumber(120_000)).toBe("120k");
    expect(formatCompactNumber(1_500_000)).toBe("1.5M");
    expect(formatBytes(null)).toBe("In-memory");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(formatUptime(90_061)).toBe("1d 1h 1m");
    db.close();
  });
});
