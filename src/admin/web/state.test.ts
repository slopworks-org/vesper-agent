import { describe, expect, test } from "bun:test";
import { DEMO_OPENROUTER_ENDPOINTS, DEMO_OPENROUTER_MODELS } from "../demo.ts";
import {
  DEFAULT_RUNTIME_SETTINGS,
  type RuntimeSettings,
} from "../settings-schema.ts";
import type { AdminMcpServer, AdminModelInfo } from "../types.ts";
import {
  cloneRuntimeSettings,
  computeSettingsDiff,
  computeToolsSummary,
  createDefaultProactiveSummary,
  filterEndpointSuggestions,
  filterModelSuggestions,
  formatLatencyMs,
  formatPricePerMillion,
  formatProviderSummaryValue,
  formatReasoningEffortLabel,
  formatRelativeFutureTime,
  formatServiceTierLabel,
  formatShortModelName,
  formatUptimePercent,
  getEndpointMetrics,
  getValidTranscriptionModelIds,
  isReasoningEffortCompatible,
  isServiceTierCompatible,
  isValidDomainHostname,
  resolveModelReasoningCapabilities,
  resolveModelServiceTierCapabilities,
  validateDraftSettings,
} from "./state.ts";

const makeDraft = (patch?: Partial<RuntimeSettings>): RuntimeSettings =>
  Object.assign(cloneRuntimeSettings(DEFAULT_RUNTIME_SETTINGS), patch);

const validate = (
  patch?: Partial<RuntimeSettings>,
  opts?: Parameters<typeof validateDraftSettings>[1],
) => validateDraftSettings(makeDraft(patch), opts);

const diffKeys = (patch: Partial<RuntimeSettings>) =>
  Object.keys(computeSettingsDiff(makeDraft(), makeDraft(patch))).toSorted();

const expectErrorKeys = (errors: Record<string, string>, keys: string[]) => {
  for (const key of keys) expect(errors[key]).toBeDefined();
};

const demoModel = (id: string): AdminModelInfo =>
  DEMO_OPENROUTER_MODELS.find((m) => m.id === id)!;

const TEST_MODELS: AdminModelInfo[] = [
  "deepseek/deepseek-v4.1-flash",
  "anthropic/claude-sonnet-4.6",
  "openai/gpt-5.4-mini",
  "openai/gpt-5.4",
  "google/gemini-2.5-flash",
].map(demoModel);

const BASE_MCP: AdminMcpServer = {
  id: "s1",
  name: "GitHub",
  url: "https://mcp.example/v1",
  authHeaderName: null,
  hasAuthHeader: false,
  authHeaderMasked: null,
  enabled: true,
  timeoutMs: 15_000,
  toolAccessMode: "all",
  toolList: [],
  discoveredTools: [],
  activeToolCount: 0,
  lastStatus: "ok",
  lastError: null,
  lastCheckedAt: 1,
  createdAt: 1,
  updatedAt: 1,
};

describe("formatShortModelName", () => {
  test("strips provider prefix and preserves bare model strings", () => {
    expect(
      [
        "anthropic/claude-sonnet-4.6",
        "deepseek/deepseek-v4.1-flash",
        "custom-model",
      ].map(formatShortModelName),
    ).toEqual(["claude-sonnet-4.6", "deepseek-v4.1-flash", "custom-model"]);
  });
});

describe("filterModelSuggestions", () => {
  test("returns up to limit in catalog order when query is empty", () => {
    expect(filterModelSuggestions(TEST_MODELS, "", 3)).toEqual(
      TEST_MODELS.slice(0, 3),
    );
    expect(filterModelSuggestions(TEST_MODELS, "   ", 10)).toEqual(TEST_MODELS);
  });

  test("ranks exact ID, prefix, name, slug-after-slash, and multi-token matches", () => {
    expect(
      filterModelSuggestions(TEST_MODELS, "openai/gpt-5.4").map((m) => m.id),
    ).toEqual(["openai/gpt-5.4", "openai/gpt-5.4-mini"]);
    expect(
      filterModelSuggestions(TEST_MODELS, "claude-sonnet").map((m) => m.id),
    ).toEqual(["anthropic/claude-sonnet-4.6"]);
    expect(
      filterModelSuggestions(TEST_MODELS, "google flash").map((m) => m.id),
    ).toEqual(["google/gemini-2.5-flash"]);
  });

  test("respects result limit", () => {
    const limited = filterModelSuggestions(TEST_MODELS, "flash", 1);
    expect(limited).toHaveLength(1);
    expect(limited[0]?.id).toBe("deepseek/deepseek-v4.1-flash");
  });
});

describe("validateDraftSettings model catalog validation", () => {
  const validModelIds = new Set(TEST_MODELS.map((m) => m.id));

  test("rejects unknown model and compactionModel when validModelIds is provided", () => {
    expect(
      validate(
        {
          model: "unknown/nonexistent-model",
          compactionModel: "unknown/bad-compaction",
        },
        { validModelIds },
      ),
    ).toEqual({
      model: "Unknown OpenRouter model ID.",
      compactionModel: "Unknown OpenRouter model ID.",
    });
  });

  test("accepts known models and compactionModel: null", () => {
    expect(
      validate(
        { model: "anthropic/claude-sonnet-4.6", compactionModel: null },
        { validModelIds },
      ),
    ).toEqual({});
    expect(
      validate(
        {
          model: "anthropic/claude-sonnet-4.6",
          compactionModel: "google/gemini-2.5-flash",
        },
        { validModelIds },
      ),
    ).toEqual({});
  });

  test("falls back to syntax validation when validModelIds is null or undefined", () => {
    const patch = {
      model: "custom/not-in-catalog",
      compactionModel: "custom/other",
    };
    expect(validate(patch)).toEqual({});
    expect(validate(patch, { validModelIds: null })).toEqual({});
    expect(
      validate({ model: "invalid model with spaces" }, { validModelIds: null })
        .model,
    ).toBeDefined();
  });

  test("allows unchanged legacy saved.model and saved.compactionModel absent from catalog, while rejecting unknown edits", () => {
    const saved = makeDraft({
      model: "legacy/delisted-model",
      compactionModel: "legacy/delisted-compaction",
    });
    const draft = cloneRuntimeSettings(saved);
    draft.maxContextChars = 50_000;
    expect(validateDraftSettings(draft, { validModelIds, saved })).toEqual({});

    draft.model = "unknown/edited-model";
    draft.compactionModel = "unknown/edited-compaction";
    expect(validateDraftSettings(draft, { validModelIds, saved })).toEqual({
      model: "Unknown OpenRouter model ID.",
      compactionModel: "Unknown OpenRouter model ID.",
    });

    saved.compactionModel = null;
    expect(
      validateDraftSettings(draft, { validModelIds, saved }).compactionModel,
    ).toBe("Unknown OpenRouter model ID.");
  });
});

describe("provider formatting, filtering, and validation helpers", () => {
  const dsEndpoints =
    DEMO_OPENROUTER_ENDPOINTS["deepseek/deepseek-v4.1-flash"]!;
  const endpoints = [
    dsEndpoints[0]!,
    { ...dsEndpoints[4]!, quantization: null },
  ];

  test("formats latencies, prices, endpoint metrics, and provider summaries", () => {
    expect([450, 740, 1_500, 4_000, 12_300].map(formatLatencyMs)).toEqual([
      "0.45s",
      "0.74s",
      "1.5s",
      "4s",
      "12s",
    ]);
    expect([0, 0.025, 0.14, 15].map(formatPricePerMillion)).toEqual([
      "$0",
      "$0.025",
      "$0.14",
      "$15",
    ]);
    expect([99.95, 99.94, 0].map(formatUptimePercent)).toEqual([
      "100%",
      "99.9%",
      "0%",
    ]);
    expect(
      [null, "modelrun/fp8", "modelrun", "custom/tag"].map((v) =>
        formatProviderSummaryValue(v, endpoints),
      ),
    ).toEqual(["Auto", "ModelRun", "ModelRun", "custom/tag"]);
  });

  test("compares raw metrics in the correct direction and skips ties and missing values", () => {
    const a = endpoints[0]!;
    const b = {
      ...a,
      latencyMsP50: 300,
      throughputTpsP50: 0,
      promptPricePerMillion: 0,
      completionPricePerMillion: null,
      uptimePercent: 99,
    };
    expect(getEndpointMetrics(a, b).map((m) => m.winner)).toEqual([
      "right",
      "left",
      "right",
      null,
      "left",
    ]);
    expect(getEndpointMetrics(b, a).map((m) => m.winner)).toEqual([
      "left",
      "right",
      "left",
      null,
      "right",
    ]);
    expect(getEndpointMetrics(a, a).every((m) => m.winner === null)).toBe(true);
    expect(
      getEndpointMetrics(a).every((m) => m.right === null && m.winner === null),
    ).toBe(true);
  });

  test("filters endpoints by provider name, tag, quantization, and tier", () => {
    expect(filterEndpointSuggestions(endpoints, "")).toHaveLength(2);
    expect(
      filterEndpointSuggestions(endpoints, "modelrun fp8").map((e) => e.tag),
    ).toEqual(["modelrun/fp8"]);
    expect(
      filterEndpointSuggestions(endpoints, "particle").map((e) => e.tag),
    ).toEqual(["particle-ai"]);
  });

  test("validates modelProvider and compactionProvider syntax in draft settings", () => {
    expect(
      validate({
        modelProvider: "modelrun/fp8",
        compactionProvider: "google-ai-studio",
      }),
    ).toEqual({});
    expectErrorKeys(
      validate({
        modelProvider: "bad provider",
        compactionProvider: "also bad",
      }),
      ["modelProvider", "compactionProvider"],
    );
  });

  test("formats, diffs, and validates reasoning effort and service tier settings", () => {
    expect(
      (
        [
          null,
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
        ] as const
      ).map(formatReasoningEffortLabel),
    ).toEqual([
      "Default",
      "Off",
      "Minimal",
      "Low",
      "Medium",
      "High",
      "XHigh",
      "Max",
    ]);
    expect(
      (["auto", "default", "flex", "priority", "ultrafast"] as const).map(
        formatServiceTierLabel,
      ),
    ).toEqual(["Auto", "Standard", "Flex", "Priority", "Ultrafast"]);

    const patch = {
      modelReasoningEffort: "high" as const,
      modelServiceTier: "priority" as const,
      compactionReasoningEffort: "low" as const,
      compactionServiceTier: "flex" as const,
    };
    expect(computeSettingsDiff(makeDraft(), makeDraft(patch))).toEqual(patch);
    expect(validate(patch)).toEqual({});

    const bad = makeDraft();
    Object.assign(bad, {
      modelReasoningEffort: "invalid",
      modelServiceTier: "fast",
      compactionReasoningEffort: "extreme",
      compactionServiceTier: "vip",
    });
    expectErrorKeys(validateDraftSettings(bad), Object.keys(patch));
  });

  test("resolves per-model reasoning and service tier capabilities accurately", () => {
    const restricted = demoModel("deepseek/deepseek-v4.1-flash");
    expect(resolveModelReasoningCapabilities(restricted)).toEqual({
      supported: true,
      mandatory: false,
      defaultLabel: "Default (High)",
      allowedEfforts: ["none", "low", "high", "max"],
    });
    expect(
      ([null, "high", "medium"] as const).map((e) =>
        isReasoningEffortCompatible(restricted, e),
      ),
    ).toEqual([true, true, false]);

    const mandatory = demoModel("deepseek/deepseek-r1");
    expect(resolveModelReasoningCapabilities(mandatory)).toMatchObject({
      mandatory: true,
      allowedEfforts: ["low", "high", "max"],
    });
    expect(isReasoningEffortCompatible(mandatory, "none")).toBe(false);

    expect(
      resolveModelReasoningCapabilities(demoModel("openai/gpt-5.4"))
        .defaultLabel,
    ).toBe("Default (Off)");

    const nonReasoning = demoModel("meta-llama/llama-4-maverick");
    expect(resolveModelReasoningCapabilities(nonReasoning)).toEqual({
      supported: false,
      mandatory: false,
      defaultLabel: "Default",
      allowedEfforts: [],
    });
    expect([
      isReasoningEffortCompatible(nonReasoning, "low"),
      isReasoningEffortCompatible(nonReasoning, null),
    ]).toEqual([false, true]);

    const standardOnly = {
      status: "ready" as const,
      cachedAt: 1,
      endpoints: [endpoints[0]!],
    };
    expect(resolveModelServiceTierCapabilities(standardOnly)).toEqual({
      known: true,
      hasSpecialTiers: false,
      allowedTiers: ["auto"],
    });
    expect(
      (["auto", "default", "priority"] as const).map((t) =>
        isServiceTierCompatible(standardOnly, t),
      ),
    ).toEqual([true, true, false]);

    const priorityEntry = {
      status: "ready" as const,
      cachedAt: 1,
      endpoints: [dsEndpoints[0]!, dsEndpoints[1]!],
    };
    expect(resolveModelServiceTierCapabilities(priorityEntry)).toEqual({
      known: true,
      hasSpecialTiers: true,
      allowedTiers: ["auto", "default", "priority"],
    });
    expect([
      isServiceTierCompatible(priorityEntry, "priority"),
      isServiceTierCompatible(priorityEntry, "ultrafast"),
    ]).toEqual([true, false]);

    expect(
      resolveModelServiceTierCapabilities({
        status: "loading",
        cachedAt: null,
        endpoints: [],
      }).known,
    ).toBe(false);
  });
});

describe("karma settings validation and diff", () => {
  test("tracks all 14 karma settings in computeSettingsDiff", () => {
    const patch: Partial<RuntimeSettings> = {
      karmaEnabled: false,
      karmaModel: "openai/gpt-decision",
      karmaWarningThreshold: 40,
      karmaCooldownThreshold: 20,
      karmaCooldownMinutes: 30,
      karmaRecoveryPerDay: 5,
      karmaRecoveryPauseHours: 12,
      karmaPenaltyMild: 12,
      karmaPenaltyModerate: 22,
      karmaPenaltySevere: 45,
      karmaFirstBlockDays: 14,
      karmaSecondBlockDays: 60,
      karmaProbationScore: 50,
      karmaConfidenceThreshold: 85,
    };
    expect(diffKeys(patch)).toEqual(Object.keys(patch).toSorted());
  });

  test("validates karma integer bounds, decision model catalog, and cross-field rules", () => {
    const validDecisionModelIds = new Set(["google/gemini-decision-2"]);
    const saved = makeDraft();
    expect(validate({}, { validDecisionModelIds, saved })).toEqual({});

    expectErrorKeys(
      validate(
        {
          karmaConfidenceThreshold: 49,
          karmaWarningThreshold: 9,
          karmaRecoveryPerDay: 51,
        },
        { validDecisionModelIds, saved },
      ),
      [
        "karmaConfidenceThreshold",
        "karmaWarningThreshold",
        "karmaRecoveryPerDay",
      ],
    );

    expect(
      validate(
        { karmaModel: "unknown/decision-model" },
        { validDecisionModelIds, saved },
      ).karmaModel,
    ).toBe("Unknown OpenRouter model ID.");

    const legacy = makeDraft({ karmaModel: "legacy/decision-model" });
    expect(
      validateDraftSettings(cloneRuntimeSettings(legacy), {
        validDecisionModelIds,
        saved: legacy,
      }),
    ).toEqual({});

    expect(
      validate({ karmaWarningThreshold: 30, karmaCooldownThreshold: 30 })
        .karmaCooldownThreshold,
    ).toBe("Cooldown threshold must be lower than warning threshold.");
    expect(
      validate({ karmaPenaltyMild: 20, karmaPenaltyModerate: 15 })
        .karmaPenaltyModerate,
    ).toBe("Moderate penalty must be greater than or equal to mild penalty.");
    expect(
      validate({ karmaPenaltyModerate: 30, karmaPenaltySevere: 25 })
        .karmaPenaltySevere,
    ).toBe("Severe penalty must be greater than or equal to moderate penalty.");
    expect(
      validate({ karmaFirstBlockDays: 14, karmaSecondBlockDays: 7 })
        .karmaSecondBlockDays,
    ).toBe(
      "Second block duration must be greater than or equal to first block duration.",
    );
  });
});

describe("voice settings diff and validation", () => {
  test("tracks voice settings in computeSettingsDiff and validates bounds and model catalog", () => {
    const saved = makeDraft();
    const patch = {
      audioEnabled: false,
      transcriptionModel: "openai/gpt-4o-mini-transcribe",
      passiveAudioLookbackCount: 0,
    };
    expect(computeSettingsDiff(saved, makeDraft(patch))).toEqual(patch);

    const validTranscriptionModelIds = new Set([
      "google/gemini-3.1-flash-lite",
      "openai/gpt-4o-mini-transcribe",
    ]);
    expect(validate(patch, { validTranscriptionModelIds, saved })).toEqual({});
    expect(
      validate(
        {
          ...patch,
          passiveAudioLookbackCount: 6,
          transcriptionModel: "unknown/voice-model",
        },
        { validTranscriptionModelIds, saved },
      ),
    ).toEqual({
      passiveAudioLookbackCount: "Must be between 0 and 5.",
      transcriptionModel: "Unknown OpenRouter model ID.",
    });

    const legacy = makeDraft({ transcriptionModel: "legacy/custom-stt" });
    expect(
      validateDraftSettings(cloneRuntimeSettings(legacy), {
        validTranscriptionModelIds,
        saved: legacy,
      }),
    ).toEqual({});
  });

  test("getValidTranscriptionModelIds requires both catalogs ready and non-empty union", () => {
    expect(
      getValidTranscriptionModelIds({
        modelCatalog: TEST_MODELS,
        modelCatalogStatus: "ready",
        transcriptionModels: [],
        transcriptionModelsStatus: "loading",
      }),
    ).toBeNull();
    expect(
      getValidTranscriptionModelIds({
        modelCatalog: [],
        modelCatalogStatus: "ready",
        transcriptionModels: [],
        transcriptionModelsStatus: "ready",
      }),
    ).toBeNull();

    const valid = getValidTranscriptionModelIds({
      modelCatalog: [TEST_MODELS[0]!],
      modelCatalogStatus: "ready",
      transcriptionModels: [
        {
          id: "openai/gpt-4o-mini-transcribe",
          name: "OpenAI: GPT-4o Mini Transcribe",
          contextLength: 16_000,
          supportsImages: false,
          inputModalities: ["audio"],
        },
      ],
      transcriptionModelsStatus: "ready",
    });
    expect([
      valid?.has("deepseek/deepseek-v4.1-flash"),
      valid?.has("openai/gpt-4o-mini-transcribe"),
    ]).toEqual([true, true]);
  });
});

describe("tools settings cloning, diffing, validation, and summary helpers", () => {
  test("clones domain arrays and tracks all 11 tool settings in computeSettingsDiff", () => {
    const saved = makeDraft();
    const draft = cloneRuntimeSettings(saved);
    expect(draft.toolUrlFetchAllowedDomains).not.toBe(
      saved.toolUrlFetchAllowedDomains,
    );
    expect(draft.toolUrlFetchBlockedDomains).not.toBe(
      saved.toolUrlFetchBlockedDomains,
    );

    const patch: Partial<RuntimeSettings> = {
      toolsEnabled: false,
      toolsMaxSteps: 8,
      toolsTimeoutMs: 20_000,
      toolsMaxOutputChars: 16_000,
      toolWebSearchEnabled: false,
      toolWebSearchMaxResults: 7,
      toolUrlFetchEnabled: false,
      toolUrlFetchAllowedDomains: ["docs.github.com"],
      toolUrlFetchBlockedDomains: ["evil.example"],
      toolRemindersEnabled: false,
      toolRemindersMaxPerChat: 25,
    };
    expect(diffKeys(patch)).toEqual(Object.keys(patch).toSorted());
  });

  test("validates tool limits and domain hostnames", () => {
    expect(
      [
        "example.com",
        "sub.docs.example.co.uk",
        "localhost",
        "https://example.com",
        "127.0.0.1",
        "-bad.example.com",
      ].map(isValidDomainHostname),
    ).toEqual([true, true, false, false, false, false]);

    expectErrorKeys(
      validate({
        toolsMaxSteps: 0,
        toolsTimeoutMs: 1_000,
        toolsMaxOutputChars: 500,
        toolWebSearchMaxResults: 11,
        toolRemindersMaxPerChat: 101,
        toolUrlFetchAllowedDomains: ["https://bad.com"],
        toolUrlFetchBlockedDomains: ["localhost"],
      }),
      [
        "toolsMaxSteps",
        "toolsTimeoutMs",
        "toolsMaxOutputChars",
        "toolWebSearchMaxResults",
        "toolRemindersMaxPerChat",
        "toolUrlFetchAllowedDomains",
        "toolUrlFetchBlockedDomains",
      ],
    );
  });

  test("computes live toolsSummary and formats future reminder times", () => {
    expect(
      computeToolsSummary(
        makeDraft({ toolRemindersEnabled: false }),
        {
          enabled: true,
          activeBuiltinCount: 3,
          mcpServerCount: 0,
          activeMcpServerCount: 0,
          activeMcpToolCount: 0,
          mcpErrorCount: 0,
          pendingReminderCount: 0,
        },
        [
          {
            ...BASE_MCP,
            discoveredTools: [{ name: "search" }],
            activeToolCount: 1,
          },
          {
            ...BASE_MCP,
            id: "s2",
            name: "PausedBroken",
            url: "https://mcp.example/v2",
            enabled: false,
            lastStatus: "error",
            lastError: "Timeout",
          },
        ],
        null,
      ),
    ).toEqual({
      enabled: true,
      activeBuiltinCount: 2,
      mcpServerCount: 2,
      activeMcpServerCount: 1,
      activeMcpToolCount: 1,
      mcpErrorCount: 0,
      pendingReminderCount: 0,
    });

    const now = 1_750_000_000_000;
    expect(
      [-5_000, 30_000, 15 * 60_000, 3 * 3_600_000, 26 * 3_600_000].map((d) =>
        formatRelativeFutureTime(now + d, now),
      ),
    ).toEqual(["Due now", "In <1m", "In 15m", "In 3h", "Tomorrow"]);
  });

  test("diffs and validates proactive mode settings and default proactive summary", () => {
    const patch: Partial<RuntimeSettings> = {
      proactiveMode: "live",
      proactiveReactEnabled: false,
      proactiveReactThreshold: 55,
      proactiveWorldEnabled: false,
      proactiveWorldThreshold: 60,
      proactiveMemoryEnabled: false,
      proactiveMemoryThreshold: 45,
      proactiveSocialEnabled: false,
      proactiveSocialThreshold: 50,
      proactiveReactCooldownMinutes: 20,
      proactiveReplyCooldownMinutes: 45,
      proactiveLogSilent: true,
    };
    expect(diffKeys(patch)).toEqual(Object.keys(patch).toSorted());
    expect(validate(patch)).toEqual({});

    const invalid = makeDraft({
      proactiveReactThreshold: 4,
      proactiveWorldThreshold: 100,
      proactiveMemoryThreshold: 40.5,
      proactiveSocialThreshold: Number.NaN,
      proactiveReactCooldownMinutes: -1,
      proactiveReplyCooldownMinutes: 1441,
    });
    (invalid as unknown as Record<string, unknown>).proactiveMode = "active";
    expectErrorKeys(validateDraftSettings(invalid), [
      "proactiveMode",
      "proactiveReactThreshold",
      "proactiveWorldThreshold",
      "proactiveMemoryThreshold",
      "proactiveSocialThreshold",
      "proactiveReactCooldownMinutes",
      "proactiveReplyCooldownMinutes",
    ]);

    expect(createDefaultProactiveSummary()).toEqual({
      configured: false,
      totalEvaluated: 0,
      triggeredCount: 0,
      actedCount: 0,
      errorCount: 0,
      lastEvaluatedAt: null,
      byAction: { react: 0, reply_world: 0, reply_memory: 0, reply_social: 0 },
    });
  });
});
