import type { AgentReasoningEffort, AgentServiceTier } from "../../agent.ts";
import type {
  KarmaEventRecord,
  KarmaSummary,
  KarmaUserState,
} from "../../karma-store.ts";
import type {
  ProactiveHealthStatus,
  ProactiveMode,
} from "../../proactive-trigger.ts";
import type { KnownUserSummary } from "../../thread-store.ts";
import type { RuntimeSettingKey, RuntimeSettings } from "../settings-store.ts";
import type {
  AdminMcpServer,
  AdminModelEndpointInfo,
  AdminModelInfo,
  AdminProactiveSummary,
  AdminProactiveTriggerRecord,
  AdminReminder,
  AdminStatus,
  AdminThreadDetail,
  AdminThreadSummary,
  AdminToolsSummary,
} from "../types.ts";

export type ProviderTarget = "primary" | "compaction";

export type ProactiveTriggerFilter = "all" | "triggered";

export type Route =
  | { name: "home" }
  | { name: "model" }
  | { name: "provider"; target: ProviderTarget }
  | { name: "prompt" }
  | { name: "access" }
  | { name: "context" }
  | { name: "media" }
  | { name: "threads" }
  | { name: "thread-detail"; threadKey: string }
  | { name: "karma" }
  | { name: "karma-user"; userId: number }
  | { name: "tools" }
  | { name: "mcp-server"; serverId: string }
  | { name: "proactive" }
  | { name: "diagnostics" };

export interface ModelEndpointsEntry {
  endpoints: AdminModelEndpointInfo[];
  status: "loading" | "ready" | "unavailable";
  cachedAt: number | null;
}

export interface AppData {
  status: AdminStatus;
  saved: RuntimeSettings;
  draft: RuntimeSettings;
  defaults: RuntimeSettings;
  overriddenKeys: RuntimeSettingKey[];
  coreInstructions: string;
  threads: AdminThreadSummary[];
  knownUsers: KnownUserSummary[];
  threadDetails: Map<string, AdminThreadDetail>;
  modelCatalog: AdminModelInfo[];
  modelCatalogStatus: "idle" | "loading" | "ready" | "unavailable";
  transcriptionModels: AdminModelInfo[];
  transcriptionModelsStatus: "idle" | "loading" | "ready" | "unavailable";
  modelEndpointsByModel: Map<string, ModelEndpointsEntry>;
  karmaSummary: KarmaSummary;
  karmaUsers: KarmaUserState[];
  karmaUsersLoaded: boolean;
  karmaUsersLoading: boolean;
  karmaUsersError: string | null;
  decisionModels: AdminModelInfo[];
  decisionModelsAvailable: boolean;
  decisionModelsLoading: boolean;
  karmaUserDetails: Record<
    number,
    { user: KarmaUserState; tracked: boolean; events: KarmaEventRecord[] }
  >;
  karmaUserDetailLoading: number | null;
  karmaUserDetailError: string | null;
  karmaUserBusy: boolean;
  toolsSummary: AdminToolsSummary;
  mcpServers: AdminMcpServer[] | null;
  mcpServersLoaded: boolean;
  mcpServersLoading: boolean;
  mcpServersError: string | null;
  reminders: AdminReminder[] | null;
  remindersLoading: boolean;
  remindersError: string | null;
  mcpBusy: boolean;
  mcpTestingId: string | null;
  reminderBusyId: number | null;
  proactiveSummary: AdminProactiveSummary;
  proactiveHealth: ProactiveHealthStatus | null;
  proactiveTriggers: AdminProactiveTriggerRecord[];
  proactiveFilter: ProactiveTriggerFilter;
  proactiveLoaded: boolean;
  proactiveLoading: boolean;
  proactiveError: string | null;
  proactiveBusy: boolean;
}

const RUNTIME_KEYS: readonly RuntimeSettingKey[] = [
  "model",
  "modelProvider",
  "modelProviderAllowFallbacks",
  "modelReasoningEffort",
  "modelServiceTier",
  "compactionModel",
  "compactionProvider",
  "compactionProviderAllowFallbacks",
  "compactionReasoningEffort",
  "compactionServiceTier",
  "customInstructions",
  "repliesEnabled",
  "allowedChatIds",
  "allowedUserIds",
  "maxContextChars",
  "retainContextPercent",
  "maxSummaryPercent",
  "maxRecentSummaries",
  "maxActiveImages",
  "imageContextCharWeight",
  "imagesEnabled",
  "imageDetail",
  "maxImagesPerRequest",
  "maxImageBytes",
  "maxTotalImageBytesPerRequest",
  "maxPhotoDimension",
  "mediaGroupDebounceMs",
  "mediaGroupMaxWaitMs",
  "audioEnabled",
  "transcriptionModel",
  "passiveAudioLookbackCount",
  "karmaEnabled",
  "karmaModel",
  "karmaWarningThreshold",
  "karmaCooldownThreshold",
  "karmaCooldownMinutes",
  "karmaRecoveryPerDay",
  "karmaRecoveryPauseHours",
  "karmaPenaltyMild",
  "karmaPenaltyModerate",
  "karmaPenaltySevere",
  "karmaFirstBlockDays",
  "karmaSecondBlockDays",
  "karmaProbationScore",
  "karmaConfidenceThreshold",
  "toolsEnabled",
  "toolsMaxSteps",
  "toolsTimeoutMs",
  "toolsMaxOutputChars",
  "toolWebSearchEnabled",
  "toolWebSearchMaxResults",
  "toolUrlFetchEnabled",
  "toolUrlFetchAllowedDomains",
  "toolUrlFetchBlockedDomains",
  "toolRemindersEnabled",
  "toolRemindersMaxPerChat",
  "proactiveMode",
  "proactiveReactEnabled",
  "proactiveReactThreshold",
  "proactiveWorldEnabled",
  "proactiveWorldThreshold",
  "proactiveMemoryEnabled",
  "proactiveMemoryThreshold",
  "proactiveSocialEnabled",
  "proactiveSocialThreshold",
  "proactiveLogSilent",
];

export function cloneRuntimeSettings(
  settings: RuntimeSettings,
): RuntimeSettings {
  return {
    ...settings,
    allowedChatIds: [...settings.allowedChatIds],
    allowedUserIds: [...settings.allowedUserIds],
    toolUrlFetchAllowedDomains: [...settings.toolUrlFetchAllowedDomains],
    toolUrlFetchBlockedDomains: [...settings.toolUrlFetchBlockedDomains],
  };
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => v === b[idx]);
  }
  return a === b;
}

/**
 * Computes a minimal patch object containing only fields modified between `saved` and `draft`.
 */
export function computeSettingsDiff(
  saved: RuntimeSettings,
  draft: RuntimeSettings,
): Partial<RuntimeSettings> {
  const diff: Record<string, unknown> = {};
  for (const key of RUNTIME_KEYS) {
    const savedVal = saved[key];
    const draftVal = draft[key];
    if (!valuesEqual(savedVal, draftVal)) {
      diff[key] = Array.isArray(draftVal) ? [...draftVal] : draftVal;
    }
  }
  return diff as Partial<RuntimeSettings>;
}

export function isSettingsDirty(
  saved: RuntimeSettings,
  draft: RuntimeSettings,
): boolean {
  return Object.keys(computeSettingsDiff(saved, draft)).length > 0;
}

function validateIdArray(
  ids: unknown,
  options: {
    nonArrayMessage: string;
    maxItemsMessage: string;
    invalidItemMessage: string;
    isValidId: (value: number) => boolean;
  },
): string | undefined {
  if (!Array.isArray(ids)) {
    return options.nonArrayMessage;
  }
  if (ids.length > 500) {
    return options.maxItemsMessage;
  }
  for (const item of ids) {
    if (
      typeof item !== "number" ||
      !Number.isSafeInteger(item) ||
      !options.isValidId(item)
    ) {
      return options.invalidItemMessage;
    }
  }
  return undefined;
}

const VALID_REASONING_EFFORTS = new Set<AgentReasoningEffort>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const VALID_SERVICE_TIERS = new Set<AgentServiceTier>([
  "auto",
  "default",
  "flex",
  "priority",
  "ultrafast",
]);

const VALID_PROACTIVE_MODES = new Set<ProactiveMode>(["off", "shadow"]);

const MAX_DOMAIN_LIST_ITEMS = 100;
const MAX_DOMAIN_LENGTH = 253;
const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidDomainHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_DOMAIN_LENGTH) {
    return false;
  }
  const labels = hostname.split(".");
  if (labels.length < 2) {
    return false;
  }
  for (const label of labels) {
    if (!DOMAIN_LABEL_PATTERN.test(label)) {
      return false;
    }
  }
  const tld = labels[labels.length - 1];
  if (!tld || !/[a-z]/.test(tld)) {
    return false;
  }
  return true;
}

function validateDomainList(
  rawValue: unknown,
  label: string,
): string | undefined {
  if (!Array.isArray(rawValue)) {
    return `${label} must be a list of domain hostnames.`;
  }
  if (rawValue.length > MAX_DOMAIN_LIST_ITEMS) {
    return `At most ${MAX_DOMAIN_LIST_ITEMS} domains are supported.`;
  }
  for (const item of rawValue) {
    if (typeof item !== "string") {
      return `${label} entries must be domain hostnames like example.com.`;
    }
    const normalized = item.trim().toLowerCase();
    if (!isValidDomainHostname(normalized)) {
      return `Invalid domain "${item}": expected a hostname like example.com or sub.example.com.`;
    }
  }
  return undefined;
}

export function createDefaultProactiveSummary(): AdminProactiveSummary {
  return {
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
  };
}

export function createDefaultToolsSummary(
  settings: Pick<
    RuntimeSettings,
    | "toolsEnabled"
    | "toolWebSearchEnabled"
    | "toolUrlFetchEnabled"
    | "toolRemindersEnabled"
  >,
): AdminToolsSummary {
  const activeBuiltinCount =
    (settings.toolWebSearchEnabled ? 1 : 0) +
    (settings.toolUrlFetchEnabled ? 1 : 0) +
    (settings.toolRemindersEnabled ? 1 : 0);
  return {
    enabled: settings.toolsEnabled,
    activeBuiltinCount,
    mcpServerCount: 0,
    activeMcpServerCount: 0,
    activeMcpToolCount: 0,
    mcpErrorCount: 0,
    pendingReminderCount: 0,
  };
}

export function computeToolsSummary(
  draft: RuntimeSettings,
  base: AdminToolsSummary,
  mcpServers: readonly AdminMcpServer[] | null,
  reminders: readonly AdminReminder[] | null,
): AdminToolsSummary {
  const activeBuiltinCount =
    (draft.toolWebSearchEnabled ? 1 : 0) +
    (draft.toolUrlFetchEnabled ? 1 : 0) +
    (draft.toolRemindersEnabled ? 1 : 0);

  let mcpServerCount = base.mcpServerCount;
  let activeMcpServerCount = base.activeMcpServerCount;
  let activeMcpToolCount = base.activeMcpToolCount;
  let mcpErrorCount = base.mcpErrorCount;

  if (mcpServers !== null) {
    mcpServerCount = mcpServers.length;
    activeMcpServerCount = 0;
    activeMcpToolCount = 0;
    mcpErrorCount = 0;
    for (const server of mcpServers) {
      if (server.enabled) {
        activeMcpServerCount += 1;
        activeMcpToolCount += server.activeToolCount;
        if (server.lastStatus === "error") {
          mcpErrorCount += 1;
        }
      }
    }
  }

  const pendingReminderCount =
    reminders !== null ? reminders.length : base.pendingReminderCount;

  return {
    enabled: draft.toolsEnabled,
    activeBuiltinCount,
    mcpServerCount,
    activeMcpServerCount,
    activeMcpToolCount,
    mcpErrorCount,
    pendingReminderCount,
  };
}

export function getValidTranscriptionModelIds(
  data: Pick<
    AppData,
    | "modelCatalog"
    | "modelCatalogStatus"
    | "transcriptionModels"
    | "transcriptionModelsStatus"
  >,
): ReadonlySet<string> | null {
  if (
    data.modelCatalogStatus !== "ready" ||
    data.transcriptionModelsStatus !== "ready"
  ) {
    return null;
  }
  const union = new Set<string>();
  for (const model of data.modelCatalog) {
    union.add(model.id);
  }
  for (const model of data.transcriptionModels) {
    union.add(model.id);
  }
  return union.size > 0 ? union : null;
}

/**
 * Client-side validation mirroring server rules in `src/admin/settings-store.ts`.
 */
export function validateDraftSettings(
  draft: RuntimeSettings,
  options?: {
    validModelIds?: ReadonlySet<string> | null | undefined;
    validDecisionModelIds?: ReadonlySet<string> | null | undefined;
    validTranscriptionModelIds?: ReadonlySet<string> | null | undefined;
    saved?: RuntimeSettings | null | undefined;
  },
): Record<string, string> {
  const errors: Record<string, string> = {};

  const allowedChatIdsError = validateIdArray(draft.allowedChatIds, {
    nonArrayMessage: "Allowed chats must be a list of chat IDs.",
    maxItemsMessage: "At most 500 allowed chat IDs are supported.",
    invalidItemMessage:
      "Telegram group chat IDs must be negative integers (e.g. -1001234567890).",
    isValidId: (id) => id < 0,
  });
  if (allowedChatIdsError) {
    errors.allowedChatIds = allowedChatIdsError;
  }

  const allowedUserIdsError = validateIdArray(draft.allowedUserIds, {
    nonArrayMessage: "Allowed users must be a list of user IDs.",
    maxItemsMessage: "At most 500 allowed user IDs are supported.",
    invalidItemMessage:
      "Telegram user IDs must be positive integers (e.g. 123456789).",
    isValidId: (id) => id > 0,
  });
  if (allowedUserIdsError) {
    errors.allowedUserIds = allowedUserIdsError;
  }

  const validModelIds = options?.validModelIds ?? null;
  const saved = options?.saved ?? null;

  const model = draft.model.trim();
  const modelChangedFromSaved = !saved || model !== saved.model.trim();
  if (model.length === 0 || model.length > 200 || /\s/.test(model)) {
    errors.model = "Enter a valid OpenRouter model ID without spaces.";
  } else if (
    validModelIds !== null &&
    modelChangedFromSaved &&
    !validModelIds.has(model)
  ) {
    errors.model = "Unknown OpenRouter model ID.";
  }

  if (draft.modelProvider !== null) {
    const provider = draft.modelProvider.trim();
    if (provider.length === 0 || provider.length > 120 || /\s/.test(provider)) {
      errors.modelProvider = "Enter a valid provider slug without spaces.";
    }
  }

  if (
    draft.modelReasoningEffort !== null &&
    !VALID_REASONING_EFFORTS.has(draft.modelReasoningEffort)
  ) {
    errors.modelReasoningEffort = "Select a valid reasoning effort level.";
  }

  if (!VALID_SERVICE_TIERS.has(draft.modelServiceTier)) {
    errors.modelServiceTier = "Select a valid service tier.";
  }

  if (draft.compactionModel !== null) {
    const cm = draft.compactionModel.trim();
    const compactionChangedFromSaved =
      !saved || cm !== (saved.compactionModel?.trim() ?? "");
    if (cm.length === 0 || cm.length > 200 || /\s/.test(cm)) {
      errors.compactionModel =
        "Enter a valid compaction model ID without spaces.";
    } else if (
      validModelIds !== null &&
      compactionChangedFromSaved &&
      !validModelIds.has(cm)
    ) {
      errors.compactionModel = "Unknown OpenRouter model ID.";
    }
  }

  if (draft.compactionProvider !== null) {
    const provider = draft.compactionProvider.trim();
    if (provider.length === 0 || provider.length > 120 || /\s/.test(provider)) {
      errors.compactionProvider = "Enter a valid provider slug without spaces.";
    }
  }

  if (
    draft.compactionReasoningEffort !== null &&
    !VALID_REASONING_EFFORTS.has(draft.compactionReasoningEffort)
  ) {
    errors.compactionReasoningEffort = "Select a valid reasoning effort level.";
  }

  if (!VALID_SERVICE_TIERS.has(draft.compactionServiceTier)) {
    errors.compactionServiceTier = "Select a valid service tier.";
  }

  if (draft.customInstructions.trim().length > 4_000) {
    errors.customInstructions =
      "Custom instructions must be at most 4,000 characters.";
  }

  if (
    !Number.isInteger(draft.maxContextChars) ||
    draft.maxContextChars < 4_000 ||
    draft.maxContextChars > 1_000_000
  ) {
    errors.maxContextChars = "Must be between 4,000 and 1,000,000 chars.";
  }

  if (
    !Number.isInteger(draft.retainContextPercent) ||
    draft.retainContextPercent < 15 ||
    draft.retainContextPercent > 80
  ) {
    errors.retainContextPercent = "Must be between 15% and 80%.";
  }

  if (
    !Number.isInteger(draft.maxSummaryPercent) ||
    draft.maxSummaryPercent < 0 ||
    draft.maxSummaryPercent > 50
  ) {
    errors.maxSummaryPercent = "Must be between 0% and 50%.";
  } else if (
    !errors.retainContextPercent &&
    draft.retainContextPercent + draft.maxSummaryPercent > 90
  ) {
    errors.maxSummaryPercent = "Retention % + Summary % cannot exceed 90%.";
  }

  if (
    !Number.isInteger(draft.maxRecentSummaries) ||
    draft.maxRecentSummaries < 1 ||
    draft.maxRecentSummaries > 12
  ) {
    errors.maxRecentSummaries = "Must be between 1 and 12.";
  }

  if (
    !Number.isInteger(draft.maxActiveImages) ||
    draft.maxActiveImages < 1 ||
    draft.maxActiveImages > 30
  ) {
    errors.maxActiveImages = "Must be between 1 and 30.";
  }

  if (
    !Number.isInteger(draft.imageContextCharWeight) ||
    draft.imageContextCharWeight < 0 ||
    draft.imageContextCharWeight > 20_000
  ) {
    errors.imageContextCharWeight = "Must be between 0 and 20,000.";
  }

  if (
    !Number.isInteger(draft.maxImagesPerRequest) ||
    draft.maxImagesPerRequest < 1 ||
    draft.maxImagesPerRequest > 20
  ) {
    errors.maxImagesPerRequest = "Must be between 1 and 20.";
  }

  if (
    !Number.isInteger(draft.maxImageBytes) ||
    draft.maxImageBytes < 262_144 ||
    draft.maxImageBytes > 20_971_520
  ) {
    errors.maxImageBytes = "Must be between 0.25 MB and 20 MB.";
  }

  if (
    !Number.isInteger(draft.maxTotalImageBytesPerRequest) ||
    draft.maxTotalImageBytesPerRequest < 262_144 ||
    draft.maxTotalImageBytesPerRequest > 52_428_800
  ) {
    errors.maxTotalImageBytesPerRequest = "Must be between 0.25 MB and 50 MB.";
  } else if (
    !errors.maxImageBytes &&
    draft.maxTotalImageBytesPerRequest < draft.maxImageBytes
  ) {
    errors.maxTotalImageBytesPerRequest =
      "Total payload limit must be at least the single image limit.";
  }

  if (
    !Number.isInteger(draft.maxPhotoDimension) ||
    draft.maxPhotoDimension < 320 ||
    draft.maxPhotoDimension > 4_096
  ) {
    errors.maxPhotoDimension = "Must be between 320 px and 4,096 px.";
  }

  if (
    !Number.isInteger(draft.mediaGroupDebounceMs) ||
    draft.mediaGroupDebounceMs < 100 ||
    draft.mediaGroupDebounceMs > 5_000
  ) {
    errors.mediaGroupDebounceMs = "Must be between 100 ms and 5,000 ms.";
  }

  if (
    !Number.isInteger(draft.mediaGroupMaxWaitMs) ||
    draft.mediaGroupMaxWaitMs < 500 ||
    draft.mediaGroupMaxWaitMs > 15_000
  ) {
    errors.mediaGroupMaxWaitMs = "Must be between 500 ms and 15,000 ms.";
  } else if (
    !errors.mediaGroupDebounceMs &&
    draft.mediaGroupMaxWaitMs < draft.mediaGroupDebounceMs
  ) {
    errors.mediaGroupMaxWaitMs =
      "Max wait time must be at least the debounce delay.";
  }

  if (typeof draft.audioEnabled !== "boolean") {
    errors.audioEnabled = "Must be true or false.";
  }

  const validTranscriptionModelIds =
    options?.validTranscriptionModelIds ?? null;
  const transcriptionModel = draft.transcriptionModel.trim();
  const transcriptionModelChangedFromSaved =
    !saved || transcriptionModel !== saved.transcriptionModel.trim();
  if (
    transcriptionModel.length === 0 ||
    transcriptionModel.length > 200 ||
    /\s/.test(transcriptionModel)
  ) {
    errors.transcriptionModel =
      "Enter a valid OpenRouter model ID without spaces.";
  } else if (
    validTranscriptionModelIds !== null &&
    transcriptionModelChangedFromSaved &&
    !validTranscriptionModelIds.has(transcriptionModel)
  ) {
    errors.transcriptionModel = "Unknown OpenRouter model ID.";
  }

  if (
    !Number.isInteger(draft.passiveAudioLookbackCount) ||
    draft.passiveAudioLookbackCount < 0 ||
    draft.passiveAudioLookbackCount > 5
  ) {
    errors.passiveAudioLookbackCount = "Must be between 0 and 5.";
  }

  if (typeof draft.karmaEnabled !== "boolean") {
    errors.karmaEnabled = "Must be true or false.";
  }

  const validDecisionModelIds = options?.validDecisionModelIds ?? null;
  const karmaModel = draft.karmaModel.trim();
  const karmaModelChangedFromSaved =
    !saved || karmaModel !== saved.karmaModel.trim();
  if (
    karmaModel.length === 0 ||
    karmaModel.length > 200 ||
    /\s/.test(karmaModel)
  ) {
    errors.karmaModel = "Enter a valid OpenRouter model ID without spaces.";
  } else if (
    validDecisionModelIds !== null &&
    karmaModelChangedFromSaved &&
    !validDecisionModelIds.has(karmaModel)
  ) {
    errors.karmaModel = "Unknown OpenRouter model ID.";
  }

  const karmaIntegerSpecs: ReadonlyArray<{
    key:
      | "karmaWarningThreshold"
      | "karmaCooldownThreshold"
      | "karmaCooldownMinutes"
      | "karmaRecoveryPerDay"
      | "karmaRecoveryPauseHours"
      | "karmaPenaltyMild"
      | "karmaPenaltyModerate"
      | "karmaPenaltySevere"
      | "karmaFirstBlockDays"
      | "karmaSecondBlockDays"
      | "karmaProbationScore"
      | "karmaConfidenceThreshold";
    min: number;
    max: number;
    label: string;
  }> = [
    {
      key: "karmaWarningThreshold",
      min: 10,
      max: 80,
      label: "Karma warning threshold",
    },
    {
      key: "karmaCooldownThreshold",
      min: 1,
      max: 70,
      label: "Karma cooldown threshold",
    },
    {
      key: "karmaCooldownMinutes",
      min: 1,
      max: 1_440,
      label: "Karma cooldown minutes",
    },
    {
      key: "karmaRecoveryPerDay",
      min: 0,
      max: 50,
      label: "Karma recovery per day",
    },
    {
      key: "karmaRecoveryPauseHours",
      min: 0,
      max: 168,
      label: "Karma recovery pause hours",
    },
    {
      key: "karmaPenaltyMild",
      min: 1,
      max: 50,
      label: "Mild karma penalty",
    },
    {
      key: "karmaPenaltyModerate",
      min: 1,
      max: 80,
      label: "Moderate karma penalty",
    },
    {
      key: "karmaPenaltySevere",
      min: 1,
      max: 100,
      label: "Severe karma penalty",
    },
    {
      key: "karmaFirstBlockDays",
      min: 1,
      max: 365,
      label: "First block duration",
    },
    {
      key: "karmaSecondBlockDays",
      min: 1,
      max: 365,
      label: "Second block duration",
    },
    {
      key: "karmaProbationScore",
      min: 10,
      max: 100,
      label: "Karma probation score",
    },
    {
      key: "karmaConfidenceThreshold",
      min: 50,
      max: 99,
      label: "Karma confidence threshold",
    },
  ];

  for (const spec of karmaIntegerSpecs) {
    const val = draft[spec.key];
    if (!Number.isInteger(val)) {
      errors[spec.key] = `${spec.label} must be a whole number.`;
    } else if (val < spec.min || val > spec.max) {
      errors[spec.key] =
        `${spec.label} must be between ${spec.min.toLocaleString("en-US")} and ${spec.max.toLocaleString("en-US")}.`;
    }
  }

  if (
    !errors.karmaCooldownThreshold &&
    !errors.karmaWarningThreshold &&
    draft.karmaCooldownThreshold >= draft.karmaWarningThreshold
  ) {
    errors.karmaCooldownThreshold =
      "Cooldown threshold must be lower than warning threshold.";
  }

  if (
    !errors.karmaPenaltyModerate &&
    !errors.karmaPenaltyMild &&
    draft.karmaPenaltyModerate < draft.karmaPenaltyMild
  ) {
    errors.karmaPenaltyModerate =
      "Moderate penalty must be greater than or equal to mild penalty.";
  }

  if (
    !errors.karmaPenaltySevere &&
    !errors.karmaPenaltyModerate &&
    draft.karmaPenaltySevere < draft.karmaPenaltyModerate
  ) {
    errors.karmaPenaltySevere =
      "Severe penalty must be greater than or equal to moderate penalty.";
  }

  if (
    !errors.karmaSecondBlockDays &&
    !errors.karmaFirstBlockDays &&
    draft.karmaSecondBlockDays < draft.karmaFirstBlockDays
  ) {
    errors.karmaSecondBlockDays =
      "Second block duration must be greater than or equal to first block duration.";
  }

  const toolBooleanKeys = [
    "toolsEnabled",
    "toolWebSearchEnabled",
    "toolUrlFetchEnabled",
    "toolRemindersEnabled",
  ] as const;
  for (const key of toolBooleanKeys) {
    if (typeof draft[key] !== "boolean") {
      errors[key] = "Must be true or false.";
    }
  }

  const toolIntegerSpecs: ReadonlyArray<{
    key:
      | "toolsMaxSteps"
      | "toolsTimeoutMs"
      | "toolsMaxOutputChars"
      | "toolWebSearchMaxResults"
      | "toolRemindersMaxPerChat";
    min: number;
    max: number;
    label: string;
  }> = [
    { key: "toolsMaxSteps", min: 1, max: 12, label: "Max tool steps" },
    { key: "toolsTimeoutMs", min: 3_000, max: 60_000, label: "Tool timeout" },
    {
      key: "toolsMaxOutputChars",
      min: 1_000,
      max: 32_000,
      label: "Max tool output characters",
    },
    {
      key: "toolWebSearchMaxResults",
      min: 1,
      max: 10,
      label: "Max web search results",
    },
    {
      key: "toolRemindersMaxPerChat",
      min: 1,
      max: 100,
      label: "Max reminders per chat",
    },
  ];
  for (const spec of toolIntegerSpecs) {
    const val = draft[spec.key];
    if (!Number.isInteger(val)) {
      errors[spec.key] = `${spec.label} must be a whole number.`;
    } else if (val < spec.min || val > spec.max) {
      errors[spec.key] =
        `${spec.label} must be between ${spec.min.toLocaleString("en-US")} and ${spec.max.toLocaleString("en-US")}.`;
    }
  }

  const allowedDomainsError = validateDomainList(
    draft.toolUrlFetchAllowedDomains,
    "Allowed domains",
  );
  if (allowedDomainsError) {
    errors.toolUrlFetchAllowedDomains = allowedDomainsError;
  }

  const blockedDomainsError = validateDomainList(
    draft.toolUrlFetchBlockedDomains,
    "Blocked domains",
  );
  if (blockedDomainsError) {
    errors.toolUrlFetchBlockedDomains = blockedDomainsError;
  }

  if (
    typeof draft.proactiveMode !== "string" ||
    !VALID_PROACTIVE_MODES.has(draft.proactiveMode)
  ) {
    errors.proactiveMode = "Proactive mode must be one of: off, shadow.";
  }

  const proactiveBooleanKeys = [
    "proactiveReactEnabled",
    "proactiveWorldEnabled",
    "proactiveMemoryEnabled",
    "proactiveSocialEnabled",
    "proactiveLogSilent",
  ] as const;
  for (const key of proactiveBooleanKeys) {
    if (typeof draft[key] !== "boolean") {
      errors[key] = "Must be true or false.";
    }
  }

  const proactiveThresholdSpecs: ReadonlyArray<{
    key:
      | "proactiveReactThreshold"
      | "proactiveWorldThreshold"
      | "proactiveMemoryThreshold"
      | "proactiveSocialThreshold";
    label: string;
  }> = [
    { key: "proactiveReactThreshold", label: "Proactive react threshold" },
    {
      key: "proactiveWorldThreshold",
      label: "Proactive world reply threshold",
    },
    {
      key: "proactiveMemoryThreshold",
      label: "Proactive memory reply threshold",
    },
    {
      key: "proactiveSocialThreshold",
      label: "Proactive social reply threshold",
    },
  ];
  for (const spec of proactiveThresholdSpecs) {
    const val = draft[spec.key];
    if (!Number.isInteger(val)) {
      errors[spec.key] = `${spec.label} must be a whole number.`;
    } else if (val < 5 || val > 99) {
      errors[spec.key] = `${spec.label} must be between 5 and 99.`;
    }
  }

  return errors;
}

export function formatCompactNumber(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value % 1_000 === 0 ? 0 : 1)}k`;
  }
  return String(value);
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return "In-memory";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) {
    return `${days}d ${hours}h ${minutes}m`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return `${seconds}s`;
}

export function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) {
    return "Just now";
  }
  if (diffSec < 3_600) {
    return `${Math.floor(diffSec / 60)}m ago`;
  }
  if (diffSec < 86_400) {
    return `${Math.floor(diffSec / 3_600)}h ago`;
  }
  const days = Math.floor(diffSec / 86_400);
  if (days === 1) {
    return "Yesterday";
  }
  if (days < 7) {
    return `${days}d ago`;
  }
  return new Date(timestampMs).toLocaleDateString();
}

export function formatRelativeFutureTime(
  timestampMs: number,
  nowMs: number = Date.now(),
): string {
  const diffSec = Math.floor((timestampMs - nowMs) / 1000);
  if (diffSec <= 0) {
    return "Due now";
  }
  if (diffSec < 60) {
    return "In <1m";
  }
  if (diffSec < 3_600) {
    return `In ${Math.ceil(diffSec / 60)}m`;
  }
  if (diffSec < 86_400) {
    return `In ${Math.round(diffSec / 3_600)}h`;
  }
  const days = Math.round(diffSec / 86_400);
  if (days === 1) {
    return "Tomorrow";
  }
  if (days < 7) {
    return `In ${days}d`;
  }
  return new Date(timestampMs).toLocaleDateString();
}

export function formatShortModelName(slug: string): string {
  const slash = slug.indexOf("/");
  return slash >= 0 ? slug.slice(slash + 1) : slug;
}

export function formatLatencyMs(ms: number): string {
  const seconds = ms / 1_000;
  if (seconds >= 10) {
    return `${Math.round(seconds)}s`;
  }
  if (seconds >= 1) {
    return `${Number(seconds.toFixed(1))}s`;
  }
  return `${Number(seconds.toFixed(2))}s`;
}

export function formatPricePerMillion(price: number): string {
  if (price === 0) {
    return "$0";
  }
  if (price >= 10) {
    return `$${Number(price.toFixed(1))}`;
  }
  if (price >= 0.1) {
    return `$${price.toFixed(2)}`;
  }
  return `$${Number(price.toFixed(3))}`;
}

export function formatUptimePercent(percent: number): string {
  return percent >= 99.95 ? "100%" : `${Number(percent.toFixed(1))}%`;
}

const endpointMetrics = [
  {
    label: "First token",
    key: "latencyMsP50",
    format: formatLatencyMs,
    higher: false,
  },
  {
    label: "Throughput",
    key: "throughputTpsP50",
    format: (value: number) => `${Math.round(value)} tok/s`,
    higher: true,
  },
  {
    label: "Input / 1M",
    key: "promptPricePerMillion",
    format: formatPricePerMillion,
    higher: false,
  },
  {
    label: "Output / 1M",
    key: "completionPricePerMillion",
    format: formatPricePerMillion,
    higher: false,
  },
  {
    label: "Uptime",
    key: "uptimePercent",
    format: formatUptimePercent,
    higher: true,
  },
] as const;

export function getEndpointMetrics(
  left: AdminModelEndpointInfo,
  right?: AdminModelEndpointInfo,
) {
  return endpointMetrics.map(({ label, key, format, higher }) => {
    const a = left[key];
    const b = right?.[key] ?? null;
    let winner: "left" | "right" | null = null;
    if (a !== null && b !== null && a !== b) {
      const leftWins = higher ? a > b : a < b;
      winner = leftWins ? "left" : "right";
    }
    return {
      label,
      left: a === null ? null : format(a),
      right: b === null ? null : format(b),
      winner,
    };
  });
}

const ALL_REASONING_EFFORTS: readonly AgentReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const ALL_SERVICE_TIERS: readonly AgentServiceTier[] = [
  "auto",
  "default",
  "flex",
  "priority",
  "ultrafast",
];

export interface ModelReasoningCapabilities {
  supported: boolean;
  mandatory: boolean;
  defaultLabel: string;
  allowedEfforts: readonly AgentReasoningEffort[];
}

export interface ModelServiceTierCapabilities {
  known: boolean;
  hasSpecialTiers: boolean;
  allowedTiers: readonly AgentServiceTier[];
}

export function formatReasoningEffortLabel(
  effort: AgentReasoningEffort | null,
): string {
  switch (effort) {
    case null:
      return "Default";
    case "none":
      return "Off";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
  }
}

export function formatServiceTierLabel(tier: AgentServiceTier): string {
  switch (tier) {
    case "auto":
      return "Auto";
    case "default":
      return "Standard";
    case "flex":
      return "Flex";
    case "priority":
      return "Priority";
    case "ultrafast":
      return "Ultrafast";
  }
}

export function resolveModelReasoningCapabilities(
  model: AdminModelInfo | undefined,
): ModelReasoningCapabilities {
  if (!model || model.reasoning === undefined) {
    return {
      supported: true,
      mandatory: false,
      defaultLabel: "Default",
      allowedEfforts: ALL_REASONING_EFFORTS,
    };
  }
  if (model.reasoning === null) {
    return {
      supported: false,
      mandatory: false,
      defaultLabel: "Default",
      allowedEfforts: [],
    };
  }

  const { mandatory, defaultEnabled, defaultEffort, supportedEfforts } =
    model.reasoning;

  const allowedEfforts =
    supportedEfforts !== null
      ? ALL_REASONING_EFFORTS.filter(
          (effort) =>
            supportedEfforts.includes(effort) &&
            (!mandatory || effort !== "none"),
        )
      : mandatory
        ? ALL_REASONING_EFFORTS.filter((effort) => effort !== "none")
        : ALL_REASONING_EFFORTS;

  const defaultLabel =
    defaultEnabled === false
      ? "Default (Off)"
      : defaultEffort !== null
        ? `Default (${formatReasoningEffortLabel(defaultEffort)})`
        : "Default";

  return {
    supported: allowedEfforts.length > 0,
    mandatory,
    defaultLabel,
    allowedEfforts,
  };
}

export function isReasoningEffortCompatible(
  model: AdminModelInfo | undefined,
  effort: AgentReasoningEffort | null,
): boolean {
  if (effort === null) {
    return true;
  }
  const caps = resolveModelReasoningCapabilities(model);
  if (!caps.supported) {
    return false;
  }
  return caps.allowedEfforts.includes(effort);
}

export function resolveModelServiceTierCapabilities(
  entry: ModelEndpointsEntry | undefined,
): ModelServiceTierCapabilities {
  if (!entry || entry.status !== "ready" || entry.endpoints.length === 0) {
    return {
      known: false,
      hasSpecialTiers: true,
      allowedTiers: ALL_SERVICE_TIERS,
    };
  }

  let hasStandard = false;
  let hasFlex = false;
  let hasPriority = false;
  let hasUltrafast = false;

  for (const endpoint of entry.endpoints) {
    switch (endpoint.serviceTier) {
      case null:
        hasStandard = true;
        break;
      case "flex":
        hasFlex = true;
        break;
      case "priority":
        hasPriority = true;
        break;
      case "ultrafast":
        hasUltrafast = true;
        break;
      default:
        break;
    }
  }

  const hasSpecialTiers = hasFlex || hasPriority || hasUltrafast;
  if (!hasSpecialTiers) {
    return {
      known: true,
      hasSpecialTiers: false,
      allowedTiers: ["auto"],
    };
  }

  const allowedTiers: AgentServiceTier[] = ["auto"];
  if (hasStandard) {
    allowedTiers.push("default");
  }
  if (hasFlex) {
    allowedTiers.push("flex");
  }
  if (hasPriority) {
    allowedTiers.push("priority");
  }
  if (hasUltrafast) {
    allowedTiers.push("ultrafast");
  }

  return {
    known: true,
    hasSpecialTiers: true,
    allowedTiers,
  };
}

export function isServiceTierCompatible(
  entry: ModelEndpointsEntry | undefined,
  tier: AgentServiceTier,
): boolean {
  if (tier === "auto") {
    return true;
  }
  const caps = resolveModelServiceTierCapabilities(entry);
  if (!caps.known) {
    return true;
  }
  if (!caps.hasSpecialTiers && tier === "default") {
    return true;
  }
  return caps.allowedTiers.includes(tier);
}

export function formatProviderSummaryValue(
  provider: string | null,
  endpoints?: readonly AdminModelEndpointInfo[],
): string {
  if (!provider) {
    return "Auto";
  }
  const exact = endpoints?.find((endpoint) => endpoint.tag === provider);
  if (exact) {
    return exact.providerName;
  }
  const byBaseSlug = endpoints?.find(
    (endpoint) => endpoint.tag.split("/")[0] === provider,
  );
  if (byBaseSlug) {
    return byBaseSlug.providerName;
  }
  return provider;
}

export function filterEndpointSuggestions(
  endpoints: readonly AdminModelEndpointInfo[],
  query: string,
): AdminModelEndpointInfo[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return [...endpoints];
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return endpoints.filter((endpoint) => {
    const haystack = [
      endpoint.providerName,
      endpoint.tag,
      endpoint.quantization ?? "",
      endpoint.serviceTier ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function filterModelSuggestions(
  models: readonly AdminModelInfo[],
  query: string,
  limit = 30,
): AdminModelInfo[] {
  const maxItems = Math.max(0, Math.trunc(limit));
  if (maxItems === 0) {
    return [];
  }

  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return models.slice(0, maxItems);
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored: Array<{ model: AdminModelInfo; rank: number; index: number }> =
    [];

  for (const [index, model] of models.entries()) {
    const idLower = model.id.toLowerCase();
    const nameLower = model.name.toLowerCase();
    const matchesAllTokens = tokens.every(
      (token) => idLower.includes(token) || nameLower.includes(token),
    );
    if (!matchesAllTokens) {
      continue;
    }

    const slash = idLower.indexOf("/");
    const slugAfterSlash = slash >= 0 ? idLower.slice(slash + 1) : idLower;

    let rank = 6;
    if (idLower === trimmed) {
      rank = 0;
    } else if (idLower.startsWith(trimmed)) {
      rank = 1;
    } else if (nameLower.startsWith(trimmed)) {
      rank = 2;
    } else if (slugAfterSlash.startsWith(trimmed)) {
      rank = 3;
    } else if (idLower.includes(trimmed)) {
      rank = 4;
    } else if (nameLower.includes(trimmed)) {
      rank = 5;
    }

    scored.push({ model, rank, index });
  }

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return scored.slice(0, maxItems).map((item) => item.model);
}
