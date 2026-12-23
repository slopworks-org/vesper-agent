import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL } from "../agent.ts";
import {
  DEFAULT_RUNTIME_SETTINGS,
  normalizeDomainList,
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
      maxActiveImages: 6,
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
      maxActiveImages: 6,
      imageContextCharWeight: 4_000,
    });
    db.close();
  });

  test("provides karma defaults and supports karmaModel default override", () => {
    const db = new Database(":memory:");
    const defaultStore = new RuntimeSettingsStore(db);
    expect(defaultStore.get()).toMatchObject({
      karmaEnabled: true,
      karmaModel: "google/gemini-decision-2",
      karmaWarningThreshold: 35,
      karmaCooldownThreshold: 15,
      karmaCooldownMinutes: 15,
      karmaRecoveryPerDay: 2,
      karmaRecoveryPauseHours: 24,
      karmaPenaltyMild: 10,
      karmaPenaltyModerate: 18,
      karmaPenaltySevere: 35,
      karmaFirstBlockDays: 7,
      karmaSecondBlockDays: 30,
      karmaProbationScore: 40,
      karmaConfidenceThreshold: 75,
    });
    expect(defaultStore.getSnapshot().overriddenKeys).toEqual([]);

    const customDefaultStore = new RuntimeSettingsStore(db, {
      karmaModel: "  openai/gpt-decision-1  ",
    });
    expect(customDefaultStore.get().karmaModel).toBe("openai/gpt-decision-1");
    expect(customDefaultStore.getSnapshot().overriddenKeys).toEqual([]);
    db.close();
  });

  test("validates karma setting bounds, types, and cross-field invariants", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    const invalidSingleFields: Array<{
      patch: Record<string, unknown>;
      errorKey: string;
    }> = [
      { patch: { karmaEnabled: "yes" }, errorKey: "karmaEnabled" },
      { patch: { karmaModel: "" }, errorKey: "karmaModel" },
      { patch: { karmaModel: "invalid model" }, errorKey: "karmaModel" },
      {
        patch: { karmaWarningThreshold: 9 },
        errorKey: "karmaWarningThreshold",
      },
      {
        patch: { karmaWarningThreshold: 81 },
        errorKey: "karmaWarningThreshold",
      },
      {
        patch: { karmaWarningThreshold: 35.5 },
        errorKey: "karmaWarningThreshold",
      },
      {
        patch: { karmaCooldownThreshold: 0 },
        errorKey: "karmaCooldownThreshold",
      },
      {
        patch: { karmaCooldownThreshold: 71 },
        errorKey: "karmaCooldownThreshold",
      },
      { patch: { karmaCooldownMinutes: 0 }, errorKey: "karmaCooldownMinutes" },
      {
        patch: { karmaCooldownMinutes: 1_441 },
        errorKey: "karmaCooldownMinutes",
      },
      { patch: { karmaRecoveryPerDay: -1 }, errorKey: "karmaRecoveryPerDay" },
      { patch: { karmaRecoveryPerDay: 51 }, errorKey: "karmaRecoveryPerDay" },
      {
        patch: { karmaRecoveryPauseHours: -1 },
        errorKey: "karmaRecoveryPauseHours",
      },
      {
        patch: { karmaRecoveryPauseHours: 169 },
        errorKey: "karmaRecoveryPauseHours",
      },
      { patch: { karmaPenaltyMild: 0 }, errorKey: "karmaPenaltyMild" },
      { patch: { karmaPenaltyMild: 51 }, errorKey: "karmaPenaltyMild" },
      { patch: { karmaPenaltyModerate: 0 }, errorKey: "karmaPenaltyModerate" },
      { patch: { karmaPenaltyModerate: 81 }, errorKey: "karmaPenaltyModerate" },
      { patch: { karmaPenaltySevere: 0 }, errorKey: "karmaPenaltySevere" },
      { patch: { karmaPenaltySevere: 101 }, errorKey: "karmaPenaltySevere" },
      { patch: { karmaFirstBlockDays: 0 }, errorKey: "karmaFirstBlockDays" },
      { patch: { karmaFirstBlockDays: 366 }, errorKey: "karmaFirstBlockDays" },
      { patch: { karmaSecondBlockDays: 0 }, errorKey: "karmaSecondBlockDays" },
      {
        patch: { karmaSecondBlockDays: 366 },
        errorKey: "karmaSecondBlockDays",
      },
      { patch: { karmaProbationScore: 9 }, errorKey: "karmaProbationScore" },
      { patch: { karmaProbationScore: 101 }, errorKey: "karmaProbationScore" },
      {
        patch: { karmaConfidenceThreshold: 49 },
        errorKey: "karmaConfidenceThreshold",
      },
      {
        patch: { karmaConfidenceThreshold: 100 },
        errorKey: "karmaConfidenceThreshold",
      },
    ];

    for (const { patch, errorKey } of invalidSingleFields) {
      try {
        store.update(patch);
        throw new Error(`Expected validation failure for ${errorKey}`);
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsValidationError);
        expect(
          (error as SettingsValidationError).fieldErrors[errorKey],
        ).toBeDefined();
      }
    }

    // Cross-field: karmaCooldownThreshold < karmaWarningThreshold
    for (const patch of [
      { karmaWarningThreshold: 30, karmaCooldownThreshold: 30 },
      { karmaWarningThreshold: 30, karmaCooldownThreshold: 35 },
    ]) {
      try {
        store.update(patch);
        throw new Error("Expected cooldown/warning threshold failure");
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsValidationError);
        expect(
          (error as SettingsValidationError).fieldErrors.karmaCooldownThreshold,
        ).toBe("Cooldown threshold must be lower than warning threshold.");
      }
    }

    // Cross-field: karmaPenaltyModerate >= karmaPenaltyMild
    try {
      store.update({ karmaPenaltyMild: 20, karmaPenaltyModerate: 19 });
      throw new Error("Expected moderate/mild penalty failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      expect(
        (error as SettingsValidationError).fieldErrors.karmaPenaltyModerate,
      ).toBe("Moderate penalty must be greater than or equal to mild penalty.");
    }

    // Cross-field: karmaPenaltySevere >= karmaPenaltyModerate
    try {
      store.update({ karmaPenaltyModerate: 30, karmaPenaltySevere: 29 });
      throw new Error("Expected severe/moderate penalty failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      expect(
        (error as SettingsValidationError).fieldErrors.karmaPenaltySevere,
      ).toBe(
        "Severe penalty must be greater than or equal to moderate penalty.",
      );
    }

    // Cross-field: karmaSecondBlockDays >= karmaFirstBlockDays
    try {
      store.update({ karmaFirstBlockDays: 14, karmaSecondBlockDays: 13 });
      throw new Error("Expected second/first block duration failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsValidationError);
      expect(
        (error as SettingsValidationError).fieldErrors.karmaSecondBlockDays,
      ).toBe(
        "Second block duration must be greater than or equal to first block duration.",
      );
    }

    // Boundary values and equalities allowed
    const boundary = store.update({
      karmaEnabled: false,
      karmaModel: "  anthropic/claude-decision-1  ",
      karmaWarningThreshold: 10,
      karmaCooldownThreshold: 1,
      karmaCooldownMinutes: 1_440,
      karmaRecoveryPerDay: 0,
      karmaRecoveryPauseHours: 0,
      karmaPenaltyMild: 50,
      karmaPenaltyModerate: 50,
      karmaPenaltySevere: 50,
      karmaFirstBlockDays: 365,
      karmaSecondBlockDays: 365,
      karmaProbationScore: 100,
      karmaConfidenceThreshold: 99,
    });
    expect(boundary.settings.karmaEnabled).toBe(false);
    expect(boundary.settings.karmaModel).toBe("anthropic/claude-decision-1");
    expect(boundary.settings.karmaPenaltyModerate).toBe(50);
    expect(boundary.settings.karmaPenaltySevere).toBe(50);
    expect(boundary.settings.karmaSecondBlockDays).toBe(365);

    db.close();
  });

  test("persists and resets karma settings across restarts", () => {
    const db = new Database(":memory:");
    const store1 = new RuntimeSettingsStore(db);

    const updated = store1.update({
      karmaEnabled: false,
      karmaModel: "openai/gpt-decision-2",
      karmaWarningThreshold: 45,
      karmaCooldownThreshold: 20,
      karmaCooldownMinutes: 30,
      karmaRecoveryPerDay: 5,
      karmaRecoveryPauseHours: 12,
      karmaPenaltyMild: 8,
      karmaPenaltyModerate: 20,
      karmaPenaltySevere: 45,
      karmaFirstBlockDays: 3,
      karmaSecondBlockDays: 14,
      karmaProbationScore: 55,
      karmaConfidenceThreshold: 85,
    });
    expect(updated.overriddenKeys).toHaveLength(14);

    const store2 = new RuntimeSettingsStore(db);
    expect(store2.get()).toEqual(updated.settings);
    expect(store2.getSnapshot().overriddenKeys).toEqual(updated.overriddenKeys);

    const partial = store2.reset(["karmaEnabled", "karmaModel"]);
    expect(partial.settings.karmaEnabled).toBe(true);
    expect(partial.settings.karmaModel).toBe("google/gemini-decision-2");
    expect(partial.overriddenKeys).not.toContain("karmaEnabled");
    expect(partial.overriddenKeys).not.toContain("karmaModel");
    expect(partial.overriddenKeys).toContain("karmaWarningThreshold");

    const full = store2.reset();
    expect(full.settings).toEqual(store2.getDefaults());
    expect(full.overriddenKeys).toEqual([]);
    db.close();
  });

  test("provides tool defaults and supports env-seeded defaults", () => {
    const db = new Database(":memory:");
    const defaultStore = new RuntimeSettingsStore(db);

    expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject({
      toolsEnabled: true,
      toolsMaxSteps: 5,
      toolsTimeoutMs: 15_000,
      toolsMaxOutputChars: 8_000,
      toolWebSearchEnabled: true,
      toolWebSearchMaxResults: 5,
      toolUrlFetchEnabled: true,
      toolUrlFetchAllowedDomains: [],
      toolUrlFetchBlockedDomains: [],
      toolRemindersEnabled: true,
      toolRemindersMaxPerChat: 10,
    });
    expect(defaultStore.get()).toMatchObject({
      toolsEnabled: true,
      toolsMaxSteps: 5,
      toolsTimeoutMs: 15_000,
      toolsMaxOutputChars: 8_000,
      toolWebSearchEnabled: true,
      toolWebSearchMaxResults: 5,
      toolUrlFetchEnabled: true,
      toolUrlFetchAllowedDomains: [],
      toolUrlFetchBlockedDomains: [],
      toolRemindersEnabled: true,
      toolRemindersMaxPerChat: 10,
    });
    expect(defaultStore.getSnapshot().overriddenKeys).toEqual([]);

    const seededStore = new RuntimeSettingsStore(db, {
      toolsEnabled: false,
    });
    expect(seededStore.get().toolsEnabled).toBe(false);
    expect(seededStore.getSnapshot().overriddenKeys).toEqual([]);
    db.close();
  });

  test("validates tool settings, domain lists, and boundaries", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    const invalidSingleFields: Array<{
      patch: Record<string, unknown>;
      errorKey: string;
    }> = [
      { patch: { toolsEnabled: "yes" }, errorKey: "toolsEnabled" },
      { patch: { toolsMaxSteps: 0 }, errorKey: "toolsMaxSteps" },
      { patch: { toolsMaxSteps: 13 }, errorKey: "toolsMaxSteps" },
      { patch: { toolsMaxSteps: 2.5 }, errorKey: "toolsMaxSteps" },
      { patch: { toolsTimeoutMs: 2_999 }, errorKey: "toolsTimeoutMs" },
      { patch: { toolsTimeoutMs: 60_001 }, errorKey: "toolsTimeoutMs" },
      { patch: { toolsMaxOutputChars: 999 }, errorKey: "toolsMaxOutputChars" },
      {
        patch: { toolsMaxOutputChars: 32_001 },
        errorKey: "toolsMaxOutputChars",
      },
      {
        patch: { toolWebSearchEnabled: 1 },
        errorKey: "toolWebSearchEnabled",
      },
      {
        patch: { toolWebSearchMaxResults: 0 },
        errorKey: "toolWebSearchMaxResults",
      },
      {
        patch: { toolWebSearchMaxResults: 11 },
        errorKey: "toolWebSearchMaxResults",
      },
      {
        patch: { toolUrlFetchEnabled: "false" },
        errorKey: "toolUrlFetchEnabled",
      },
      {
        patch: { toolUrlFetchAllowedDomains: "example.com" },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: [123] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: [""] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["localhost"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["https://example.com"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["*.example.com"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["example.com/path"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["example.com:8080"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["-example.com"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["example-.com"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: [".example.com"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["example.com."] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["example..com"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchAllowedDomains: ["127.0.0.1"] },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: {
          toolUrlFetchAllowedDomains: Array.from(
            { length: 101 },
            (_, idx) => `d${idx}.example.com`,
          ),
        },
        errorKey: "toolUrlFetchAllowedDomains",
      },
      {
        patch: { toolUrlFetchBlockedDomains: ["bad_domain.com"] },
        errorKey: "toolUrlFetchBlockedDomains",
      },
      {
        patch: { toolUrlFetchBlockedDomains: [`${"a".repeat(64)}.com`] },
        errorKey: "toolUrlFetchBlockedDomains",
      },
      {
        patch: { toolRemindersEnabled: null },
        errorKey: "toolRemindersEnabled",
      },
      {
        patch: { toolRemindersMaxPerChat: 0 },
        errorKey: "toolRemindersMaxPerChat",
      },
      {
        patch: { toolRemindersMaxPerChat: 101 },
        errorKey: "toolRemindersMaxPerChat",
      },
    ];

    for (const { patch, errorKey } of invalidSingleFields) {
      try {
        store.update(patch);
        throw new Error(`Expected validation failure for ${errorKey}`);
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsValidationError);
        expect(
          (error as SettingsValidationError).fieldErrors[errorKey],
        ).toBeDefined();
      }
    }

    // Valid boundaries, normalization, deduplication, and coexistence of allow/block lists
    const boundary = store.update({
      toolsEnabled: false,
      toolsMaxSteps: 12,
      toolsTimeoutMs: 60_000,
      toolsMaxOutputChars: 32_000,
      toolWebSearchEnabled: false,
      toolWebSearchMaxResults: 10,
      toolUrlFetchEnabled: false,
      toolUrlFetchAllowedDomains: [
        "  Example.COM  ",
        "sub.example.com",
        "example.com",
        "my-app-1.example.co.uk",
      ],
      toolUrlFetchBlockedDomains: [
        "PRIVATE.EXAMPLE.COM",
        "xn--bcher-kva.example",
      ],
      toolRemindersEnabled: false,
      toolRemindersMaxPerChat: 100,
    });
    expect(boundary.settings.toolsEnabled).toBe(false);
    expect(boundary.settings.toolsMaxSteps).toBe(12);
    expect(boundary.settings.toolsTimeoutMs).toBe(60_000);
    expect(boundary.settings.toolsMaxOutputChars).toBe(32_000);
    expect(boundary.settings.toolWebSearchEnabled).toBe(false);
    expect(boundary.settings.toolWebSearchMaxResults).toBe(10);
    expect(boundary.settings.toolUrlFetchEnabled).toBe(false);
    expect(boundary.settings.toolUrlFetchAllowedDomains).toEqual([
      "example.com",
      "sub.example.com",
      "my-app-1.example.co.uk",
    ]);
    expect(boundary.settings.toolUrlFetchBlockedDomains).toEqual([
      "private.example.com",
      "xn--bcher-kva.example",
    ]);
    expect(boundary.settings.toolRemindersEnabled).toBe(false);
    expect(boundary.settings.toolRemindersMaxPerChat).toBe(100);
    expect(boundary.overriddenKeys).toHaveLength(11);

    // Lower bounds also accepted
    const minBounds = store.update({
      toolsMaxSteps: 1,
      toolsTimeoutMs: 3_000,
      toolsMaxOutputChars: 1_000,
      toolWebSearchMaxResults: 1,
      toolRemindersMaxPerChat: 1,
    });
    expect(minBounds.settings.toolsMaxSteps).toBe(1);
    expect(minBounds.settings.toolsTimeoutMs).toBe(3_000);
    expect(minBounds.settings.toolsMaxOutputChars).toBe(1_000);
    expect(minBounds.settings.toolWebSearchMaxResults).toBe(1);
    expect(minBounds.settings.toolRemindersMaxPerChat).toBe(1);

    // Pure normalizeDomainList helper
    expect(
      normalizeDomainList(
        ["  Docs.Example.com ", "docs.example.com", "api.example.com"],
        "toolUrlFetchAllowedDomains",
      ),
    ).toEqual(["docs.example.com", "api.example.com"]);
    expect(() =>
      normalizeDomainList(
        ["https://example.com"],
        "toolUrlFetchAllowedDomains",
      ),
    ).toThrow(SettingsValidationError);

    db.close();
  });

  test("persists, clones, reverts, and resets tool settings across restarts", () => {
    const db = new Database(":memory:");
    const store1 = new RuntimeSettingsStore(db);

    const updated = store1.update({
      toolsMaxSteps: 8,
      toolWebSearchMaxResults: 8,
      toolUrlFetchAllowedDomains: ["docs.example.com", "api.example.com"],
      toolUrlFetchBlockedDomains: ["internal.example.com"],
    });

    // Mutating returned snapshot arrays must not corrupt store state
    updated.settings.toolUrlFetchAllowedDomains.push("mutated.example.com");
    updated.settings.toolUrlFetchBlockedDomains.push("mutated.example.com");
    expect(store1.get().toolUrlFetchAllowedDomains).toEqual([
      "docs.example.com",
      "api.example.com",
    ]);
    expect(store1.get().toolUrlFetchBlockedDomains).toEqual([
      "internal.example.com",
    ]);

    // Reload from same SQLite database
    const store2 = new RuntimeSettingsStore(db);
    expect(store2.get().toolsMaxSteps).toBe(8);
    expect(store2.get().toolWebSearchMaxResults).toBe(8);
    expect(store2.get().toolUrlFetchAllowedDomains).toEqual([
      "docs.example.com",
      "api.example.com",
    ]);
    expect(store2.get().toolUrlFetchBlockedDomains).toEqual([
      "internal.example.com",
    ]);
    expect(store2.getSnapshot().overriddenKeys).toEqual([
      "toolsMaxSteps",
      "toolWebSearchMaxResults",
      "toolUrlFetchAllowedDomains",
      "toolUrlFetchBlockedDomains",
    ]);

    // Reverting array back to empty removes DB override
    const reverted = store2.update({ toolUrlFetchAllowedDomains: [] });
    expect(reverted.overriddenKeys).not.toContain("toolUrlFetchAllowedDomains");

    // Partial reset
    const partial = store2.reset([
      "toolsMaxSteps",
      "toolUrlFetchBlockedDomains",
    ]);
    expect(partial.settings.toolsMaxSteps).toBe(5);
    expect(partial.settings.toolUrlFetchBlockedDomains).toEqual([]);
    expect(partial.overriddenKeys).toEqual(["toolWebSearchMaxResults"]);

    // Corrupt DB row for domain list and legacy unknown keys fall back safely
    db.prepare(
      "INSERT OR REPLACE INTO bot_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
    ).run(
      "toolUrlFetchAllowedDomains",
      JSON.stringify(["not a domain"]),
      Date.now(),
    );
    db.prepare(
      "INSERT OR REPLACE INTO bot_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
    ).run("toolWebSearchProvider", JSON.stringify("duckduckgo"), Date.now());
    const store3 = new RuntimeSettingsStore(db);
    expect(store3.get().toolUrlFetchAllowedDomains).toEqual([]);
    expect(store3.get().toolWebSearchMaxResults).toBe(8);

    db.close();
  });

  test("provides voice message defaults, validates bounds, persists overrides, and resets cleanly", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    expect(store.get().audioEnabled).toBe(true);
    expect(store.get().transcriptionModel).toBe("google/gemini-3.1-flash-lite");
    expect(store.get().passiveAudioLookbackCount).toBe(2);

    const invalidCases: Array<{
      patch: Record<string, unknown>;
      errorKey: string;
    }> = [
      { patch: { audioEnabled: "yes" }, errorKey: "audioEnabled" },
      { patch: { transcriptionModel: "" }, errorKey: "transcriptionModel" },
      {
        patch: { transcriptionModel: "bad model" },
        errorKey: "transcriptionModel",
      },
      {
        patch: { passiveAudioLookbackCount: -1 },
        errorKey: "passiveAudioLookbackCount",
      },
      {
        patch: { passiveAudioLookbackCount: 6 },
        errorKey: "passiveAudioLookbackCount",
      },
      {
        patch: { passiveAudioLookbackCount: 1.5 },
        errorKey: "passiveAudioLookbackCount",
      },
    ];
    for (const tc of invalidCases) {
      const result = store.validatePatch(tc.patch);
      expect(result.fieldErrors[tc.errorKey]).toBeDefined();
    }

    const updated = store.update({
      audioEnabled: false,
      transcriptionModel: "  openai/gpt-4o-mini-transcribe  ",
      passiveAudioLookbackCount: 0,
    });
    expect(updated.settings.audioEnabled).toBe(false);
    expect(updated.settings.transcriptionModel).toBe(
      "openai/gpt-4o-mini-transcribe",
    );
    expect(updated.settings.passiveAudioLookbackCount).toBe(0);
    expect(updated.overriddenKeys).toEqual(
      expect.arrayContaining([
        "audioEnabled",
        "transcriptionModel",
        "passiveAudioLookbackCount",
      ]),
    );

    const reloaded = new RuntimeSettingsStore(db);
    expect(reloaded.get().audioEnabled).toBe(false);
    expect(reloaded.get().transcriptionModel).toBe(
      "openai/gpt-4o-mini-transcribe",
    );
    expect(reloaded.get().passiveAudioLookbackCount).toBe(0);

    const reset = reloaded.reset([
      "audioEnabled",
      "transcriptionModel",
      "passiveAudioLookbackCount",
    ]);
    expect(reset.settings.audioEnabled).toBe(true);
    expect(reset.settings.transcriptionModel).toBe(
      "google/gemini-3.1-flash-lite",
    );
    expect(reset.settings.passiveAudioLookbackCount).toBe(2);
    db.close();
  });

  test("provides proactive mode defaults, validates bounds, persists overrides, and resets cleanly", () => {
    const db = new Database(":memory:");
    const store = new RuntimeSettingsStore(db);

    expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject({
      proactiveMode: "off",
      proactiveReactEnabled: true,
      proactiveReactThreshold: 40,
      proactiveWorldEnabled: true,
      proactiveWorldThreshold: 50,
      proactiveMemoryEnabled: true,
      proactiveMemoryThreshold: 40,
      proactiveSocialEnabled: true,
      proactiveSocialThreshold: 35,
      proactiveLogSilent: false,
    });
    expect(store.getSnapshot().overriddenKeys).toEqual([]);

    const invalidCases: Array<{
      patch: Record<string, unknown>;
      errorKey: string;
    }> = [
      { patch: { proactiveMode: "active" }, errorKey: "proactiveMode" },
      { patch: { proactiveMode: true }, errorKey: "proactiveMode" },
      {
        patch: { proactiveReactEnabled: "yes" },
        errorKey: "proactiveReactEnabled",
      },
      {
        patch: { proactiveWorldEnabled: 1 },
        errorKey: "proactiveWorldEnabled",
      },
      {
        patch: { proactiveMemoryEnabled: null },
        errorKey: "proactiveMemoryEnabled",
      },
      {
        patch: { proactiveSocialEnabled: "false" },
        errorKey: "proactiveSocialEnabled",
      },
      {
        patch: { proactiveLogSilent: "true" },
        errorKey: "proactiveLogSilent",
      },
      {
        patch: { proactiveReactThreshold: 4 },
        errorKey: "proactiveReactThreshold",
      },
      {
        patch: { proactiveReactThreshold: 100 },
        errorKey: "proactiveReactThreshold",
      },
      {
        patch: { proactiveWorldThreshold: 50.5 },
        errorKey: "proactiveWorldThreshold",
      },
      {
        patch: { proactiveMemoryThreshold: 0 },
        errorKey: "proactiveMemoryThreshold",
      },
      {
        patch: { proactiveSocialThreshold: "35" },
        errorKey: "proactiveSocialThreshold",
      },
    ];

    for (const tc of invalidCases) {
      const result = store.validatePatch(tc.patch);
      expect(result.fieldErrors[tc.errorKey]).toBeDefined();
    }

    const updated = store.update({
      proactiveMode: "shadow",
      proactiveReactEnabled: false,
      proactiveReactThreshold: 5,
      proactiveWorldEnabled: false,
      proactiveWorldThreshold: 99,
      proactiveMemoryEnabled: false,
      proactiveMemoryThreshold: 55,
      proactiveSocialEnabled: false,
      proactiveSocialThreshold: 60,
      proactiveLogSilent: true,
    });
    expect(updated.overriddenKeys).toHaveLength(10);

    const reloaded = new RuntimeSettingsStore(db);
    expect(reloaded.get()).toEqual(updated.settings);
    expect(reloaded.getSnapshot().overriddenKeys).toEqual(
      updated.overriddenKeys,
    );

    const partial = reloaded.reset([
      "proactiveMode",
      "proactiveSocialThreshold",
    ]);
    expect(partial.settings.proactiveMode).toBe("off");
    expect(partial.settings.proactiveSocialThreshold).toBe(35);
    expect(partial.overriddenKeys).not.toContain("proactiveMode");
    expect(partial.overriddenKeys).toContain("proactiveLogSilent");

    const full = reloaded.reset();
    expect(full.overriddenKeys).toEqual([]);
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
