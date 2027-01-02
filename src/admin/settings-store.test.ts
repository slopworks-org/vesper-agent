import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL } from "../agent.ts";
import {
  DEFAULT_RUNTIME_SETTINGS,
  normalizeDomainList,
  resolveThreadStoreBudgets,
  type RuntimeSettingsDefaultsInput,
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

function withStore(
  fn: (store: RuntimeSettingsStore, db: Database) => void,
  defaults?: RuntimeSettingsDefaultsInput,
): void {
  const db = new Database(":memory:");
  try {
    fn(new RuntimeSettingsStore(db, defaults), db);
  } finally {
    db.close();
  }
}

function expectValidationError(
  store: RuntimeSettingsStore,
  patch: unknown,
  expectedKeys: string | readonly string[],
  exactMessage?: string,
): Record<string, string> {
  try {
    store.update(patch);
    throw new Error(`Expected validation failure for ${String(expectedKeys)}`);
  } catch (error) {
    expect(error).toBeInstanceOf(SettingsValidationError);
    const fieldErrors = (error as SettingsValidationError).fieldErrors;
    const keys =
      typeof expectedKeys === "string" ? [expectedKeys] : expectedKeys;
    for (const key of keys) {
      if (exactMessage !== undefined) {
        expect(fieldErrors[key]).toBe(exactMessage);
      } else {
        expect(fieldErrors[key]).toBeDefined();
      }
    }
    return fieldErrors;
  }
}

describe("RuntimeSettingsStore", () => {
  test("returns merged env/code defaults with zero overrides initially", () => {
    withStore(
      (store) => {
        const snapshot = store.getSnapshot();
        expect(snapshot.settings.model).toBe("openai/gpt-4.1-mini");
        expect(snapshot.settings.compactionModel).toBe(
          "google/gemini-2.5-flash",
        );
        expect(snapshot.settings.maxContextChars).toBe(80_000);
        expect(snapshot.settings.repliesEnabled).toBe(true);
        expect(snapshot.settings.allowedChatIds).toEqual([]);
        expect(snapshot.settings.allowedUserIds).toEqual([]);
        expect(snapshot.settings.chatAccessRules).toEqual({});
        expect(snapshot.overriddenKeys).toEqual([]);
      },
      {
        model: "openai/gpt-4.1-mini",
        compactionModel: "google/gemini-2.5-flash",
        maxContextChars: 80_000,
      },
    );
  });

  test("persists sparse overrides across store restarts and removes rows when reverted to default", () => {
    withStore((store1, db) => {
      const updated = store1.update({
        model: "anthropic/claude-sonnet-4",
        customInstructions: "  Keep replies concise and friendly.  ",
        repliesEnabled: false,
        allowedChatIds: [-1001, -1002, -1001],
        allowedUserIds: [202, 101, 202, 303],
        chatAccessRules: {
          "-1001": { mode: "allowlist", userIds: [202, 101, 202] },
          "-1002": { mode: "all" },
          "-1003": { mode: "global" },
          "-1004": { mode: "allowlist", userIds: [] },
        },
        maxContextChars: 64_000,
      });

      expect(updated.settings.model).toBe("anthropic/claude-sonnet-4");
      expect(updated.settings.customInstructions).toBe(
        "Keep replies concise and friendly.",
      );
      expect(updated.settings.repliesEnabled).toBe(false);
      expect(updated.settings.allowedChatIds).toEqual([-1001, -1002]);
      expect(updated.settings.allowedUserIds).toEqual([202, 101, 303]);
      expect(updated.settings.chatAccessRules).toEqual({
        "-1001": { mode: "allowlist", userIds: [202, 101] },
        "-1002": { mode: "all" },
      });
      expect(updated.overriddenKeys).toEqual([
        "model",
        "customInstructions",
        "repliesEnabled",
        "allowedChatIds",
        "allowedUserIds",
        "chatAccessRules",
        "maxContextChars",
      ]);

      const store2 = new RuntimeSettingsStore(db);
      expect(store2.get()).toEqual(updated.settings);
      expect(store2.getSnapshot().overriddenKeys).toEqual(
        updated.overriddenKeys,
      );

      const reverted = store2.update({ model: DEFAULT_MODEL });
      expect(reverted.overriddenKeys).not.toContain("model");
      const rows = db
        .prepare<{ key: string }, []>("SELECT key FROM bot_settings")
        .all();
      expect(rows.map((r) => r.key)).not.toContain("model");
    });
  });

  test("validates bounds, unknown keys, and cross-field constraints atomically", () => {
    withStore((store) => {
      expect(() =>
        store.update({ model: "valid/model", unknownKey: 123 }),
      ).toThrow(SettingsValidationError);
      expect(store.get().model).toBe(DEFAULT_MODEL);

      expectValidationError(
        store,
        { retainContextPercent: 60, maxSummaryPercent: 35 },
        "maxSummaryPercent",
      );
      expectValidationError(
        store,
        {
          maxImageBytes: 8 * 1024 * 1024,
          maxTotalImageBytesPerRequest: 4 * 1024 * 1024,
        },
        "maxTotalImageBytesPerRequest",
      );
      expectValidationError(
        store,
        { mediaGroupDebounceMs: 3_000, mediaGroupMaxWaitMs: 1_500 },
        "mediaGroupMaxWaitMs",
      );
      expectValidationError(
        store,
        { allowedChatIds: [12345] },
        "allowedChatIds",
      );

      for (const bad of [
        "12345",
        Array.from({ length: 501 }, (_, idx) => idx + 1),
        [0],
        [-1001],
        [12.5],
        [Number.MAX_SAFE_INTEGER + 1],
      ]) {
        expectValidationError(store, { allowedUserIds: bad }, "allowedUserIds");
      }

      const tooManyChats = Object.fromEntries(
        Array.from({ length: 501 }, (_, idx) => [
          `-${1000 + idx}`,
          { mode: "all" },
        ]),
      );
      for (const badMap of [
        null,
        [],
        "not-an-object",
        new Date(),
        new Map([["-1001", { mode: "all" }]]),
        new Set([-1001]),
        tooManyChats,
        { "1001": { mode: "all" } },
        { "0": { mode: "all" } },
        { "-0": { mode: "all" } },
        { "-01001": { mode: "all" } },
        { abc: { mode: "all" } },
        { "-9007199254740992": { mode: "all" } },
        { "-1001": null },
        { "-1001": [] },
        { "-1001": new Date() },
        { "-1001": { mode: "custom" } },
        { "-1001": { mode: "all", userIds: [1] } },
        { "-1001": { mode: "global", extra: true } },
        { "-1001": { mode: "allowlist" } },
        { "-1001": { mode: "allowlist", userIds: "123" } },
        { "-1001": { mode: "allowlist", userIds: [0] } },
        { "-1001": { mode: "allowlist", userIds: [-5] } },
        { "-1001": { mode: "allowlist", userIds: [12.5] } },
        {
          "-1001": {
            mode: "allowlist",
            userIds: [Number.MAX_SAFE_INTEGER + 1],
          },
        },
        {
          "-1001": {
            mode: "allowlist",
            userIds: Array.from({ length: 501 }, (_, idx) => idx + 1),
          },
        },
        {
          "-1001": { mode: "allowlist", userIds: [1], extra: "bad" },
        },
      ]) {
        expectValidationError(
          store,
          { chatAccessRules: badMap },
          "chatAccessRules",
        );
      }

      // Default "global" and empty "allowlist" entries are normalized away so empty maps are not stored as overrides
      const emptyNormalized = store.update({
        chatAccessRules: {
          "-1001": { mode: "global" },
          "-1002": { mode: "allowlist", userIds: [] },
        },
      });
      expect(emptyNormalized.settings.chatAccessRules).toEqual({});
      expect(emptyNormalized.overriddenKeys).not.toContain("chatAccessRules");
    });
  });

  test("falls back gracefully on corrupt allowedUserIds and chatAccessRules DB rows while preserving valid overrides", () => {
    withStore((store1, db) => {
      store1.update({ model: "openai/gpt-4.1-mini", allowedChatIds: [-1001] });
      db.prepare(
        "INSERT OR REPLACE INTO bot_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
      ).run("allowedUserIds", JSON.stringify([-10, 0]), Date.now());
      db.prepare(
        "INSERT OR REPLACE INTO bot_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
      ).run(
        "chatAccessRules",
        JSON.stringify({ "1001": { mode: "all" } }),
        Date.now(),
      );

      const store2 = new RuntimeSettingsStore(db);
      expect(store2.get().model).toBe("openai/gpt-4.1-mini");
      expect(store2.get().allowedChatIds).toEqual([-1001]);
      expect(store2.get().allowedUserIds).toEqual([]);
      expect(store2.get().chatAccessRules).toEqual({});
    });
  });

  test("supports partial and full reset to defaults", () => {
    withStore((store) => {
      store.update({
        model: "openai/gpt-4.1-mini",
        imagesEnabled: false,
        imageDetail: "high",
        allowedUserIds: [111, 222],
        chatAccessRules: {
          "-1001": { mode: "allowlist", userIds: [111] },
        },
      });

      const partial = store.reset([
        "model",
        "allowedUserIds",
        "chatAccessRules",
      ]);
      expect(partial.settings.model).toBe(DEFAULT_MODEL);
      expect(partial.settings.allowedUserIds).toEqual([]);
      expect(partial.settings.chatAccessRules).toEqual({});
      expect(partial.settings.imagesEnabled).toBe(false);
      expect(partial.overriddenKeys).toEqual(["imagesEnabled", "imageDetail"]);

      const full = store.reset();
      expect(full.settings).toEqual(store.getDefaults());
      expect(full.overriddenKeys).toEqual([]);
    });
  });

  test("persists, validates, and resets provider pinning settings", () => {
    withStore(
      (store) => {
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

        const cleared = store.update({
          modelProvider: "",
          compactionProvider: null,
        });
        expect(cleared.settings.modelProvider).toBeNull();
        expect(cleared.settings.compactionProvider).toBeNull();

        expectValidationError(
          store,
          { modelProvider: "has spaces", modelProviderAllowFallbacks: "yes" },
          ["modelProvider", "modelProviderAllowFallbacks"],
        );
      },
      {
        model: "deepseek/deepseek-v4.1-flash",
        modelProvider: "modelrun/fp8",
      },
    );
  });

  test("persists, validates, and resets reasoning effort and service tier settings", () => {
    withStore((store, db) => {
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
      expect(updated.settings).toMatchObject({
        modelReasoningEffort: "high",
        modelServiceTier: "priority",
        compactionReasoningEffort: "low",
        compactionServiceTier: "flex",
      });
      expect(updated.overriddenKeys).toEqual(
        expect.arrayContaining([
          "modelReasoningEffort",
          "modelServiceTier",
          "compactionReasoningEffort",
          "compactionServiceTier",
        ]),
      );

      const reloaded = new RuntimeSettingsStore(db);
      expect(reloaded.get()).toMatchObject({
        modelReasoningEffort: "high",
        modelServiceTier: "priority",
        compactionReasoningEffort: "low",
        compactionServiceTier: "flex",
      });

      const cleared = reloaded.update({
        modelReasoningEffort: "",
        compactionReasoningEffort: null,
      });
      expect(cleared.settings.modelReasoningEffort).toBeNull();
      expect(cleared.settings.compactionReasoningEffort).toBeNull();
      expect(cleared.overriddenKeys).not.toContain("modelReasoningEffort");
      expect(cleared.overriddenKeys).toContain("compactionReasoningEffort");

      expectValidationError(
        reloaded,
        {
          modelReasoningEffort: "turbo",
          modelServiceTier: "vip",
          compactionReasoningEffort: 42,
          compactionServiceTier: "fast",
        },
        [
          "modelReasoningEffort",
          "modelServiceTier",
          "compactionReasoningEffort",
          "compactionServiceTier",
        ],
      );

      const reset = reloaded.reset();
      expect(reset.settings).toMatchObject({
        modelReasoningEffort: null,
        modelServiceTier: "auto",
        compactionReasoningEffort: "none",
        compactionServiceTier: "auto",
      });
      expect(reset.overriddenKeys).toEqual([]);
    });
  });

  test("resolves thread store budgets dynamically including zero summary budget", () => {
    withStore((store) => {
      expect(resolveThreadStoreBudgets(store.get())).toEqual({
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
    });
  });

  test("provides karma defaults and supports karmaModel default override", () => {
    withStore((defaultStore, db) => {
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
    });
  });

  test("validates karma setting bounds, types, and cross-field invariants", () => {
    withStore((store) => {
      const invalidCases: ReadonlyArray<[string, unknown]> = [
        ["karmaEnabled", "yes"],
        ["karmaModel", ""],
        ["karmaModel", "invalid model"],
        ["karmaWarningThreshold", 9],
        ["karmaWarningThreshold", 81],
        ["karmaWarningThreshold", 35.5],
        ["karmaCooldownThreshold", 0],
        ["karmaCooldownThreshold", 71],
        ["karmaCooldownMinutes", 0],
        ["karmaCooldownMinutes", 1_441],
        ["karmaRecoveryPerDay", -1],
        ["karmaRecoveryPerDay", 51],
        ["karmaRecoveryPauseHours", -1],
        ["karmaRecoveryPauseHours", 169],
        ["karmaPenaltyMild", 0],
        ["karmaPenaltyMild", 51],
        ["karmaPenaltyModerate", 0],
        ["karmaPenaltyModerate", 81],
        ["karmaPenaltySevere", 0],
        ["karmaPenaltySevere", 101],
        ["karmaFirstBlockDays", 0],
        ["karmaFirstBlockDays", 366],
        ["karmaSecondBlockDays", 0],
        ["karmaSecondBlockDays", 366],
        ["karmaProbationScore", 9],
        ["karmaProbationScore", 101],
        ["karmaConfidenceThreshold", 49],
        ["karmaConfidenceThreshold", 100],
      ];
      for (const [key, val] of invalidCases) {
        expectValidationError(store, { [key]: val }, key);
      }

      for (const patch of [
        { karmaWarningThreshold: 30, karmaCooldownThreshold: 30 },
        { karmaWarningThreshold: 30, karmaCooldownThreshold: 35 },
      ]) {
        expectValidationError(
          store,
          patch,
          "karmaCooldownThreshold",
          "Cooldown threshold must be lower than warning threshold.",
        );
      }
      expectValidationError(
        store,
        { karmaPenaltyMild: 20, karmaPenaltyModerate: 19 },
        "karmaPenaltyModerate",
        "Moderate penalty must be greater than or equal to mild penalty.",
      );
      expectValidationError(
        store,
        { karmaPenaltyModerate: 30, karmaPenaltySevere: 29 },
        "karmaPenaltySevere",
        "Severe penalty must be greater than or equal to moderate penalty.",
      );
      expectValidationError(
        store,
        { karmaFirstBlockDays: 14, karmaSecondBlockDays: 13 },
        "karmaSecondBlockDays",
        "Second block duration must be greater than or equal to first block duration.",
      );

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
      expect(boundary.settings).toMatchObject({
        karmaEnabled: false,
        karmaModel: "anthropic/claude-decision-1",
        karmaPenaltyModerate: 50,
        karmaPenaltySevere: 50,
        karmaSecondBlockDays: 365,
      });
    });
  });

  test("persists and resets karma settings across restarts", () => {
    withStore((store1, db) => {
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
      expect(store2.getSnapshot().overriddenKeys).toEqual(
        updated.overriddenKeys,
      );

      const partial = store2.reset(["karmaEnabled", "karmaModel"]);
      expect(partial.settings.karmaEnabled).toBe(true);
      expect(partial.settings.karmaModel).toBe("google/gemini-decision-2");
      expect(partial.overriddenKeys).not.toContain("karmaEnabled");
      expect(partial.overriddenKeys).not.toContain("karmaModel");
      expect(partial.overriddenKeys).toContain("karmaWarningThreshold");

      const full = store2.reset();
      expect(full.settings).toEqual(store2.getDefaults());
      expect(full.overriddenKeys).toEqual([]);
    });
  });

  test("provides tool defaults and supports env-seeded defaults", () => {
    withStore((defaultStore, db) => {
      const expectedDefaults = {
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
      };
      expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject(expectedDefaults);
      expect(defaultStore.get()).toMatchObject(expectedDefaults);
      expect(defaultStore.getSnapshot().overriddenKeys).toEqual([]);

      const seededStore = new RuntimeSettingsStore(db, { toolsEnabled: false });
      expect(seededStore.get().toolsEnabled).toBe(false);
      expect(seededStore.getSnapshot().overriddenKeys).toEqual([]);
    });
  });

  test("validates tool settings, domain lists, and boundaries", () => {
    withStore((store) => {
      const invalidCases: ReadonlyArray<[string, unknown]> = [
        ["toolsEnabled", "yes"],
        ["toolsMaxSteps", 0],
        ["toolsMaxSteps", 13],
        ["toolsMaxSteps", 2.5],
        ["toolsTimeoutMs", 2_999],
        ["toolsTimeoutMs", 60_001],
        ["toolsMaxOutputChars", 999],
        ["toolsMaxOutputChars", 32_001],
        ["toolWebSearchEnabled", 1],
        ["toolWebSearchMaxResults", 0],
        ["toolWebSearchMaxResults", 11],
        ["toolUrlFetchEnabled", "false"],
        ["toolUrlFetchAllowedDomains", "example.com"],
        ["toolUrlFetchAllowedDomains", [123]],
        ["toolUrlFetchAllowedDomains", [""]],
        ["toolUrlFetchAllowedDomains", ["localhost"]],
        ["toolUrlFetchAllowedDomains", ["https://example.com"]],
        ["toolUrlFetchAllowedDomains", ["*.example.com"]],
        ["toolUrlFetchAllowedDomains", ["example.com/path"]],
        ["toolUrlFetchAllowedDomains", ["example.com:8080"]],
        ["toolUrlFetchAllowedDomains", ["-example.com"]],
        ["toolUrlFetchAllowedDomains", ["example-.com"]],
        ["toolUrlFetchAllowedDomains", [".example.com"]],
        ["toolUrlFetchAllowedDomains", ["example.com."]],
        ["toolUrlFetchAllowedDomains", ["example..com"]],
        ["toolUrlFetchAllowedDomains", ["127.0.0.1"]],
        [
          "toolUrlFetchAllowedDomains",
          Array.from({ length: 101 }, (_, idx) => `d${idx}.example.com`),
        ],
        ["toolUrlFetchBlockedDomains", ["bad_domain.com"]],
        ["toolUrlFetchBlockedDomains", [`${"a".repeat(64)}.com`]],
        ["toolRemindersEnabled", null],
        ["toolRemindersMaxPerChat", 0],
        ["toolRemindersMaxPerChat", 101],
      ];
      for (const [key, val] of invalidCases) {
        expectValidationError(store, { [key]: val }, key);
      }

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
      expect(boundary.settings).toMatchObject({
        toolsEnabled: false,
        toolsMaxSteps: 12,
        toolsTimeoutMs: 60_000,
        toolsMaxOutputChars: 32_000,
        toolWebSearchEnabled: false,
        toolWebSearchMaxResults: 10,
        toolUrlFetchEnabled: false,
        toolUrlFetchAllowedDomains: [
          "example.com",
          "sub.example.com",
          "my-app-1.example.co.uk",
        ],
        toolUrlFetchBlockedDomains: [
          "private.example.com",
          "xn--bcher-kva.example",
        ],
        toolRemindersEnabled: false,
        toolRemindersMaxPerChat: 100,
      });
      expect(boundary.overriddenKeys).toHaveLength(11);

      const minBounds = store.update({
        toolsMaxSteps: 1,
        toolsTimeoutMs: 3_000,
        toolsMaxOutputChars: 1_000,
        toolWebSearchMaxResults: 1,
        toolRemindersMaxPerChat: 1,
      });
      expect(minBounds.settings).toMatchObject({
        toolsMaxSteps: 1,
        toolsTimeoutMs: 3_000,
        toolsMaxOutputChars: 1_000,
        toolWebSearchMaxResults: 1,
        toolRemindersMaxPerChat: 1,
      });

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
    });
  });

  test("persists, clones, reverts, and resets tool settings across restarts", () => {
    withStore((store1, db) => {
      const updated = store1.update({
        toolsMaxSteps: 8,
        toolWebSearchMaxResults: 8,
        toolUrlFetchAllowedDomains: ["docs.example.com", "api.example.com"],
        toolUrlFetchBlockedDomains: ["internal.example.com"],
      });

      updated.settings.toolUrlFetchAllowedDomains.push("mutated.example.com");
      updated.settings.toolUrlFetchBlockedDomains.push("mutated.example.com");
      expect(store1.get().toolUrlFetchAllowedDomains).toEqual([
        "docs.example.com",
        "api.example.com",
      ]);
      expect(store1.get().toolUrlFetchBlockedDomains).toEqual([
        "internal.example.com",
      ]);

      const store2 = new RuntimeSettingsStore(db);
      expect(store2.get()).toMatchObject({
        toolsMaxSteps: 8,
        toolWebSearchMaxResults: 8,
        toolUrlFetchAllowedDomains: ["docs.example.com", "api.example.com"],
        toolUrlFetchBlockedDomains: ["internal.example.com"],
      });
      expect(store2.getSnapshot().overriddenKeys).toEqual([
        "toolsMaxSteps",
        "toolWebSearchMaxResults",
        "toolUrlFetchAllowedDomains",
        "toolUrlFetchBlockedDomains",
      ]);

      const reverted = store2.update({ toolUrlFetchAllowedDomains: [] });
      expect(reverted.overriddenKeys).not.toContain(
        "toolUrlFetchAllowedDomains",
      );

      const partial = store2.reset([
        "toolsMaxSteps",
        "toolUrlFetchBlockedDomains",
      ]);
      expect(partial.settings.toolsMaxSteps).toBe(5);
      expect(partial.settings.toolUrlFetchBlockedDomains).toEqual([]);
      expect(partial.overriddenKeys).toEqual(["toolWebSearchMaxResults"]);

      const stmt = db.prepare(
        "INSERT OR REPLACE INTO bot_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
      );
      stmt.run(
        "toolUrlFetchAllowedDomains",
        JSON.stringify(["not a domain"]),
        Date.now(),
      );
      stmt.run(
        "toolWebSearchProvider",
        JSON.stringify("duckduckgo"),
        Date.now(),
      );
      const store3 = new RuntimeSettingsStore(db);
      expect(store3.get().toolUrlFetchAllowedDomains).toEqual([]);
      expect(store3.get().toolWebSearchMaxResults).toBe(8);
    });
  });

  test("provides voice message defaults, validates bounds, persists overrides, and resets cleanly", () => {
    withStore((store, db) => {
      expect(store.get()).toMatchObject({
        audioEnabled: true,
        transcriptionModel: "google/gemini-3.1-flash-lite",
        passiveAudioLookbackCount: 2,
      });

      for (const [key, val] of [
        ["audioEnabled", "yes"],
        ["transcriptionModel", ""],
        ["transcriptionModel", "bad model"],
        ["passiveAudioLookbackCount", -1],
        ["passiveAudioLookbackCount", 6],
        ["passiveAudioLookbackCount", 1.5],
      ] as const) {
        expect(
          store.validatePatch({ [key]: val }).fieldErrors[key],
        ).toBeDefined();
      }

      const updated = store.update({
        audioEnabled: false,
        transcriptionModel: "  openai/gpt-4o-mini-transcribe  ",
        passiveAudioLookbackCount: 0,
      });
      expect(updated.settings).toMatchObject({
        audioEnabled: false,
        transcriptionModel: "openai/gpt-4o-mini-transcribe",
        passiveAudioLookbackCount: 0,
      });
      expect(updated.overriddenKeys).toEqual(
        expect.arrayContaining([
          "audioEnabled",
          "transcriptionModel",
          "passiveAudioLookbackCount",
        ]),
      );

      const reloaded = new RuntimeSettingsStore(db);
      expect(reloaded.get()).toMatchObject({
        audioEnabled: false,
        transcriptionModel: "openai/gpt-4o-mini-transcribe",
        passiveAudioLookbackCount: 0,
      });

      const reset = reloaded.reset([
        "audioEnabled",
        "transcriptionModel",
        "passiveAudioLookbackCount",
      ]);
      expect(reset.settings).toMatchObject({
        audioEnabled: true,
        transcriptionModel: "google/gemini-3.1-flash-lite",
        passiveAudioLookbackCount: 2,
      });
    });
  });

  test("provides proactive mode defaults, validates bounds, persists overrides, and resets cleanly", () => {
    withStore((store, db) => {
      expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject({
        proactiveMode: "off",
        proactiveReactEnabled: true,
        proactiveReactThreshold: 28,
        proactiveWorldEnabled: true,
        proactiveWorldThreshold: 62,
        proactiveMemoryEnabled: true,
        proactiveMemoryThreshold: 38,
        proactiveSocialEnabled: true,
        proactiveSocialThreshold: 45,
        proactiveReactCooldownMinutes: 15,
        proactiveReplyCooldownMinutes: 30,
        proactiveLogSilent: false,
      });
      expect(store.getSnapshot().overriddenKeys).toEqual([]);

      for (const [key, val] of [
        ["proactiveMode", "active"],
        ["proactiveMode", true],
        ["proactiveReactEnabled", "yes"],
        ["proactiveWorldEnabled", 1],
        ["proactiveMemoryEnabled", null],
        ["proactiveSocialEnabled", "false"],
        ["proactiveLogSilent", "true"],
        ["proactiveReactThreshold", 4],
        ["proactiveReactThreshold", 100],
        ["proactiveWorldThreshold", 50.5],
        ["proactiveMemoryThreshold", 0],
        ["proactiveSocialThreshold", "35"],
        ["proactiveReactCooldownMinutes", -1],
        ["proactiveReactCooldownMinutes", 1441],
        ["proactiveReactCooldownMinutes", 10.5],
        ["proactiveReplyCooldownMinutes", -5],
        ["proactiveReplyCooldownMinutes", 2000],
        ["proactiveReplyCooldownMinutes", "30"],
      ] as const) {
        expect(
          store.validatePatch({ [key]: val }).fieldErrors[key],
        ).toBeDefined();
      }

      const updated = store.update({
        proactiveMode: "live",
        proactiveReactEnabled: false,
        proactiveReactThreshold: 5,
        proactiveWorldEnabled: false,
        proactiveWorldThreshold: 99,
        proactiveMemoryEnabled: false,
        proactiveMemoryThreshold: 55,
        proactiveSocialEnabled: false,
        proactiveSocialThreshold: 60,
        proactiveReactCooldownMinutes: 0,
        proactiveReplyCooldownMinutes: 1440,
        proactiveLogSilent: true,
      });
      expect(updated.overriddenKeys).toHaveLength(12);
      expect(updated.settings.proactiveMode).toBe("live");

      const reloaded = new RuntimeSettingsStore(db);
      expect(reloaded.get()).toEqual(updated.settings);
      expect(reloaded.getSnapshot().overriddenKeys).toEqual(
        updated.overriddenKeys,
      );

      const partial = reloaded.reset([
        "proactiveMode",
        "proactiveSocialThreshold",
        "proactiveReactCooldownMinutes",
      ]);
      expect(partial.settings.proactiveMode).toBe("off");
      expect(partial.settings.proactiveSocialThreshold).toBe(45);
      expect(partial.settings.proactiveReactCooldownMinutes).toBe(15);
      expect(partial.overriddenKeys).not.toContain("proactiveMode");
      expect(partial.overriddenKeys).toContain("proactiveLogSilent");

      expect(reloaded.reset().overriddenKeys).toEqual([]);
    });
  });

  test("validates, normalizes, persists, and resets triggerAliases", () => {
    withStore((store, db) => {
      expect(store.get().triggerAliases).toEqual([
        "веспер",
        "весп",
        "vesper",
        "vesp",
      ]);

      const updated = store.update({
        triggerAliases: [" Весп ", "VESP", "весп", "Bot-1", "ботик_2"],
      });
      expect(updated.settings.triggerAliases).toEqual([
        "весп",
        "vesp",
        "bot-1",
        "ботик_2",
      ]);
      expect(updated.overriddenKeys).toContain("triggerAliases");

      // Returned snapshot is defensively cloned
      updated.settings.triggerAliases.push("mutated");
      expect(store.get().triggerAliases).toEqual([
        "весп",
        "vesp",
        "bot-1",
        "ботик_2",
      ]);

      // Persists across reload
      const reloaded = new RuntimeSettingsStore(db);
      expect(reloaded.get().triggerAliases).toEqual([
        "весп",
        "vesp",
        "bot-1",
        "ботик_2",
      ]);

      // Empty array disables alias triggers cleanly
      const cleared = reloaded.update({ triggerAliases: [] });
      expect(cleared.settings.triggerAliases).toEqual([]);
      expect(cleared.overriddenKeys).toContain("triggerAliases");

      // Validation rejects malformed entries
      for (const bad of [
        "vesp",
        [123],
        [""],
        ["в"],
        ["@vesp"],
        ["/vesp"],
        ["vesp bot"],
        ["vesp,"],
        ["a".repeat(33)],
        Array.from({ length: 51 }, (_, i) => `alias${i}`),
      ]) {
        expect(() => reloaded.update({ triggerAliases: bad })).toThrow(
          SettingsValidationError,
        );
      }

      // Reset restores defaults
      const reset = reloaded.reset(["triggerAliases"]);
      expect(reset.settings.triggerAliases).toEqual([
        "веспер",
        "весп",
        "vesper",
        "vesp",
      ]);
      expect(reset.overriddenKeys).not.toContain("triggerAliases");
    });
  });
});

describe("admin web state helpers", () => {
  test("computes minimal diffs, dirty flags, client validation, and formatters", () => {
    const saved = cloneRuntimeSettings(DEFAULT_RUNTIME_SETTINGS);
    const draft = cloneRuntimeSettings(saved);

    expect(isSettingsDirty(saved, draft)).toBe(false);
    expect(computeSettingsDiff(saved, draft)).toEqual({});

    draft.model = "anthropic/claude-sonnet-4";
    draft.allowedChatIds = [-100999];
    draft.allowedUserIds = [101, 202];
    draft.chatAccessRules = {
      "-100999": { mode: "allowlist", userIds: [101, 202] },
    };
    expect(saved.allowedUserIds).toEqual([]);
    expect(saved.chatAccessRules).toEqual({});
    expect(isSettingsDirty(saved, draft)).toBe(true);
    const diff = computeSettingsDiff(saved, draft);
    expect(diff).toEqual({
      model: "anthropic/claude-sonnet-4",
      allowedChatIds: [-100999],
      allowedUserIds: [101, 202],
      chatAccessRules: {
        "-100999": { mode: "allowlist", userIds: [101, 202] },
      },
    });
    // Diff clones nested arrays so later mutations don't alias draft
    const diffRule = diff.chatAccessRules!["-100999"]!;
    if (diffRule.mode === "allowlist") {
      diffRule.userIds.push(303);
    }
    expect(draft.chatAccessRules["-100999"]).toEqual({
      mode: "allowlist",
      userIds: [101, 202],
    });

    // Key-order-independent equality for chatAccessRules, order-sensitive for userIds
    const a = cloneRuntimeSettings(DEFAULT_RUNTIME_SETTINGS);
    const b = cloneRuntimeSettings(DEFAULT_RUNTIME_SETTINGS);
    a.chatAccessRules = {
      "-1001": { mode: "allowlist", userIds: [1, 2] },
      "-1002": { mode: "all" },
    };
    b.chatAccessRules = {
      "-1002": { mode: "all" },
      "-1001": { mode: "allowlist", userIds: [1, 2] },
    };
    expect(isSettingsDirty(a, b)).toBe(false);
    b.chatAccessRules = {
      "-1002": { mode: "all" },
      "-1001": { mode: "allowlist", userIds: [2, 1] },
    };
    expect(isSettingsDirty(a, b)).toBe(true);

    expect(validateDraftSettings(draft)).toEqual({});

    draft.allowedChatIds = [123];
    draft.allowedUserIds = [-5];
    draft.chatAccessRules = { "123": { mode: "all" } };
    const allowlistErrors = validateDraftSettings(draft);
    expect(allowlistErrors.allowedChatIds).toBeDefined();
    expect(allowlistErrors.allowedUserIds).toBeDefined();
    expect(allowlistErrors.chatAccessRules).toBeDefined();

    draft.allowedChatIds = [-100999];
    draft.allowedUserIds = [101, 202];
    draft.chatAccessRules = {
      "-100999": { mode: "allowlist", userIds: [101, 202] },
    };
    draft.retainContextPercent = 70;
    draft.maxSummaryPercent = 30;
    expect(validateDraftSettings(draft).maxSummaryPercent).toBeDefined();

    expect(formatCompactNumber(120_000)).toBe("120k");
    expect(formatCompactNumber(1_500_000)).toBe("1.5M");
    expect(formatBytes(null)).toBe("In-memory");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(formatUptime(90_061)).toBe("1d 1h 1m");
  });

  test("manages guestModeEnabled boolean setting with default false, validation, and reset", () => {
    withStore((store) => {
      expect(store.get().guestModeEnabled).toBe(false);
      expect(store.getSnapshot().overriddenKeys).not.toContain(
        "guestModeEnabled",
      );

      expectValidationError(
        store,
        { guestModeEnabled: "true" },
        "guestModeEnabled",
      );

      const enabled = store.update({ guestModeEnabled: true });
      expect(enabled.settings.guestModeEnabled).toBe(true);
      expect(enabled.overriddenKeys).toContain("guestModeEnabled");

      const reset = store.reset(["guestModeEnabled"]);
      expect(reset.settings.guestModeEnabled).toBe(false);
      expect(reset.overriddenKeys).not.toContain("guestModeEnabled");
    });
  });
});
