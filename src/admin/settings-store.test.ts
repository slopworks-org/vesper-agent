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
    expect(snapshot.settings.allowedUserIds).toEqual([]);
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
      allowedUserIds: [202, 101, 202, 303],
      maxContextChars: 64_000,
    });

    expect(updated.settings.model).toBe("anthropic/claude-sonnet-4");
    expect(updated.settings.customInstructions).toBe(
      "Keep replies concise and friendly.",
    );
    expect(updated.settings.repliesEnabled).toBe(false);
    expect(updated.settings.allowedChatIds).toEqual([-1001, -1002]);
    expect(updated.settings.allowedUserIds).toEqual([202, 101, 303]);
    expect(updated.overriddenKeys).toEqual([
      "model",
      "customInstructions",
      "repliesEnabled",
      "allowedChatIds",
      "allowedUserIds",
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

    // Invalid allowedUserIds rejected (non-array, > 500, zero, negative, float, unsafe)
    for (const invalidAllowedUsers of [
      "12345",
      Array.from({ length: 501 }, (_, idx) => idx + 1),
      [0],
      [-1001],
      [12.5],
      [Number.MAX_SAFE_INTEGER + 1],
    ]) {
      try {
        store.update({ allowedUserIds: invalidAllowedUsers });
        throw new Error("Expected validation failure");
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsValidationError);
        expect(
          (error as SettingsValidationError).fieldErrors.allowedUserIds,
        ).toBeDefined();
      }
    }

    db.close();
  });

  test("falls back gracefully on corrupt allowedUserIds DB rows while preserving valid overrides", () => {
    const db = new Database(":memory:");
    const store1 = new RuntimeSettingsStore(db);
    store1.update({
      model: "openai/gpt-4.1-mini",
      allowedChatIds: [-1001],
    });

    // Inject invalid JSON / invalid array value directly into bot_settings
    db.prepare(
      "INSERT OR REPLACE INTO bot_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
    ).run("allowedUserIds", JSON.stringify([-10, 0]), Date.now());

    const store2 = new RuntimeSettingsStore(db);
    expect(store2.get().model).toBe("openai/gpt-4.1-mini");
    expect(store2.get().allowedChatIds).toEqual([-1001]);
    expect(store2.get().allowedUserIds).toEqual([]);
    db.close();
  });

  test("supports partial and full reset to defaults", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    store.update({
      model: "openai/gpt-4.1-mini",
      imagesEnabled: false,
      imageDetail: "high",
      allowedUserIds: [111, 222],
    });

    const partial = store.reset(["model", "allowedUserIds"]);
    expect(partial.settings.model).toBe(DEFAULT_MODEL);
    expect(partial.settings.allowedUserIds).toEqual([]);
    expect(partial.settings.imagesEnabled).toBe(false);
    expect(partial.overriddenKeys).toEqual(["imagesEnabled", "imageDetail"]);

    const full = store.reset();
    expect(full.settings).toEqual(store.getDefaults());
    expect(full.overriddenKeys).toEqual([]);
    db.close();
  });

  test("persists, validates, and resets provider pinning settings", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db, {
      model: "deepseek/deepseek-v4.1-flash",
      modelProvider: "modelrun/fp8",
    });

    expect(store.get().modelProvider).toBe("modelrun/fp8");
    expect(store.get().modelProviderAllowFallbacks).toBe(true);
    expect(store.get().compactionProvider).toBeNull();
    expect(store.get().compactionProviderAllowFallbacks).toBe(true);

    const updated = store.update({
      modelProvider: "  deepinfra/fp8  ",
      modelProviderAllowFallbacks: false,
      compactionModel: "google/gemini-2.5-flash",
      compactionProvider: "google-ai-studio",
      compactionProviderAllowFallbacks: false,
    });
    expect(updated.settings.modelProvider).toBe("deepinfra/fp8");
    expect(updated.settings.modelProviderAllowFallbacks).toBe(false);
    expect(updated.settings.compactionProvider).toBe("google-ai-studio");
    expect(updated.settings.compactionProviderAllowFallbacks).toBe(false);
    expect(updated.overriddenKeys).toContain("modelProviderAllowFallbacks");
    expect(updated.overriddenKeys).toContain(
      "compactionProviderAllowFallbacks",
    );

    // Clearing provider with empty string normalizes to null
    const cleared = store.update({
      modelProvider: "",
      compactionProvider: null,
    });
    expect(cleared.settings.modelProvider).toBeNull();
    expect(cleared.settings.compactionProvider).toBeNull();

    // Rejects invalid provider slugs and non-boolean fallback flags
    try {
      store.update({
        modelProvider: "has spaces",
        modelProviderAllowFallbacks: "yes",
      });
      throw new Error("Expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      const fieldErrors = (error as SettingsValidationError).fieldErrors;
      expect(fieldErrors.modelProvider).toBeDefined();
      expect(fieldErrors.modelProviderAllowFallbacks).toBeDefined();
    }

    db.close();
  });

  test("persists, validates, and resets reasoning effort and service tier settings", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    expect(store.get().modelReasoningEffort).toBeNull();
    expect(store.get().modelServiceTier).toBe("auto");
    expect(store.get().compactionReasoningEffort).toBe("none");
    expect(store.get().compactionServiceTier).toBe("auto");

    const updated = store.update({
      modelReasoningEffort: "high",
      modelServiceTier: "priority",
      compactionReasoningEffort: "low",
      compactionServiceTier: "flex",
    });
    expect(updated.settings.modelReasoningEffort).toBe("high");
    expect(updated.settings.modelServiceTier).toBe("priority");
    expect(updated.settings.compactionReasoningEffort).toBe("low");
    expect(updated.settings.compactionServiceTier).toBe("flex");
    expect(updated.overriddenKeys).toEqual(
      expect.arrayContaining([
        "modelReasoningEffort",
        "modelServiceTier",
        "compactionReasoningEffort",
        "compactionServiceTier",
      ]),
    );

    // Persists across restart
    const reloaded = new RuntimeSettingsStore(db);
    expect(reloaded.get().modelReasoningEffort).toBe("high");
    expect(reloaded.get().modelServiceTier).toBe("priority");
    expect(reloaded.get().compactionReasoningEffort).toBe("low");
    expect(reloaded.get().compactionServiceTier).toBe("flex");

    // Empty string resets reasoning effort to null (model default)
    const cleared = reloaded.update({
      modelReasoningEffort: "",
      compactionReasoningEffort: null,
    });
    expect(cleared.settings.modelReasoningEffort).toBeNull();
    expect(cleared.settings.compactionReasoningEffort).toBeNull();
    expect(cleared.overriddenKeys).not.toContain("modelReasoningEffort");
    expect(cleared.overriddenKeys).toContain("compactionReasoningEffort");

    // Rejects invalid effort and tier values
    try {
      reloaded.update({
        modelReasoningEffort: "turbo",
        modelServiceTier: "vip",
        compactionReasoningEffort: 42,
        compactionServiceTier: "fast",
      });
      throw new Error("Expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      const fieldErrors = (error as SettingsValidationError).fieldErrors;
      expect(fieldErrors.modelReasoningEffort).toBeDefined();
      expect(fieldErrors.modelServiceTier).toBeDefined();
      expect(fieldErrors.compactionReasoningEffort).toBeDefined();
      expect(fieldErrors.compactionServiceTier).toBeDefined();
    }

    const reset = reloaded.reset();
    expect(reset.settings.modelReasoningEffort).toBeNull();
    expect(reset.settings.modelServiceTier).toBe("auto");
    expect(reset.settings.compactionReasoningEffort).toBe("none");
    expect(reset.settings.compactionServiceTier).toBe("auto");
    expect(reset.overriddenKeys).toEqual([]);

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
    draft.allowedUserIds = [101, 202];
    expect(saved.allowedUserIds).toEqual([]);
    expect(isSettingsDirty(saved, draft)).toBe(true);
    expect(computeSettingsDiff(saved, draft)).toEqual({
      model: "anthropic/claude-sonnet-4",
      allowedChatIds: [-100999],
      allowedUserIds: [101, 202],
    });

    expect(validateDraftSettings(draft)).toEqual({});

    draft.allowedChatIds = [123];
    draft.allowedUserIds = [-5];
    const allowlistErrors = validateDraftSettings(draft);
    expect(allowlistErrors.allowedChatIds).toBeDefined();
    expect(allowlistErrors.allowedUserIds).toBeDefined();

    draft.allowedChatIds = [-100999];
    draft.allowedUserIds = [101, 202];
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
