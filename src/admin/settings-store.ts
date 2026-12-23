import type { Database, Statement } from "bun:sqlite";
import {
  type AgentImageDetail,
  type AgentReasoningEffort,
  type AgentServiceTier,
  DEFAULT_MODEL,
} from "../agent.ts";
import { DEFAULT_TRANSCRIPTION_MODEL } from "../audio-transcriber.ts";
import type { ProactiveMode } from "../proactive-trigger.ts";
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

const DEFAULT_RETAIN_CONTEXT_PERCENT = 50;
const DEFAULT_MAX_SUMMARY_PERCENT = 25;
const DEFAULT_IMAGE_CONTEXT_CHAR_WEIGHT = 4_000;
const DEFAULT_MEDIA_GROUP_DEBOUNCE_MS = 600;
const DEFAULT_MEDIA_GROUP_MAX_WAIT_MS = 2_500;
export const DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT = 2;
const MAX_CUSTOM_INSTRUCTIONS_LENGTH = 4_000;
const DEFAULT_KARMA_MODEL = "google/gemini-decision-2";
const DEFAULT_KARMA_WARNING_THRESHOLD = 35;
const DEFAULT_KARMA_COOLDOWN_THRESHOLD = 15;
const DEFAULT_KARMA_COOLDOWN_MINUTES = 15;
const DEFAULT_KARMA_RECOVERY_PER_DAY = 2;
const DEFAULT_KARMA_RECOVERY_PAUSE_HOURS = 24;
const DEFAULT_KARMA_PENALTY_MILD = 10;
const DEFAULT_KARMA_PENALTY_MODERATE = 18;
const DEFAULT_KARMA_PENALTY_SEVERE = 35;
const DEFAULT_KARMA_FIRST_BLOCK_DAYS = 7;
const DEFAULT_KARMA_SECOND_BLOCK_DAYS = 30;
const DEFAULT_KARMA_PROBATION_SCORE = 40;
const DEFAULT_KARMA_CONFIDENCE_THRESHOLD = 75;
const DEFAULT_TOOLS_MAX_STEPS = 5;
const DEFAULT_TOOLS_TIMEOUT_MS = 15_000;
const DEFAULT_TOOLS_MAX_OUTPUT_CHARS = 8_000;
const DEFAULT_TOOL_WEB_SEARCH_MAX_RESULTS = 5;
const DEFAULT_TOOL_REMINDERS_MAX_PER_CHAT = 10;
const DEFAULT_PROACTIVE_MODE: ProactiveMode = "off";
const DEFAULT_PROACTIVE_REACT_THRESHOLD = 40;
const DEFAULT_PROACTIVE_WORLD_THRESHOLD = 50;
const DEFAULT_PROACTIVE_MEMORY_THRESHOLD = 40;
const DEFAULT_PROACTIVE_SOCIAL_THRESHOLD = 35;
const MAX_DOMAIN_LIST_ITEMS = 100;
const MAX_DOMAIN_LENGTH = 253;
const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface RuntimeSettings {
  // AI & Model
  model: string;
  modelProvider: string | null;
  modelProviderAllowFallbacks: boolean;
  modelReasoningEffort: AgentReasoningEffort | null;
  modelServiceTier: AgentServiceTier;
  compactionModel: string | null;
  compactionProvider: string | null;
  compactionProviderAllowFallbacks: boolean;
  compactionReasoningEffort: AgentReasoningEffort | null;
  compactionServiceTier: AgentServiceTier;
  customInstructions: string;

  // Bot Behavior & Access
  repliesEnabled: boolean;
  allowedChatIds: number[];
  allowedUserIds: number[];

  // Context & Semantic Compaction
  maxContextChars: number;
  retainContextPercent: number;
  maxSummaryPercent: number;
  maxRecentSummaries: number;
  maxActiveImages: number;
  imageContextCharWeight: number;

  // Media, Vision & Album Buffering
  imagesEnabled: boolean;
  imageDetail: AgentImageDetail;
  maxImagesPerRequest: number;
  maxImageBytes: number;
  maxTotalImageBytesPerRequest: number;
  maxPhotoDimension: number;
  mediaGroupDebounceMs: number;
  mediaGroupMaxWaitMs: number;

  // Voice Messages
  audioEnabled: boolean;
  transcriptionModel: string;
  passiveAudioLookbackCount: number;

  // Karma & Abuse Protection
  karmaEnabled: boolean;
  karmaModel: string;
  karmaWarningThreshold: number;
  karmaCooldownThreshold: number;
  karmaCooldownMinutes: number;
  karmaRecoveryPerDay: number;
  karmaRecoveryPauseHours: number;
  karmaPenaltyMild: number;
  karmaPenaltyModerate: number;
  karmaPenaltySevere: number;
  karmaFirstBlockDays: number;
  karmaSecondBlockDays: number;
  karmaProbationScore: number;
  karmaConfidenceThreshold: number;

  // Agentic Tools & Capabilities
  toolsEnabled: boolean;
  toolsMaxSteps: number;
  toolsTimeoutMs: number;
  toolsMaxOutputChars: number;
  toolWebSearchEnabled: boolean;
  toolWebSearchMaxResults: number;
  toolUrlFetchEnabled: boolean;
  toolUrlFetchAllowedDomains: string[];
  toolUrlFetchBlockedDomains: string[];
  toolRemindersEnabled: boolean;
  toolRemindersMaxPerChat: number;

  // Proactive Mode
  proactiveMode: ProactiveMode;
  proactiveReactEnabled: boolean;
  proactiveReactThreshold: number;
  proactiveWorldEnabled: boolean;
  proactiveWorldThreshold: number;
  proactiveMemoryEnabled: boolean;
  proactiveMemoryThreshold: number;
  proactiveSocialEnabled: boolean;
  proactiveSocialThreshold: number;
  proactiveLogSilent: boolean;
}

export type RuntimeSettingKey = keyof RuntimeSettings;

export interface RuntimeSettingsDefaultsInput {
  model?: string | undefined;
  modelProvider?: string | null | undefined;
  compactionModel?: string | null | undefined;
  compactionProvider?: string | null | undefined;
  maxContextChars?: number | undefined;
  karmaModel?: string | undefined;
  toolsEnabled?: boolean | undefined;
}

export interface RuntimeSettingsSnapshot {
  settings: RuntimeSettings;
  defaults: RuntimeSettings;
  overriddenKeys: RuntimeSettingKey[];
}

export class SettingsValidationError extends Error {
  readonly fieldErrors: Record<string, string>;

  constructor(message: string, fieldErrors: Record<string, string>) {
    super(message);
    this.name = "SettingsValidationError";
    this.fieldErrors = fieldErrors;
  }
}

const VALID_IMAGE_DETAILS = new Set<AgentImageDetail>([
  "auto",
  "low",
  "high",
  "original",
]);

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

const SETTING_KEYS: readonly RuntimeSettingKey[] = [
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

type ToolBooleanSettingKey =
  | "toolsEnabled"
  | "toolWebSearchEnabled"
  | "toolUrlFetchEnabled"
  | "toolRemindersEnabled";

type ToolIntegerSettingKey =
  | "toolsMaxSteps"
  | "toolsTimeoutMs"
  | "toolsMaxOutputChars"
  | "toolWebSearchMaxResults"
  | "toolRemindersMaxPerChat";

const TOOL_INTEGER_SPECS: Record<
  ToolIntegerSettingKey,
  { min: number; max: number; label: string }
> = {
  toolsMaxSteps: {
    min: 1,
    max: 12,
    label: "Max tool steps",
  },
  toolsTimeoutMs: {
    min: 3_000,
    max: 60_000,
    label: "Tool timeout",
  },
  toolsMaxOutputChars: {
    min: 1_000,
    max: 32_000,
    label: "Max tool output characters",
  },
  toolWebSearchMaxResults: {
    min: 1,
    max: 10,
    label: "Max web search results",
  },
  toolRemindersMaxPerChat: {
    min: 1,
    max: 100,
    label: "Max reminders per chat",
  },
};

type ProactiveBooleanSettingKey =
  | "proactiveReactEnabled"
  | "proactiveWorldEnabled"
  | "proactiveMemoryEnabled"
  | "proactiveSocialEnabled"
  | "proactiveLogSilent";

type ProactiveIntegerSettingKey =
  | "proactiveReactThreshold"
  | "proactiveWorldThreshold"
  | "proactiveMemoryThreshold"
  | "proactiveSocialThreshold";

const PROACTIVE_INTEGER_SPECS: Record<
  ProactiveIntegerSettingKey,
  { min: number; max: number; label: string }
> = {
  proactiveReactThreshold: {
    min: 5,
    max: 99,
    label: "Proactive react threshold",
  },
  proactiveWorldThreshold: {
    min: 5,
    max: 99,
    label: "Proactive world reply threshold",
  },
  proactiveMemoryThreshold: {
    min: 5,
    max: 99,
    label: "Proactive memory reply threshold",
  },
  proactiveSocialThreshold: {
    min: 5,
    max: 99,
    label: "Proactive social reply threshold",
  },
};

type KarmaIntegerSettingKey =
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

const KARMA_INTEGER_SPECS: Record<
  KarmaIntegerSettingKey,
  { min: number; max: number; label: string }
> = {
  karmaWarningThreshold: {
    min: 10,
    max: 80,
    label: "Karma warning threshold",
  },
  karmaCooldownThreshold: {
    min: 1,
    max: 70,
    label: "Karma cooldown threshold",
  },
  karmaCooldownMinutes: {
    min: 1,
    max: 1_440,
    label: "Karma cooldown minutes",
  },
  karmaRecoveryPerDay: {
    min: 0,
    max: 50,
    label: "Karma recovery per day",
  },
  karmaRecoveryPauseHours: {
    min: 0,
    max: 168,
    label: "Karma recovery pause hours",
  },
  karmaPenaltyMild: {
    min: 1,
    max: 50,
    label: "Mild karma penalty",
  },
  karmaPenaltyModerate: {
    min: 1,
    max: 80,
    label: "Moderate karma penalty",
  },
  karmaPenaltySevere: {
    min: 1,
    max: 100,
    label: "Severe karma penalty",
  },
  karmaFirstBlockDays: {
    min: 1,
    max: 365,
    label: "First block duration",
  },
  karmaSecondBlockDays: {
    min: 1,
    max: 365,
    label: "Second block duration",
  },
  karmaProbationScore: {
    min: 10,
    max: 100,
    label: "Karma probation score",
  },
  karmaConfidenceThreshold: {
    min: 50,
    max: 99,
    label: "Karma confidence threshold",
  },
};

const SETTING_KEY_SET = new Set<string>(SETTING_KEYS);

interface SettingRow {
  key: string;
  value_json: string;
}

function buildDefaults(input: RuntimeSettingsDefaultsInput): RuntimeSettings {
  const compactionModel =
    input.compactionModel === undefined || input.compactionModel === null
      ? null
      : input.compactionModel.trim() || null;
  return {
    model: input.model?.trim() || DEFAULT_MODEL,
    modelProvider:
      input.modelProvider === undefined || input.modelProvider === null
        ? null
        : input.modelProvider.trim() || null,
    modelProviderAllowFallbacks: true,
    modelReasoningEffort: null,
    modelServiceTier: "auto",
    compactionModel,
    compactionProvider:
      compactionModel === null ||
      input.compactionProvider === undefined ||
      input.compactionProvider === null
        ? null
        : input.compactionProvider.trim() || null,
    compactionProviderAllowFallbacks: true,
    compactionReasoningEffort: "none",
    compactionServiceTier: "auto",
    customInstructions: "",
    repliesEnabled: true,
    allowedChatIds: [],
    allowedUserIds: [],
    maxContextChars: input.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS,
    retainContextPercent: DEFAULT_RETAIN_CONTEXT_PERCENT,
    maxSummaryPercent: DEFAULT_MAX_SUMMARY_PERCENT,
    maxRecentSummaries: DEFAULT_MAX_RECENT_SUMMARIES,
    maxActiveImages: DEFAULT_MAX_ACTIVE_IMAGES,
    imageContextCharWeight: DEFAULT_IMAGE_CONTEXT_CHAR_WEIGHT,
    imagesEnabled: true,
    imageDetail: "auto",
    maxImagesPerRequest: DEFAULT_MAX_IMAGES_PER_REQUEST,
    maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
    maxTotalImageBytesPerRequest: DEFAULT_MAX_TOTAL_IMAGE_BYTES_PER_REQUEST,
    maxPhotoDimension: DEFAULT_MAX_PHOTO_DIMENSION,
    mediaGroupDebounceMs: DEFAULT_MEDIA_GROUP_DEBOUNCE_MS,
    mediaGroupMaxWaitMs: DEFAULT_MEDIA_GROUP_MAX_WAIT_MS,
    audioEnabled: true,
    transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL,
    passiveAudioLookbackCount: DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT,
    karmaEnabled: true,
    karmaModel: input.karmaModel?.trim() || DEFAULT_KARMA_MODEL,
    karmaWarningThreshold: DEFAULT_KARMA_WARNING_THRESHOLD,
    karmaCooldownThreshold: DEFAULT_KARMA_COOLDOWN_THRESHOLD,
    karmaCooldownMinutes: DEFAULT_KARMA_COOLDOWN_MINUTES,
    karmaRecoveryPerDay: DEFAULT_KARMA_RECOVERY_PER_DAY,
    karmaRecoveryPauseHours: DEFAULT_KARMA_RECOVERY_PAUSE_HOURS,
    karmaPenaltyMild: DEFAULT_KARMA_PENALTY_MILD,
    karmaPenaltyModerate: DEFAULT_KARMA_PENALTY_MODERATE,
    karmaPenaltySevere: DEFAULT_KARMA_PENALTY_SEVERE,
    karmaFirstBlockDays: DEFAULT_KARMA_FIRST_BLOCK_DAYS,
    karmaSecondBlockDays: DEFAULT_KARMA_SECOND_BLOCK_DAYS,
    karmaProbationScore: DEFAULT_KARMA_PROBATION_SCORE,
    karmaConfidenceThreshold: DEFAULT_KARMA_CONFIDENCE_THRESHOLD,
    toolsEnabled: input.toolsEnabled ?? true,
    toolsMaxSteps: DEFAULT_TOOLS_MAX_STEPS,
    toolsTimeoutMs: DEFAULT_TOOLS_TIMEOUT_MS,
    toolsMaxOutputChars: DEFAULT_TOOLS_MAX_OUTPUT_CHARS,
    toolWebSearchEnabled: true,
    toolWebSearchMaxResults: DEFAULT_TOOL_WEB_SEARCH_MAX_RESULTS,
    toolUrlFetchEnabled: true,
    toolUrlFetchAllowedDomains: [],
    toolUrlFetchBlockedDomains: [],
    toolRemindersEnabled: true,
    toolRemindersMaxPerChat: DEFAULT_TOOL_REMINDERS_MAX_PER_CHAT,
    proactiveMode: DEFAULT_PROACTIVE_MODE,
    proactiveReactEnabled: true,
    proactiveReactThreshold: DEFAULT_PROACTIVE_REACT_THRESHOLD,
    proactiveWorldEnabled: true,
    proactiveWorldThreshold: DEFAULT_PROACTIVE_WORLD_THRESHOLD,
    proactiveMemoryEnabled: true,
    proactiveMemoryThreshold: DEFAULT_PROACTIVE_MEMORY_THRESHOLD,
    proactiveSocialEnabled: true,
    proactiveSocialThreshold: DEFAULT_PROACTIVE_SOCIAL_THRESHOLD,
    proactiveLogSilent: false,
  };
}

export const DEFAULT_RUNTIME_SETTINGS: Readonly<RuntimeSettings> =
  buildDefaults({});

function cloneSettings(settings: RuntimeSettings): RuntimeSettings {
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
    return (
      a.length === b.length && a.every((value, index) => value === b[index])
    );
  }
  return a === b;
}

function validateModelSlug(value: unknown, field: string): string | null {
  if (typeof value !== "string") {
    return `${field} must be a string.`;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    return "Model ID must be between 1 and 200 characters.";
  }
  if (/\s/.test(trimmed)) {
    return "Model ID must not contain whitespace.";
  }
  return null;
}

function validateProviderSlug(value: unknown, field: string): string | null {
  if (typeof value !== "string") {
    return `${field} must be a string.`;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 120) {
    return "Provider slug must be between 1 and 120 characters.";
  }
  if (/\s/.test(trimmed)) {
    return "Provider slug must not contain whitespace.";
  }
  return null;
}

function validateIntegerRange(
  value: unknown,
  min: number,
  max: number,
  label: string,
): string | null {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return `${label} must be a whole number.`;
  }
  if (value < min || value > max) {
    return `${label} must be between ${min.toLocaleString("en-US")} and ${max.toLocaleString("en-US")}.`;
  }
  return null;
}

function validateTelegramIdList(
  rawValue: unknown,
  options: {
    nonArrayMessage: string;
    maxItemsMessage: string;
    invalidItemMessage: string;
    isValidId: (value: number) => boolean;
  },
): { values?: number[]; error?: string } {
  if (!Array.isArray(rawValue)) {
    return { error: options.nonArrayMessage };
  }
  if (rawValue.length > 500) {
    return { error: options.maxItemsMessage };
  }
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const item of rawValue) {
    if (
      typeof item !== "number" ||
      !Number.isSafeInteger(item) ||
      !options.isValidId(item)
    ) {
      return { error: options.invalidItemMessage };
    }
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return { values: unique };
}

function isValidDomainHostname(hostname: string): boolean {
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
): { values?: string[]; error?: string } {
  if (!Array.isArray(rawValue)) {
    return { error: `${label} must be a list of domain hostnames.` };
  }
  if (rawValue.length > MAX_DOMAIN_LIST_ITEMS) {
    return {
      error: `At most ${MAX_DOMAIN_LIST_ITEMS} domains are supported.`,
    };
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of rawValue) {
    if (typeof item !== "string") {
      return {
        error: `${label} entries must be domain hostnames like example.com.`,
      };
    }
    const normalized = item.trim().toLowerCase();
    if (!isValidDomainHostname(normalized)) {
      return {
        error: `Invalid domain "${item}": expected a hostname like example.com or sub.example.com.`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }
  return { values: unique };
}

export function normalizeDomainList(
  value: unknown,
  fieldName: string,
): string[] {
  const result = validateDomainList(value, fieldName);
  if (result.error !== undefined) {
    throw new SettingsValidationError(result.error, {
      [fieldName]: result.error,
    });
  }
  return result.values ?? [];
}

function validateRuntimeSettingsPatch(
  current: RuntimeSettings,
  patch: unknown,
): { next: RuntimeSettings; fieldErrors: Record<string, string> } {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new SettingsValidationError(
      "Settings payload must be a JSON object.",
      {
        _root: "Expected a JSON object.",
      },
    );
  }

  const record = patch as Record<string, unknown>;
  const fieldErrors: Record<string, string> = {};
  const next = cloneSettings(current);

  for (const [key, rawValue] of Object.entries(record)) {
    if (!SETTING_KEY_SET.has(key)) {
      fieldErrors[key] = `Unknown setting key "${key}".`;
      continue;
    }

    switch (key as RuntimeSettingKey) {
      case "model": {
        const error = validateModelSlug(rawValue, "model");
        if (error) {
          fieldErrors.model = error;
        } else {
          next.model = (rawValue as string).trim();
        }
        break;
      }

      case "modelProvider": {
        if (rawValue === null || rawValue === "") {
          next.modelProvider = null;
        } else {
          const error = validateProviderSlug(rawValue, "modelProvider");
          if (error) {
            fieldErrors.modelProvider = error;
          } else {
            next.modelProvider = (rawValue as string).trim();
          }
        }
        break;
      }

      case "modelProviderAllowFallbacks": {
        if (typeof rawValue !== "boolean") {
          fieldErrors.modelProviderAllowFallbacks = "Must be true or false.";
        } else {
          next.modelProviderAllowFallbacks = rawValue;
        }
        break;
      }

      case "modelReasoningEffort": {
        if (rawValue === null || rawValue === "") {
          next.modelReasoningEffort = null;
        } else if (
          typeof rawValue !== "string" ||
          !VALID_REASONING_EFFORTS.has(rawValue as AgentReasoningEffort)
        ) {
          fieldErrors.modelReasoningEffort =
            "Reasoning effort must be one of: none, minimal, low, medium, high, xhigh, max.";
        } else {
          next.modelReasoningEffort = rawValue as AgentReasoningEffort;
        }
        break;
      }

      case "modelServiceTier": {
        if (
          typeof rawValue !== "string" ||
          !VALID_SERVICE_TIERS.has(rawValue as AgentServiceTier)
        ) {
          fieldErrors.modelServiceTier =
            "Service tier must be one of: auto, default, flex, priority, ultrafast.";
        } else {
          next.modelServiceTier = rawValue as AgentServiceTier;
        }
        break;
      }

      case "compactionModel": {
        if (rawValue === null || rawValue === "") {
          next.compactionModel = null;
        } else {
          const error = validateModelSlug(rawValue, "compactionModel");
          if (error) {
            fieldErrors.compactionModel = error;
          } else {
            next.compactionModel = (rawValue as string).trim();
          }
        }
        break;
      }

      case "compactionProvider": {
        if (rawValue === null || rawValue === "") {
          next.compactionProvider = null;
        } else {
          const error = validateProviderSlug(rawValue, "compactionProvider");
          if (error) {
            fieldErrors.compactionProvider = error;
          } else {
            next.compactionProvider = (rawValue as string).trim();
          }
        }
        break;
      }

      case "compactionProviderAllowFallbacks": {
        if (typeof rawValue !== "boolean") {
          fieldErrors.compactionProviderAllowFallbacks =
            "Must be true or false.";
        } else {
          next.compactionProviderAllowFallbacks = rawValue;
        }
        break;
      }

      case "compactionReasoningEffort": {
        if (rawValue === null || rawValue === "") {
          next.compactionReasoningEffort = null;
        } else if (
          typeof rawValue !== "string" ||
          !VALID_REASONING_EFFORTS.has(rawValue as AgentReasoningEffort)
        ) {
          fieldErrors.compactionReasoningEffort =
            "Reasoning effort must be one of: none, minimal, low, medium, high, xhigh, max.";
        } else {
          next.compactionReasoningEffort = rawValue as AgentReasoningEffort;
        }
        break;
      }

      case "compactionServiceTier": {
        if (
          typeof rawValue !== "string" ||
          !VALID_SERVICE_TIERS.has(rawValue as AgentServiceTier)
        ) {
          fieldErrors.compactionServiceTier =
            "Service tier must be one of: auto, default, flex, priority, ultrafast.";
        } else {
          next.compactionServiceTier = rawValue as AgentServiceTier;
        }
        break;
      }

      case "customInstructions": {
        if (typeof rawValue !== "string") {
          fieldErrors.customInstructions = "Custom instructions must be text.";
        } else {
          const trimmed = rawValue.trim();
          if (trimmed.length > MAX_CUSTOM_INSTRUCTIONS_LENGTH) {
            fieldErrors.customInstructions = `Custom instructions must be at most ${MAX_CUSTOM_INSTRUCTIONS_LENGTH} characters.`;
          } else {
            next.customInstructions = trimmed;
          }
        }
        break;
      }

      case "repliesEnabled": {
        if (typeof rawValue !== "boolean") {
          fieldErrors.repliesEnabled = "Must be true or false.";
        } else {
          next.repliesEnabled = rawValue;
        }
        break;
      }

      case "allowedChatIds": {
        const result = validateTelegramIdList(rawValue, {
          nonArrayMessage: "Allowed chats must be a list of chat IDs.",
          maxItemsMessage: "At most 500 allowed chat IDs are supported.",
          invalidItemMessage:
            "Telegram group chat IDs must be negative integers (e.g. -1001234567890).",
          isValidId: (item) => item < 0,
        });
        if (result.error) {
          fieldErrors.allowedChatIds = result.error;
        } else if (result.values) {
          next.allowedChatIds = result.values;
        }
        break;
      }

      case "allowedUserIds": {
        const result = validateTelegramIdList(rawValue, {
          nonArrayMessage: "Allowed users must be a list of user IDs.",
          maxItemsMessage: "At most 500 allowed user IDs are supported.",
          invalidItemMessage:
            "Telegram user IDs must be positive integers (e.g. 123456789).",
          isValidId: (item) => item > 0,
        });
        if (result.error) {
          fieldErrors.allowedUserIds = result.error;
        } else if (result.values) {
          next.allowedUserIds = result.values;
        }
        break;
      }

      case "maxContextChars": {
        const error = validateIntegerRange(
          rawValue,
          4_000,
          1_000_000,
          "Max context budget",
        );
        if (error) {
          fieldErrors.maxContextChars = error;
        } else {
          next.maxContextChars = rawValue as number;
        }
        break;
      }

      case "retainContextPercent": {
        const error = validateIntegerRange(
          rawValue,
          15,
          80,
          "Verbatim retention percentage",
        );
        if (error) {
          fieldErrors.retainContextPercent = error;
        } else {
          next.retainContextPercent = rawValue as number;
        }
        break;
      }

      case "maxSummaryPercent": {
        const error = validateIntegerRange(
          rawValue,
          0,
          50,
          "Summary budget percentage",
        );
        if (error) {
          fieldErrors.maxSummaryPercent = error;
        } else {
          next.maxSummaryPercent = rawValue as number;
        }
        break;
      }

      case "maxRecentSummaries": {
        const error = validateIntegerRange(
          rawValue,
          1,
          12,
          "Max recent episodes",
        );
        if (error) {
          fieldErrors.maxRecentSummaries = error;
        } else {
          next.maxRecentSummaries = rawValue as number;
        }
        break;
      }

      case "maxActiveImages": {
        const error = validateIntegerRange(
          rawValue,
          1,
          30,
          "Max active images",
        );
        if (error) {
          fieldErrors.maxActiveImages = error;
        } else {
          next.maxActiveImages = rawValue as number;
        }
        break;
      }

      case "imageContextCharWeight": {
        const error = validateIntegerRange(
          rawValue,
          0,
          20_000,
          "Image context weight",
        );
        if (error) {
          fieldErrors.imageContextCharWeight = error;
        } else {
          next.imageContextCharWeight = rawValue as number;
        }
        break;
      }

      case "imagesEnabled": {
        if (typeof rawValue !== "boolean") {
          fieldErrors.imagesEnabled = "Must be true or false.";
        } else {
          next.imagesEnabled = rawValue;
        }
        break;
      }

      case "imageDetail": {
        if (
          typeof rawValue !== "string" ||
          !VALID_IMAGE_DETAILS.has(rawValue as AgentImageDetail)
        ) {
          fieldErrors.imageDetail =
            "Image detail must be one of: auto, low, high, original.";
        } else {
          next.imageDetail = rawValue as AgentImageDetail;
        }
        break;
      }

      case "maxImagesPerRequest": {
        const error = validateIntegerRange(
          rawValue,
          1,
          20,
          "Max images per request",
        );
        if (error) {
          fieldErrors.maxImagesPerRequest = error;
        } else {
          next.maxImagesPerRequest = rawValue as number;
        }
        break;
      }

      case "maxImageBytes": {
        const error = validateIntegerRange(
          rawValue,
          262_144,
          20_971_520,
          "Max single image size",
        );
        if (error) {
          fieldErrors.maxImageBytes = error;
        } else {
          next.maxImageBytes = rawValue as number;
        }
        break;
      }

      case "maxTotalImageBytesPerRequest": {
        const error = validateIntegerRange(
          rawValue,
          262_144,
          52_428_800,
          "Max total image payload",
        );
        if (error) {
          fieldErrors.maxTotalImageBytesPerRequest = error;
        } else {
          next.maxTotalImageBytesPerRequest = rawValue as number;
        }
        break;
      }

      case "maxPhotoDimension": {
        const error = validateIntegerRange(
          rawValue,
          320,
          4_096,
          "Max photo dimension",
        );
        if (error) {
          fieldErrors.maxPhotoDimension = error;
        } else {
          next.maxPhotoDimension = rawValue as number;
        }
        break;
      }

      case "mediaGroupDebounceMs": {
        const error = validateIntegerRange(
          rawValue,
          100,
          5_000,
          "Album debounce delay",
        );
        if (error) {
          fieldErrors.mediaGroupDebounceMs = error;
        } else {
          next.mediaGroupDebounceMs = rawValue as number;
        }
        break;
      }

      case "mediaGroupMaxWaitMs": {
        const error = validateIntegerRange(
          rawValue,
          500,
          15_000,
          "Album max wait time",
        );
        if (error) {
          fieldErrors.mediaGroupMaxWaitMs = error;
        } else {
          next.mediaGroupMaxWaitMs = rawValue as number;
        }
        break;
      }

      case "audioEnabled": {
        if (typeof rawValue !== "boolean") {
          fieldErrors.audioEnabled = "Must be true or false.";
        } else {
          next.audioEnabled = rawValue;
        }
        break;
      }

      case "transcriptionModel": {
        const error = validateModelSlug(rawValue, "transcriptionModel");
        if (error) {
          fieldErrors.transcriptionModel = error;
        } else {
          next.transcriptionModel = (rawValue as string).trim();
        }
        break;
      }

      case "passiveAudioLookbackCount": {
        const error = validateIntegerRange(
          rawValue,
          0,
          5,
          "Passive voice lookback",
        );
        if (error) {
          fieldErrors.passiveAudioLookbackCount = error;
        } else {
          next.passiveAudioLookbackCount = rawValue as number;
        }
        break;
      }

      case "karmaEnabled": {
        if (typeof rawValue !== "boolean") {
          fieldErrors.karmaEnabled = "Must be true or false.";
        } else {
          next.karmaEnabled = rawValue;
        }
        break;
      }

      case "karmaModel": {
        const error = validateModelSlug(rawValue, "karmaModel");
        if (error) {
          fieldErrors.karmaModel = error;
        } else {
          next.karmaModel = (rawValue as string).trim();
        }
        break;
      }

      case "karmaWarningThreshold":
      case "karmaCooldownThreshold":
      case "karmaCooldownMinutes":
      case "karmaRecoveryPerDay":
      case "karmaRecoveryPauseHours":
      case "karmaPenaltyMild":
      case "karmaPenaltyModerate":
      case "karmaPenaltySevere":
      case "karmaFirstBlockDays":
      case "karmaSecondBlockDays":
      case "karmaProbationScore":
      case "karmaConfidenceThreshold": {
        const typedKey = key as KarmaIntegerSettingKey;
        const spec = KARMA_INTEGER_SPECS[typedKey];
        const error = validateIntegerRange(
          rawValue,
          spec.min,
          spec.max,
          spec.label,
        );
        if (error) {
          fieldErrors[typedKey] = error;
        } else {
          next[typedKey] = rawValue as number;
        }
        break;
      }

      case "toolsEnabled":
      case "toolWebSearchEnabled":
      case "toolUrlFetchEnabled":
      case "toolRemindersEnabled": {
        const typedKey = key as ToolBooleanSettingKey;
        if (typeof rawValue !== "boolean") {
          fieldErrors[typedKey] = "Must be true or false.";
        } else {
          next[typedKey] = rawValue;
        }
        break;
      }

      case "toolsMaxSteps":
      case "toolsTimeoutMs":
      case "toolsMaxOutputChars":
      case "toolWebSearchMaxResults":
      case "toolRemindersMaxPerChat": {
        const typedKey = key as ToolIntegerSettingKey;
        const spec = TOOL_INTEGER_SPECS[typedKey];
        const error = validateIntegerRange(
          rawValue,
          spec.min,
          spec.max,
          spec.label,
        );
        if (error) {
          fieldErrors[typedKey] = error;
        } else {
          next[typedKey] = rawValue as number;
        }
        break;
      }

      case "toolUrlFetchAllowedDomains": {
        const result = validateDomainList(rawValue, "Allowed domains");
        if (result.error) {
          fieldErrors.toolUrlFetchAllowedDomains = result.error;
        } else if (result.values) {
          next.toolUrlFetchAllowedDomains = result.values;
        }
        break;
      }

      case "toolUrlFetchBlockedDomains": {
        const result = validateDomainList(rawValue, "Blocked domains");
        if (result.error) {
          fieldErrors.toolUrlFetchBlockedDomains = result.error;
        } else if (result.values) {
          next.toolUrlFetchBlockedDomains = result.values;
        }
        break;
      }

      case "proactiveMode": {
        if (
          typeof rawValue !== "string" ||
          !VALID_PROACTIVE_MODES.has(rawValue as ProactiveMode)
        ) {
          fieldErrors.proactiveMode =
            "Proactive mode must be one of: off, shadow.";
        } else {
          next.proactiveMode = rawValue as ProactiveMode;
        }
        break;
      }

      case "proactiveReactEnabled":
      case "proactiveWorldEnabled":
      case "proactiveMemoryEnabled":
      case "proactiveSocialEnabled":
      case "proactiveLogSilent": {
        const typedKey = key as ProactiveBooleanSettingKey;
        if (typeof rawValue !== "boolean") {
          fieldErrors[typedKey] = "Must be true or false.";
        } else {
          next[typedKey] = rawValue;
        }
        break;
      }

      case "proactiveReactThreshold":
      case "proactiveWorldThreshold":
      case "proactiveMemoryThreshold":
      case "proactiveSocialThreshold": {
        const typedKey = key as ProactiveIntegerSettingKey;
        const spec = PROACTIVE_INTEGER_SPECS[typedKey];
        const error = validateIntegerRange(
          rawValue,
          spec.min,
          spec.max,
          spec.label,
        );
        if (error) {
          fieldErrors[typedKey] = error;
        } else {
          next[typedKey] = rawValue as number;
        }
        break;
      }
    }
  }

  // Cross-field invariants
  if (
    !fieldErrors.retainContextPercent &&
    !fieldErrors.maxSummaryPercent &&
    next.retainContextPercent + next.maxSummaryPercent > 90
  ) {
    fieldErrors.maxSummaryPercent =
      "Retention % + Summary % must not exceed 90% to leave headroom before compaction.";
  }

  if (
    !fieldErrors.maxImageBytes &&
    !fieldErrors.maxTotalImageBytesPerRequest &&
    next.maxTotalImageBytesPerRequest < next.maxImageBytes
  ) {
    fieldErrors.maxTotalImageBytesPerRequest =
      "Total image payload limit must be at least the single image limit.";
  }

  if (
    !fieldErrors.mediaGroupDebounceMs &&
    !fieldErrors.mediaGroupMaxWaitMs &&
    next.mediaGroupMaxWaitMs < next.mediaGroupDebounceMs
  ) {
    fieldErrors.mediaGroupMaxWaitMs =
      "Max album wait time must be at least the debounce delay.";
  }

  if (
    !fieldErrors.karmaCooldownThreshold &&
    !fieldErrors.karmaWarningThreshold &&
    next.karmaCooldownThreshold >= next.karmaWarningThreshold
  ) {
    fieldErrors.karmaCooldownThreshold =
      "Cooldown threshold must be lower than warning threshold.";
  }

  if (
    !fieldErrors.karmaPenaltyModerate &&
    !fieldErrors.karmaPenaltyMild &&
    next.karmaPenaltyModerate < next.karmaPenaltyMild
  ) {
    fieldErrors.karmaPenaltyModerate =
      "Moderate penalty must be greater than or equal to mild penalty.";
  }

  if (
    !fieldErrors.karmaPenaltySevere &&
    !fieldErrors.karmaPenaltyModerate &&
    next.karmaPenaltySevere < next.karmaPenaltyModerate
  ) {
    fieldErrors.karmaPenaltySevere =
      "Severe penalty must be greater than or equal to moderate penalty.";
  }

  if (
    !fieldErrors.karmaSecondBlockDays &&
    !fieldErrors.karmaFirstBlockDays &&
    next.karmaSecondBlockDays < next.karmaFirstBlockDays
  ) {
    fieldErrors.karmaSecondBlockDays =
      "Second block duration must be greater than or equal to first block duration.";
  }

  return { next, fieldErrors };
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
        value_json TEXT NOT NULL,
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

    this.current = cloneSettings(this.defaults);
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
      let merged = cloneSettings(this.defaults);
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
    return cloneSettings(this.defaults);
  }

  getSnapshot(): RuntimeSettingsSnapshot {
    return {
      settings: cloneSettings(this.current),
      defaults: cloneSettings(this.defaults),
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
    this.db.transaction(() => {
      for (const key of SETTING_KEYS) {
        const nextVal = next[key];
        const defaultVal = this.defaults[key];
        if (valuesEqual(nextVal, defaultVal)) {
          this.deleteStmt.run(key);
        } else {
          this.upsertStmt.run(key, JSON.stringify(nextVal), now);
        }
      }
    })();

    this.current = next;
    this.recomputeOverriddenKeys();
    return this.getSnapshot();
  }

  reset(keys?: readonly string[]): RuntimeSettingsSnapshot {
    if (keys === undefined || keys.length === 0) {
      this.db.transaction(() => {
        this.deleteAllStmt.run();
      })();
      this.current = cloneSettings(this.defaults);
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
      const defaultVal = this.defaults[typedKey];
      patch[typedKey] = Array.isArray(defaultVal)
        ? [...defaultVal]
        : defaultVal;
    }

    return this.update(patch);
  }
}
