import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { RuntimeSettingsStore } from "../settings-store.ts";
import type { AdminModelEndpointInfo, AdminModelInfo } from "../types.ts";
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

const TEST_MODELS: AdminModelInfo[] = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek: DeepSeek V4.1 Flash",
    contextLength: 128_000,
    supportsImages: false,
  },
  {
    id: "anthropic/claude-sonnet-4.6",
    name: "Anthropic: Claude Sonnet 4.6",
    contextLength: 1_000_000,
    supportsImages: true,
  },
  {
    id: "openai/gpt-5.4-mini",
    name: "OpenAI: GPT-5.4 Mini",
    contextLength: 400_000,
    supportsImages: true,
  },
  {
    id: "openai/gpt-5.4",
    name: "OpenAI: GPT-5.4",
    contextLength: 400_000,
    supportsImages: true,
  },
  {
    id: "google/gemini-2.5-flash",
    name: "Google: Gemini 2.5 Flash",
    contextLength: 1_048_576,
    supportsImages: true,
  },
];

describe("formatShortModelName", () => {
  test("strips provider prefix and preserves bare model strings", () => {
    expect(formatShortModelName("anthropic/claude-sonnet-4.6")).toBe(
      "claude-sonnet-4.6",
    );
    expect(formatShortModelName("deepseek/deepseek-v4.1-flash")).toBe(
      "deepseek-v4.1-flash",
    );
    expect(formatShortModelName("custom-model")).toBe("custom-model");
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
    const exactFirst = filterModelSuggestions(TEST_MODELS, "openai/gpt-5.4");
    expect(exactFirst.map((m) => m.id)).toEqual([
      "openai/gpt-5.4",
      "openai/gpt-5.4-mini",
    ]);

    const slugPrefix = filterModelSuggestions(TEST_MODELS, "claude-sonnet");
    expect(slugPrefix.map((m) => m.id)).toEqual([
      "anthropic/claude-sonnet-4.6",
    ]);

    const multiToken = filterModelSuggestions(TEST_MODELS, "google flash");
    expect(multiToken.map((m) => m.id)).toEqual(["google/gemini-2.5-flash"]);
  });

  test("respects result limit", () => {
    const limited = filterModelSuggestions(TEST_MODELS, "flash", 1);
    expect(limited).toHaveLength(1);
    expect(limited[0]?.id).toBe("deepseek/deepseek-v4.1-flash");
  });
});

function makeDraft() {
  const db = new Database(":memory:");
  const store = new RuntimeSettingsStore(db);
  const settings = store.getSnapshot().settings;
  db.close();
  return settings;
}

describe("validateDraftSettings model catalog validation", () => {
  test("rejects unknown model and compactionModel when validModelIds is provided", () => {
    const validModelIds = new Set(TEST_MODELS.map((m) => m.id));
    const draft = makeDraft();
    draft.model = "unknown/nonexistent-model";
    draft.compactionModel = "unknown/bad-compaction";

    const errors = validateDraftSettings(draft, { validModelIds });
    expect(errors.model).toBe("Unknown OpenRouter model ID.");
    expect(errors.compactionModel).toBe("Unknown OpenRouter model ID.");
  });

  test("accepts known models and compactionModel: null", () => {
    const validModelIds = new Set(TEST_MODELS.map((m) => m.id));
    const draft = makeDraft();
    draft.model = "anthropic/claude-sonnet-4.6";
    draft.compactionModel = null;

    expect(validateDraftSettings(draft, { validModelIds })).toEqual({});

    draft.compactionModel = "google/gemini-2.5-flash";
    expect(validateDraftSettings(draft, { validModelIds })).toEqual({});
  });

  test("falls back to syntax validation when validModelIds is null or undefined", () => {
    const draft = makeDraft();
    draft.model = "custom/not-in-catalog";
    draft.compactionModel = "custom/other";

    expect(validateDraftSettings(draft)).toEqual({});
    expect(validateDraftSettings(draft, { validModelIds: null })).toEqual({});

    draft.model = "invalid model with spaces";
    expect(
      validateDraftSettings(draft, { validModelIds: null }).model,
    ).toBeDefined();
  });

  test("allows unchanged legacy saved.model and saved.compactionModel absent from catalog, while rejecting unknown edits", () => {
    const validModelIds = new Set(TEST_MODELS.map((m) => m.id));
    const saved = makeDraft();
    saved.model = "legacy/delisted-model";
    saved.compactionModel = "legacy/delisted-compaction";

    const draft = {
      ...saved,
      allowedChatIds: [...saved.allowedChatIds],
      allowedUserIds: [...saved.allowedUserIds],
    };

    // Unchanged delisted values should not block saving unrelated settings.
    draft.maxContextChars = 50_000;
    expect(validateDraftSettings(draft, { validModelIds, saved })).toEqual({});

    // Editing model or compactionModel to another unknown slug is rejected.
    draft.model = "unknown/edited-model";
    draft.compactionModel = "unknown/edited-compaction";
    const errors = validateDraftSettings(draft, { validModelIds, saved });
    expect(errors.model).toBe("Unknown OpenRouter model ID.");
    expect(errors.compactionModel).toBe("Unknown OpenRouter model ID.");

    // Enabling compactionModel from saved null to an unknown slug is rejected.
    saved.compactionModel = null;
    expect(
      validateDraftSettings(draft, { validModelIds, saved }).compactionModel,
    ).toBe("Unknown OpenRouter model ID.");
  });
});

describe("provider formatting, filtering, and validation helpers", () => {
  const endpoints: AdminModelEndpointInfo[] = [
    {
      tag: "modelrun/fp8",
      providerName: "ModelRun",
      quantization: "fp8",
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.14,
      completionPricePerMillion: 0.42,
      latencyMsP50: 450,
      throughputTpsP50: 148,
      uptimePercent: 100,
      status: 0,
    },
    {
      tag: "particle-ai",
      providerName: "Particle AI",
      quantization: null,
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.15,
      completionPricePerMillion: 0.45,
      latencyMsP50: 4_000,
      throughputTpsP50: 44,
      uptimePercent: 98.2,
      status: 0,
    },
  ];

  test("formats latencies, prices, endpoint metrics, and provider summaries", () => {
    expect(formatLatencyMs(450)).toBe("0.45s");
    expect(formatLatencyMs(740)).toBe("0.74s");
    expect(formatLatencyMs(1_500)).toBe("1.5s");
    expect(formatLatencyMs(4_000)).toBe("4s");
    expect(formatLatencyMs(12_300)).toBe("12s");

    expect(formatPricePerMillion(0)).toBe("$0");
    expect(formatPricePerMillion(0.025)).toBe("$0.025");
    expect(formatPricePerMillion(0.14)).toBe("$0.14");
    expect(formatPricePerMillion(15)).toBe("$15");

    expect(formatUptimePercent(99.95)).toBe("100%");
    expect(formatUptimePercent(99.94)).toBe("99.9%");
    expect(formatUptimePercent(0)).toBe("0%");
    expect(formatProviderSummaryValue(null, endpoints)).toBe("Auto");
    expect(formatProviderSummaryValue("modelrun/fp8", endpoints)).toBe(
      "ModelRun",
    );
    expect(formatProviderSummaryValue("modelrun", endpoints)).toBe("ModelRun");
    expect(formatProviderSummaryValue("custom/tag", endpoints)).toBe(
      "custom/tag",
    );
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
    expect(getEndpointMetrics(a, b).map((metric) => metric.winner)).toEqual([
      "right",
      "left",
      "right",
      null,
      "left",
    ]);
    expect(getEndpointMetrics(b, a).map((metric) => metric.winner)).toEqual([
      "left",
      "right",
      "left",
      null,
      "right",
    ]);
    expect(
      getEndpointMetrics(a, a).every((metric) => metric.winner === null),
    ).toBe(true);
    expect(
      getEndpointMetrics(a).every(
        (metric) => metric.right === null && metric.winner === null,
      ),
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
    const draft = makeDraft();
    draft.modelProvider = "modelrun/fp8";
    draft.compactionProvider = "google-ai-studio";
    expect(validateDraftSettings(draft)).toEqual({});

    draft.modelProvider = "bad provider";
    draft.compactionProvider = "also bad";
    const errors = validateDraftSettings(draft);
    expect(errors.modelProvider).toBeDefined();
    expect(errors.compactionProvider).toBeDefined();
  });

  test("formats, diffs, and validates reasoning effort and service tier settings", () => {
    expect(formatReasoningEffortLabel(null)).toBe("Default");
    expect(formatReasoningEffortLabel("none")).toBe("Off");
    expect(formatReasoningEffortLabel("minimal")).toBe("Minimal");
    expect(formatReasoningEffortLabel("low")).toBe("Low");
    expect(formatReasoningEffortLabel("medium")).toBe("Medium");
    expect(formatReasoningEffortLabel("high")).toBe("High");
    expect(formatReasoningEffortLabel("xhigh")).toBe("XHigh");
    expect(formatReasoningEffortLabel("max")).toBe("Max");

    expect(formatServiceTierLabel("auto")).toBe("Auto");
    expect(formatServiceTierLabel("default")).toBe("Standard");
    expect(formatServiceTierLabel("flex")).toBe("Flex");
    expect(formatServiceTierLabel("priority")).toBe("Priority");
    expect(formatServiceTierLabel("ultrafast")).toBe("Ultrafast");

    const saved = makeDraft();
    const draft = makeDraft();
    draft.modelReasoningEffort = "high";
    draft.modelServiceTier = "priority";
    draft.compactionReasoningEffort = "low";
    draft.compactionServiceTier = "flex";

    expect(computeSettingsDiff(saved, draft)).toEqual({
      modelReasoningEffort: "high",
      modelServiceTier: "priority",
      compactionReasoningEffort: "low",
      compactionServiceTier: "flex",
    });
    expect(validateDraftSettings(draft)).toEqual({});

    (draft as unknown as Record<string, unknown>).modelReasoningEffort =
      "invalid";
    (draft as unknown as Record<string, unknown>).modelServiceTier = "fast";
    (draft as unknown as Record<string, unknown>).compactionReasoningEffort =
      "extreme";
    (draft as unknown as Record<string, unknown>).compactionServiceTier = "vip";
    const errors = validateDraftSettings(draft);
    expect(errors.modelReasoningEffort).toBeDefined();
    expect(errors.modelServiceTier).toBeDefined();
    expect(errors.compactionReasoningEffort).toBeDefined();
    expect(errors.compactionServiceTier).toBeDefined();
  });

  test("resolves per-model reasoning and service tier capabilities accurately", () => {
    const restrictedModel: AdminModelInfo = {
      id: "deepseek/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      contextLength: 128_000,
      supportsImages: false,
      reasoning: {
        mandatory: false,
        defaultEnabled: true,
        defaultEffort: "high",
        supportedEfforts: ["none", "low", "high", "max"],
      },
    };
    const restrictedCaps = resolveModelReasoningCapabilities(restrictedModel);
    expect(restrictedCaps).toEqual({
      supported: true,
      mandatory: false,
      defaultLabel: "Default (High)",
      allowedEfforts: ["none", "low", "high", "max"],
    });
    expect(isReasoningEffortCompatible(restrictedModel, null)).toBe(true);
    expect(isReasoningEffortCompatible(restrictedModel, "high")).toBe(true);
    expect(isReasoningEffortCompatible(restrictedModel, "medium")).toBe(false);

    const mandatoryModel: AdminModelInfo = {
      id: "deepseek/deepseek-r1",
      name: "DeepSeek R1",
      contextLength: 163_840,
      supportsImages: false,
      reasoning: {
        mandatory: true,
        defaultEnabled: true,
        defaultEffort: "high",
        supportedEfforts: ["low", "high"],
      },
    };
    const mandatoryCaps = resolveModelReasoningCapabilities(mandatoryModel);
    expect(mandatoryCaps.mandatory).toBe(true);
    expect(mandatoryCaps.allowedEfforts).toEqual(["low", "high"]);
    expect(isReasoningEffortCompatible(mandatoryModel, "none")).toBe(false);

    const defaultOffModel: AdminModelInfo = {
      id: "openai/gpt-5.4",
      name: "GPT-5.4",
      contextLength: 400_000,
      supportsImages: true,
      reasoning: {
        mandatory: false,
        defaultEnabled: false,
        defaultEffort: "medium",
        supportedEfforts: ["none", "low", "medium", "high", "xhigh"],
      },
    };
    expect(
      resolveModelReasoningCapabilities(defaultOffModel).defaultLabel,
    ).toBe("Default (Off)");

    const nonReasoningModel: AdminModelInfo = {
      id: "meta-llama/llama-3.3-70b-instruct",
      name: "Llama 3.3 70B",
      contextLength: 131_072,
      supportsImages: false,
      reasoning: null,
    };
    expect(resolveModelReasoningCapabilities(nonReasoningModel)).toEqual({
      supported: false,
      mandatory: false,
      defaultLabel: "Default",
      allowedEfforts: [],
    });
    expect(isReasoningEffortCompatible(nonReasoningModel, "low")).toBe(false);
    expect(isReasoningEffortCompatible(nonReasoningModel, null)).toBe(true);

    // Service tier capabilities from endpoint catalog
    const standardOnlyEntry = {
      status: "ready" as const,
      cachedAt: 1,
      endpoints: [endpoints[0]!],
    };
    expect(resolveModelServiceTierCapabilities(standardOnlyEntry)).toEqual({
      known: true,
      hasSpecialTiers: false,
      allowedTiers: ["auto"],
    });
    expect(isServiceTierCompatible(standardOnlyEntry, "auto")).toBe(true);
    expect(isServiceTierCompatible(standardOnlyEntry, "default")).toBe(true);
    expect(isServiceTierCompatible(standardOnlyEntry, "priority")).toBe(false);

    const priorityEntry = {
      status: "ready" as const,
      cachedAt: 1,
      endpoints: [
        endpoints[0]!,
        { ...endpoints[1]!, tag: "parasail/fast", serviceTier: "priority" },
      ],
    };
    expect(resolveModelServiceTierCapabilities(priorityEntry)).toEqual({
      known: true,
      hasSpecialTiers: true,
      allowedTiers: ["auto", "default", "priority"],
    });
    expect(isServiceTierCompatible(priorityEntry, "priority")).toBe(true);
    expect(isServiceTierCompatible(priorityEntry, "ultrafast")).toBe(false);

    // Unknown/loading endpoints fall back to all tiers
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
    const saved = makeDraft();
    const draft = makeDraft();
    draft.karmaEnabled = false;
    draft.karmaModel = "openai/gpt-decision";
    draft.karmaWarningThreshold = 40;
    draft.karmaCooldownThreshold = 20;
    draft.karmaCooldownMinutes = 30;
    draft.karmaRecoveryPerDay = 5;
    draft.karmaRecoveryPauseHours = 12;
    draft.karmaPenaltyMild = 12;
    draft.karmaPenaltyModerate = 22;
    draft.karmaPenaltySevere = 45;
    draft.karmaFirstBlockDays = 14;
    draft.karmaSecondBlockDays = 60;
    draft.karmaProbationScore = 50;
    draft.karmaConfidenceThreshold = 85;

    const diff = computeSettingsDiff(saved, draft);
    expect(Object.keys(diff).toSorted()).toEqual([
      "karmaConfidenceThreshold",
      "karmaCooldownMinutes",
      "karmaCooldownThreshold",
      "karmaEnabled",
      "karmaFirstBlockDays",
      "karmaModel",
      "karmaPenaltyMild",
      "karmaPenaltyModerate",
      "karmaPenaltySevere",
      "karmaProbationScore",
      "karmaRecoveryPauseHours",
      "karmaRecoveryPerDay",
      "karmaSecondBlockDays",
      "karmaWarningThreshold",
    ]);
  });

  test("validates karma integer bounds, decision model catalog, and cross-field rules", () => {
    const validDecisionModelIds = new Set(["google/gemini-decision-2"]);
    const saved = makeDraft();
    const draft = makeDraft();
    expect(
      validateDraftSettings(draft, { validDecisionModelIds, saved }),
    ).toEqual({});

    // Out-of-range integer values
    draft.karmaConfidenceThreshold = 49;
    draft.karmaWarningThreshold = 9;
    draft.karmaRecoveryPerDay = 51;
    let errors = validateDraftSettings(draft, { validDecisionModelIds, saved });
    expect(errors.karmaConfidenceThreshold).toBeDefined();
    expect(errors.karmaWarningThreshold).toBeDefined();
    expect(errors.karmaRecoveryPerDay).toBeDefined();

    // Unknown decision model when edited
    const modelDraft = makeDraft();
    modelDraft.karmaModel = "unknown/decision-model";
    errors = validateDraftSettings(modelDraft, {
      validDecisionModelIds,
      saved,
    });
    expect(errors.karmaModel).toBe("Unknown OpenRouter model ID.");

    // Unchanged legacy decision model is preserved
    const legacySaved = makeDraft();
    legacySaved.karmaModel = "legacy/decision-model";
    const legacyDraft = makeDraft();
    legacyDraft.karmaModel = "legacy/decision-model";
    expect(
      validateDraftSettings(legacyDraft, {
        validDecisionModelIds,
        saved: legacySaved,
      }),
    ).toEqual({});

    // Cross-field checks
    const cross1 = makeDraft();
    cross1.karmaWarningThreshold = 30;
    cross1.karmaCooldownThreshold = 30;
    expect(validateDraftSettings(cross1).karmaCooldownThreshold).toBe(
      "Cooldown threshold must be lower than warning threshold.",
    );

    const cross2 = makeDraft();
    cross2.karmaPenaltyMild = 20;
    cross2.karmaPenaltyModerate = 15;
    expect(validateDraftSettings(cross2).karmaPenaltyModerate).toBe(
      "Moderate penalty must be greater than or equal to mild penalty.",
    );

    const cross3 = makeDraft();
    cross3.karmaPenaltyModerate = 30;
    cross3.karmaPenaltySevere = 25;
    expect(validateDraftSettings(cross3).karmaPenaltySevere).toBe(
      "Severe penalty must be greater than or equal to moderate penalty.",
    );

    const cross4 = makeDraft();
    cross4.karmaFirstBlockDays = 14;
    cross4.karmaSecondBlockDays = 7;
    expect(validateDraftSettings(cross4).karmaSecondBlockDays).toBe(
      "Second block duration must be greater than or equal to first block duration.",
    );
  });
});

describe("voice settings diff and validation", () => {
  test("tracks voice settings in computeSettingsDiff and validates bounds and model catalog", () => {
    const saved = makeDraft();
    const draft = makeDraft();
    draft.audioEnabled = false;
    draft.transcriptionModel = "openai/gpt-4o-mini-transcribe";
    draft.passiveAudioLookbackCount = 0;

    expect(computeSettingsDiff(saved, draft)).toEqual({
      audioEnabled: false,
      transcriptionModel: "openai/gpt-4o-mini-transcribe",
      passiveAudioLookbackCount: 0,
    });

    const validTranscriptionModelIds = new Set([
      "google/gemini-3.1-flash-lite",
      "openai/gpt-4o-mini-transcribe",
    ]);
    expect(
      validateDraftSettings(draft, { validTranscriptionModelIds, saved }),
    ).toEqual({});

    draft.passiveAudioLookbackCount = 6;
    draft.transcriptionModel = "unknown/voice-model";
    const errors = validateDraftSettings(draft, {
      validTranscriptionModelIds,
      saved,
    });
    expect(errors.passiveAudioLookbackCount).toBe("Must be between 0 and 5.");
    expect(errors.transcriptionModel).toBe("Unknown OpenRouter model ID.");

    // Unchanged legacy transcription model is preserved
    const legacySaved = makeDraft();
    legacySaved.transcriptionModel = "legacy/custom-stt";
    const legacyDraft = makeDraft();
    legacyDraft.transcriptionModel = "legacy/custom-stt";
    expect(
      validateDraftSettings(legacyDraft, {
        validTranscriptionModelIds,
        saved: legacySaved,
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
    expect(valid?.has("deepseek/deepseek-v4.1-flash")).toBe(true);
    expect(valid?.has("openai/gpt-4o-mini-transcribe")).toBe(true);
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

    draft.toolsEnabled = false;
    draft.toolsMaxSteps = 8;
    draft.toolsTimeoutMs = 20_000;
    draft.toolsMaxOutputChars = 16_000;
    draft.toolWebSearchEnabled = false;
    draft.toolWebSearchMaxResults = 7;
    draft.toolUrlFetchEnabled = false;
    draft.toolUrlFetchAllowedDomains = ["docs.github.com"];
    draft.toolUrlFetchBlockedDomains = ["evil.example"];
    draft.toolRemindersEnabled = false;
    draft.toolRemindersMaxPerChat = 25;

    const diff = computeSettingsDiff(saved, draft);
    expect(Object.keys(diff).toSorted()).toEqual([
      "toolRemindersEnabled",
      "toolRemindersMaxPerChat",
      "toolUrlFetchAllowedDomains",
      "toolUrlFetchBlockedDomains",
      "toolUrlFetchEnabled",
      "toolWebSearchEnabled",
      "toolWebSearchMaxResults",
      "toolsEnabled",
      "toolsMaxOutputChars",
      "toolsMaxSteps",
      "toolsTimeoutMs",
    ]);
  });

  test("validates tool limits and domain hostnames", () => {
    expect(isValidDomainHostname("example.com")).toBe(true);
    expect(isValidDomainHostname("sub.docs.example.co.uk")).toBe(true);
    expect(isValidDomainHostname("localhost")).toBe(false);
    expect(isValidDomainHostname("https://example.com")).toBe(false);
    expect(isValidDomainHostname("127.0.0.1")).toBe(false);
    expect(isValidDomainHostname("-bad.example.com")).toBe(false);

    const draft = makeDraft();
    draft.toolsMaxSteps = 0;
    draft.toolsTimeoutMs = 1_000;
    draft.toolsMaxOutputChars = 500;
    draft.toolWebSearchMaxResults = 11;
    draft.toolRemindersMaxPerChat = 101;
    draft.toolUrlFetchAllowedDomains = ["https://bad.com"];
    draft.toolUrlFetchBlockedDomains = ["localhost"];

    const errors = validateDraftSettings(draft);
    expect(errors.toolsMaxSteps).toBeDefined();
    expect(errors.toolsTimeoutMs).toBeDefined();
    expect(errors.toolsMaxOutputChars).toBeDefined();
    expect(errors.toolWebSearchMaxResults).toBeDefined();
    expect(errors.toolRemindersMaxPerChat).toBeDefined();
    expect(errors.toolUrlFetchAllowedDomains).toBeDefined();
    expect(errors.toolUrlFetchBlockedDomains).toBeDefined();
  });

  test("computes live toolsSummary and formats future reminder times", () => {
    const draft = makeDraft();
    draft.toolRemindersEnabled = false;
    const summary = computeToolsSummary(
      draft,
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
          discoveredTools: [{ name: "search" }],
          activeToolCount: 1,
          lastStatus: "ok",
          lastError: null,
          lastCheckedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "s2",
          name: "PausedBroken",
          url: "https://mcp.example/v2",
          authHeaderName: null,
          hasAuthHeader: false,
          authHeaderMasked: null,
          enabled: false,
          timeoutMs: 15_000,
          toolAccessMode: "all",
          toolList: [],
          discoveredTools: [],
          activeToolCount: 0,
          lastStatus: "error",
          lastError: "Timeout",
          lastCheckedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      null,
    );
    expect(summary).toEqual({
      enabled: true,
      activeBuiltinCount: 2,
      mcpServerCount: 2,
      activeMcpServerCount: 1,
      activeMcpToolCount: 1,
      mcpErrorCount: 0,
      pendingReminderCount: 0,
    });

    const now = 1_750_000_000_000;
    expect(formatRelativeFutureTime(now - 5_000, now)).toBe("Due now");
    expect(formatRelativeFutureTime(now + 30_000, now)).toBe("In <1m");
    expect(formatRelativeFutureTime(now + 15 * 60_000, now)).toBe("In 15m");
    expect(formatRelativeFutureTime(now + 3 * 3_600_000, now)).toBe("In 3h");
    expect(formatRelativeFutureTime(now + 26 * 3_600_000, now)).toBe(
      "Tomorrow",
    );
  });

  test("diffs and validates proactive mode settings and default proactive summary", () => {
    const saved = makeDraft();
    const draft = cloneRuntimeSettings(saved);
    draft.proactiveMode = "shadow";
    draft.proactiveReactEnabled = false;
    draft.proactiveReactThreshold = 55;
    draft.proactiveWorldEnabled = false;
    draft.proactiveWorldThreshold = 60;
    draft.proactiveMemoryEnabled = false;
    draft.proactiveMemoryThreshold = 45;
    draft.proactiveSocialEnabled = false;
    draft.proactiveSocialThreshold = 50;
    draft.proactiveLogSilent = true;

    const diff = computeSettingsDiff(saved, draft);
    expect(Object.keys(diff).toSorted()).toEqual([
      "proactiveLogSilent",
      "proactiveMemoryEnabled",
      "proactiveMemoryThreshold",
      "proactiveMode",
      "proactiveReactEnabled",
      "proactiveReactThreshold",
      "proactiveSocialEnabled",
      "proactiveSocialThreshold",
      "proactiveWorldEnabled",
      "proactiveWorldThreshold",
    ]);
    expect(validateDraftSettings(draft)).toEqual({});

    // Out-of-range thresholds and invalid mode
    const invalid = makeDraft();
    (invalid as unknown as Record<string, unknown>).proactiveMode = "live";
    invalid.proactiveReactThreshold = 4;
    invalid.proactiveWorldThreshold = 100;
    invalid.proactiveMemoryThreshold = 40.5;
    invalid.proactiveSocialThreshold = Number.NaN;

    const errors = validateDraftSettings(invalid);
    expect(errors.proactiveMode).toBeDefined();
    expect(errors.proactiveReactThreshold).toBeDefined();
    expect(errors.proactiveWorldThreshold).toBeDefined();
    expect(errors.proactiveMemoryThreshold).toBeDefined();
    expect(errors.proactiveSocialThreshold).toBeDefined();

    expect(createDefaultProactiveSummary()).toEqual({
      configured: false,
      totalEvaluated: 0,
      triggeredCount: 0,
      errorCount: 0,
      lastEvaluatedAt: null,
      byAction: {
        react: 0,
        reply_world: 0,
        reply_memory: 0,
        reply_social: 0,
      },
    });
  });
});
