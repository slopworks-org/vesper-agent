import type { ChatUserAccessRule } from "../access-control.ts";
import type {
  AgentImageDetail,
  AgentReasoningEffort,
  AgentServiceTier,
} from "../agent.ts";
import type { ProactiveMode } from "../proactive-trigger.ts";

export const DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT = 2;
const DEFAULT_TRIGGER_ALIASES: readonly string[] = [
  "веспер",
  "весп",
  "vesper",
  "vesp",
];
export const MAX_TRIGGER_ALIASES = 50;
const TRIGGER_ALIAS_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{1,31}$/u;
const MAX_CUSTOM_INSTRUCTIONS_LENGTH = 4_000;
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
  guestModeEnabled: boolean;
  triggerAliases: string[];
  allowedChatIds: number[];
  allowedUserIds: number[];
  chatAccessRules: Record<string, ChatUserAccessRule>;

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
  proactiveReactCooldownMinutes: number;
  proactiveReplyCooldownMinutes: number;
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

const VALID_PROACTIVE_MODES = new Set<ProactiveMode>(["off", "shadow", "live"]);

type SettingSpec<T = unknown> =
  | { kind: "boolean"; default: boolean }
  | {
      kind: "int";
      min: number;
      max: number;
      label: string;
      default: number;
      clientRange?: string | undefined;
    }
  | {
      kind: "modelSlug";
      nullable: boolean;
      default: string | null;
      clientError?: string | undefined;
    }
  | { kind: "providerSlug"; nullable: boolean; default: string | null }
  | { kind: "text"; maxLength: number; default: string }
  | {
      kind: "enum";
      values: ReadonlySet<string>;
      nullable: boolean;
      error: string;
      clientError?: string | undefined;
      default: T;
    }
  | {
      kind: "idList";
      sign: "negative" | "positive";
      default: readonly number[];
    }
  | {
      kind: "chatAccessRuleMap";
      default: Readonly<Record<string, ChatUserAccessRule>>;
    }
  | { kind: "aliasList"; default: readonly string[] }
  | { kind: "domainList"; label: string; default: readonly string[] };

const bool = (def = true): SettingSpec<boolean> => ({
  kind: "boolean",
  default: def,
});
const int = (
  def: number,
  min: number,
  max: number,
  label: string,
  clientRange?: string,
): SettingSpec<number> => ({
  kind: "int",
  min,
  max,
  label,
  default: def,
  clientRange,
});
const modelSlug = <T extends string | null>(
  def: T,
  nullable = false,
  clientError?: string,
): SettingSpec<T> => ({
  kind: "modelSlug",
  nullable,
  default: def,
  clientError,
});
const providerSlug = (): SettingSpec<string | null> => ({
  kind: "providerSlug",
  nullable: true,
  default: null,
});
const enumSpec = <T>(
  def: T,
  values: ReadonlySet<string>,
  error: string,
  nullable = false,
  clientError?: string,
): SettingSpec<T> => ({
  kind: "enum",
  values,
  nullable,
  error,
  clientError,
  default: def,
});

const EFFORT_ERR =
  "Reasoning effort must be one of: none, minimal, low, medium, high, xhigh, max.";
const TIER_ERR =
  "Service tier must be one of: auto, default, flex, priority, ultrafast.";

const SETTING_SPECS: {
  [K in RuntimeSettingKey]: SettingSpec<RuntimeSettings[K]>;
} = {
  model: modelSlug("deepseek/deepseek-v4.1-flash"),
  modelProvider: providerSlug(),
  modelProviderAllowFallbacks: bool(),
  modelReasoningEffort: enumSpec(
    null,
    VALID_REASONING_EFFORTS,
    EFFORT_ERR,
    true,
    "Select a valid reasoning effort level.",
  ),
  modelServiceTier: enumSpec(
    "auto",
    VALID_SERVICE_TIERS,
    TIER_ERR,
    false,
    "Select a valid service tier.",
  ),
  compactionModel: modelSlug(
    null,
    true,
    "Enter a valid compaction model ID without spaces.",
  ),
  compactionProvider: providerSlug(),
  compactionProviderAllowFallbacks: bool(),
  compactionReasoningEffort: enumSpec(
    "none",
    VALID_REASONING_EFFORTS,
    EFFORT_ERR,
    true,
    "Select a valid reasoning effort level.",
  ),
  compactionServiceTier: enumSpec(
    "auto",
    VALID_SERVICE_TIERS,
    TIER_ERR,
    false,
    "Select a valid service tier.",
  ),
  customInstructions: {
    kind: "text",
    maxLength: MAX_CUSTOM_INSTRUCTIONS_LENGTH,
    default: "",
  },
  repliesEnabled: bool(),
  guestModeEnabled: bool(false),
  triggerAliases: { kind: "aliasList", default: DEFAULT_TRIGGER_ALIASES },
  allowedChatIds: { kind: "idList", sign: "negative", default: [] },
  allowedUserIds: { kind: "idList", sign: "positive", default: [] },
  chatAccessRules: { kind: "chatAccessRuleMap", default: {} },
  maxContextChars: int(
    120_000,
    4_000,
    1_000_000,
    "Max context budget",
    "4,000 and 1,000,000 chars",
  ),
  retainContextPercent: int(
    50,
    15,
    80,
    "Verbatim retention percentage",
    "15% and 80%",
  ),
  maxSummaryPercent: int(25, 0, 50, "Summary budget percentage", "0% and 50%"),
  maxRecentSummaries: int(4, 1, 12, "Max recent episodes", "1 and 12"),
  maxActiveImages: int(6, 1, 30, "Max active images", "1 and 30"),
  imageContextCharWeight: int(
    4_000,
    0,
    20_000,
    "Image context weight",
    "0 and 20,000",
  ),
  imagesEnabled: bool(),
  imageDetail: enumSpec(
    "auto",
    VALID_IMAGE_DETAILS,
    "Image detail must be one of: auto, low, high, original.",
  ),
  maxImagesPerRequest: int(6, 1, 20, "Max images per request", "1 and 20"),
  maxImageBytes: int(
    5 * 1024 * 1024,
    262_144,
    20_971_520,
    "Max single image size",
    "0.25 MB and 20 MB",
  ),
  maxTotalImageBytesPerRequest: int(
    8 * 1024 * 1024,
    262_144,
    52_428_800,
    "Max total image payload",
    "0.25 MB and 50 MB",
  ),
  maxPhotoDimension: int(
    1024,
    320,
    4_096,
    "Max photo dimension",
    "320 px and 4,096 px",
  ),
  mediaGroupDebounceMs: int(
    600,
    100,
    5_000,
    "Album debounce delay",
    "100 ms and 5,000 ms",
  ),
  mediaGroupMaxWaitMs: int(
    2_500,
    500,
    15_000,
    "Album max wait time",
    "500 ms and 15,000 ms",
  ),
  audioEnabled: bool(),
  transcriptionModel: modelSlug("google/gemini-3.1-flash-lite"),
  passiveAudioLookbackCount: int(
    DEFAULT_PASSIVE_AUDIO_LOOKBACK_COUNT,
    0,
    5,
    "Passive voice lookback",
    "0 and 5",
  ),
  karmaEnabled: bool(),
  karmaModel: modelSlug("google/gemini-decision-2"),
  karmaWarningThreshold: int(35, 10, 80, "Karma warning threshold"),
  karmaCooldownThreshold: int(15, 1, 70, "Karma cooldown threshold"),
  karmaCooldownMinutes: int(15, 1, 1_440, "Karma cooldown minutes"),
  karmaRecoveryPerDay: int(2, 0, 50, "Karma recovery per day"),
  karmaRecoveryPauseHours: int(24, 0, 168, "Karma recovery pause hours"),
  karmaPenaltyMild: int(10, 1, 50, "Mild karma penalty"),
  karmaPenaltyModerate: int(18, 1, 80, "Moderate karma penalty"),
  karmaPenaltySevere: int(35, 1, 100, "Severe karma penalty"),
  karmaFirstBlockDays: int(7, 1, 365, "First block duration"),
  karmaSecondBlockDays: int(30, 1, 365, "Second block duration"),
  karmaProbationScore: int(40, 10, 100, "Karma probation score"),
  karmaConfidenceThreshold: int(75, 50, 99, "Karma confidence threshold"),
  toolsEnabled: bool(),
  toolsMaxSteps: int(5, 1, 12, "Max tool steps"),
  toolsTimeoutMs: int(15_000, 3_000, 60_000, "Tool timeout"),
  toolsMaxOutputChars: int(8_000, 1_000, 32_000, "Max tool output characters"),
  toolWebSearchEnabled: bool(),
  toolWebSearchMaxResults: int(5, 1, 10, "Max web search results"),
  toolUrlFetchEnabled: bool(),
  toolUrlFetchAllowedDomains: {
    kind: "domainList",
    label: "Allowed domains",
    default: [],
  },
  toolUrlFetchBlockedDomains: {
    kind: "domainList",
    label: "Blocked domains",
    default: [],
  },
  toolRemindersEnabled: bool(),
  toolRemindersMaxPerChat: int(10, 1, 100, "Max reminders per chat"),
  proactiveMode: enumSpec(
    "off",
    VALID_PROACTIVE_MODES,
    "Proactive mode must be one of: off, shadow, live.",
  ),
  proactiveReactEnabled: bool(),
  proactiveReactThreshold: int(28, 5, 99, "Proactive react threshold"),
  proactiveWorldEnabled: bool(),
  proactiveWorldThreshold: int(62, 5, 99, "Proactive world reply threshold"),
  proactiveMemoryEnabled: bool(),
  proactiveMemoryThreshold: int(38, 5, 99, "Proactive memory reply threshold"),
  proactiveSocialEnabled: bool(),
  proactiveSocialThreshold: int(45, 5, 99, "Proactive social reply threshold"),
  proactiveReactCooldownMinutes: int(15, 0, 1_440, "Proactive react cooldown"),
  proactiveReplyCooldownMinutes: int(30, 0, 1_440, "Proactive reply cooldown"),
  proactiveLogSilent: bool(false),
};

export const SETTING_KEYS = Object.keys(SETTING_SPECS) as RuntimeSettingKey[];
export const SETTING_KEY_SET = new Set<string>(SETTING_KEYS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneChatAccessRule(rule: ChatUserAccessRule): ChatUserAccessRule {
  if (rule.mode === "allowlist") {
    return { mode: "allowlist", userIds: [...rule.userIds] };
  }
  return { mode: rule.mode };
}

function cloneChatAccessRules(
  map: Readonly<Record<string, ChatUserAccessRule>>,
): Record<string, ChatUserAccessRule> {
  const copy: Record<string, ChatUserAccessRule> = {};
  for (const [chatId, rule] of Object.entries(map)) {
    copy[chatId] = cloneChatAccessRule(rule);
  }
  return copy;
}

export function cloneSettingValue<K extends RuntimeSettingKey>(
  value: RuntimeSettings[K],
): RuntimeSettings[K] {
  if (Array.isArray(value)) {
    return [...value] as RuntimeSettings[K];
  }
  if (isPlainObject(value)) {
    return cloneChatAccessRules(
      value as Readonly<Record<string, ChatUserAccessRule>>,
    ) as RuntimeSettings[K];
  }
  return value;
}

const BASE_DEFAULTS = Object.fromEntries(
  SETTING_KEYS.map((key) => {
    const val = SETTING_SPECS[key].default;
    return [key, cloneSettingValue(val as RuntimeSettings[typeof key])];
  }),
) as unknown as RuntimeSettings;

export function cloneRuntimeSettings(
  settings: RuntimeSettings,
): RuntimeSettings {
  return {
    ...settings,
    triggerAliases: [...settings.triggerAliases],
    allowedChatIds: [...settings.allowedChatIds],
    allowedUserIds: [...settings.allowedUserIds],
    chatAccessRules: cloneChatAccessRules(settings.chatAccessRules),
    toolUrlFetchAllowedDomains: [...settings.toolUrlFetchAllowedDomains],
    toolUrlFetchBlockedDomains: [...settings.toolUrlFetchBlockedDomains],
  };
}

export function buildRuntimeSettingsDefaults(
  input: RuntimeSettingsDefaultsInput = {},
): RuntimeSettings {
  const base = cloneRuntimeSettings(BASE_DEFAULTS);
  const compactionModel = input.compactionModel?.trim() || null;

  base.model = input.model?.trim() || base.model;
  base.modelProvider = input.modelProvider?.trim() || null;
  base.compactionModel = compactionModel;
  base.compactionProvider =
    compactionModel === null ? null : input.compactionProvider?.trim() || null;
  if (input.maxContextChars !== undefined) {
    base.maxContextChars = input.maxContextChars;
  }
  base.karmaModel = input.karmaModel?.trim() || base.karmaModel;
  if (input.toolsEnabled !== undefined) {
    base.toolsEnabled = input.toolsEnabled;
  }
  return base;
}

export const DEFAULT_RUNTIME_SETTINGS: Readonly<RuntimeSettings> =
  buildRuntimeSettingsDefaults({});

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => valuesEqual(v, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aEntries = Object.entries(a);
    if (aEntries.length !== Object.keys(b).length) {
      return false;
    }
    return aEntries.every(
      ([key, val]) => Object.hasOwn(b, key) && valuesEqual(val, b[key]),
    );
  }
  return false;
}

export function normalizeTriggerAlias(raw: string): string {
  return raw.normalize("NFC").trim().toLowerCase();
}

export function isValidTriggerAlias(alias: string): boolean {
  return TRIGGER_ALIAS_PATTERN.test(alias);
}

function validateTriggerAliasList(rawValue: unknown): {
  values?: string[];
  error?: string;
} {
  if (!Array.isArray(rawValue)) {
    return { error: "Trigger aliases must be a list of words." };
  }
  if (rawValue.length > MAX_TRIGGER_ALIASES) {
    return {
      error: `At most ${MAX_TRIGGER_ALIASES} trigger aliases are supported.`,
    };
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of rawValue) {
    if (typeof item !== "string") {
      return {
        error:
          "Trigger aliases must be single words (2–32 letters, digits, _ or -).",
      };
    }
    const normalized = normalizeTriggerAlias(item);
    if (!isValidTriggerAlias(normalized)) {
      return {
        error: `Invalid alias "${item}": enter a single word (2–32 letters, digits, _ or -).`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }
  return { values: unique };
}

export function isValidDomainHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_DOMAIN_LENGTH)
    return false;
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_PATTERN.test(label)) return false;
  }
  const tld = labels.at(-1);
  return Boolean(tld && /[a-z]/.test(tld));
}

function validateDomainList(
  rawValue: unknown,
  label: string,
): { values?: string[]; error?: string } {
  if (!Array.isArray(rawValue)) {
    return { error: `${label} must be a list of domain hostnames.` };
  }
  if (rawValue.length > MAX_DOMAIN_LIST_ITEMS) {
    return { error: `At most ${MAX_DOMAIN_LIST_ITEMS} domains are supported.` };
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

function validateTelegramIdList(
  rawValue: unknown,
  sign: "negative" | "positive",
): { values?: number[]; error?: string } {
  const isNeg = sign === "negative";
  if (!Array.isArray(rawValue)) {
    return {
      error: isNeg
        ? "Allowed chats must be a list of chat IDs."
        : "Allowed users must be a list of user IDs.",
    };
  }
  if (rawValue.length > 500) {
    return {
      error: isNeg
        ? "At most 500 allowed chat IDs are supported."
        : "At most 500 allowed user IDs are supported.",
    };
  }
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const item of rawValue) {
    if (
      typeof item !== "number" ||
      !Number.isSafeInteger(item) ||
      (isNeg ? item >= 0 : item <= 0)
    ) {
      return {
        error: isNeg
          ? "Telegram group chat IDs must be negative integers (e.g. -1001234567890)."
          : "Telegram user IDs must be positive integers (e.g. 123456789).",
      };
    }
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return { values: unique };
}

const CANONICAL_NEGATIVE_CHAT_ID_KEY_PATTERN = /^-[1-9]\d*$/;

function validateChatAccessRuleMap(rawValue: unknown): {
  values?: Record<string, ChatUserAccessRule>;
  error?: string;
} {
  if (!isPlainObject(rawValue)) {
    return {
      error:
        "Per-group access rules must be a JSON object mapping group IDs to access rules.",
    };
  }
  const entries = Object.entries(rawValue);
  if (entries.length > 500) {
    return {
      error: "At most 500 per-group access rules are supported.",
    };
  }
  const normalized: Record<string, ChatUserAccessRule> = {};
  for (const [rawKey, rawRule] of entries) {
    if (!CANONICAL_NEGATIVE_CHAT_ID_KEY_PATTERN.test(rawKey)) {
      return {
        error:
          "Per-group access rule keys must be canonical negative Telegram group chat IDs (e.g. -1001234567890).",
      };
    }
    const chatId = Number(rawKey);
    if (!Number.isSafeInteger(chatId) || chatId >= 0) {
      return {
        error:
          "Per-group access rule keys must be canonical negative Telegram group chat IDs (e.g. -1001234567890).",
      };
    }
    if (!isPlainObject(rawRule)) {
      return {
        error: "Each per-group access rule must be a JSON object.",
      };
    }
    const ruleKeys = Object.keys(rawRule);
    const mode = rawRule.mode;
    if (mode === "all") {
      if (!ruleKeys.every((k) => k === "mode")) {
        return {
          error:
            'Per-group "all" access rule must only include the mode field.',
        };
      }
      normalized[rawKey] = { mode: "all" };
      continue;
    }
    if (mode === "global") {
      if (!ruleKeys.every((k) => k === "mode")) {
        return {
          error:
            'Per-group "global" access rule must only include the mode field.',
        };
      }
      continue;
    }
    if (mode === "allowlist") {
      if (!ruleKeys.every((k) => k === "mode" || k === "userIds")) {
        return {
          error:
            'Per-group "allowlist" access rule must only include mode and userIds fields.',
        };
      }
      const listResult = validateTelegramIdList(rawRule.userIds, "positive");
      if (listResult.error !== undefined) {
        return { error: listResult.error };
      }
      const users = listResult.values ?? [];
      if (users.length > 0) {
        normalized[rawKey] = { mode: "allowlist", userIds: users };
      }
      continue;
    }
    return {
      error: "Per-group access mode must be one of: all, global, allowlist.",
    };
  }
  return { values: normalized };
}

function validateSlug(
  rawValue: unknown,
  field: string,
  maxLength: number,
  kindLabel: string,
  clientError?: string,
): { value?: string; error?: string } {
  if (typeof rawValue !== "string") {
    return { error: clientError ?? `${field} must be a string.` };
  }
  const trimmed = rawValue.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return {
      error:
        clientError ??
        `${kindLabel} must be between 1 and ${maxLength} characters.`,
    };
  }
  if (/\s/.test(trimmed)) {
    return {
      error: clientError ?? `${kindLabel} must not contain whitespace.`,
    };
  }
  return { value: trimmed };
}

const CROSS_FIELD_RULES: ReadonlyArray<{
  target: RuntimeSettingKey;
  dependsOn: RuntimeSettingKey;
  fails: (s: RuntimeSettings) => boolean;
  serverError: string;
  clientError?: string;
}> = [
  {
    target: "maxSummaryPercent",
    dependsOn: "retainContextPercent",
    fails: (s) => s.retainContextPercent + s.maxSummaryPercent > 90,
    serverError:
      "Retention % + Summary % must not exceed 90% to leave headroom before compaction.",
    clientError: "Retention % + Summary % cannot exceed 90%.",
  },
  {
    target: "maxTotalImageBytesPerRequest",
    dependsOn: "maxImageBytes",
    fails: (s) => s.maxTotalImageBytesPerRequest < s.maxImageBytes,
    serverError:
      "Total image payload limit must be at least the single image limit.",
    clientError: "Total payload limit must be at least the single image limit.",
  },
  {
    target: "mediaGroupMaxWaitMs",
    dependsOn: "mediaGroupDebounceMs",
    fails: (s) => s.mediaGroupMaxWaitMs < s.mediaGroupDebounceMs,
    serverError: "Max album wait time must be at least the debounce delay.",
    clientError: "Max wait time must be at least the debounce delay.",
  },
  {
    target: "karmaCooldownThreshold",
    dependsOn: "karmaWarningThreshold",
    fails: (s) => s.karmaCooldownThreshold >= s.karmaWarningThreshold,
    serverError: "Cooldown threshold must be lower than warning threshold.",
  },
  {
    target: "karmaPenaltyModerate",
    dependsOn: "karmaPenaltyMild",
    fails: (s) => s.karmaPenaltyModerate < s.karmaPenaltyMild,
    serverError:
      "Moderate penalty must be greater than or equal to mild penalty.",
  },
  {
    target: "karmaPenaltySevere",
    dependsOn: "karmaPenaltyModerate",
    fails: (s) => s.karmaPenaltySevere < s.karmaPenaltyModerate,
    serverError:
      "Severe penalty must be greater than or equal to moderate penalty.",
  },
  {
    target: "karmaSecondBlockDays",
    dependsOn: "karmaFirstBlockDays",
    fails: (s) => s.karmaSecondBlockDays < s.karmaFirstBlockDays,
    serverError:
      "Second block duration must be greater than or equal to first block duration.",
  },
];

export function validateRuntimeSettingsPatch(
  current: RuntimeSettings,
  patch: unknown,
  options?: { clientMessages?: boolean; allowEmptyAsNull?: boolean },
): { next: RuntimeSettings; fieldErrors: Record<string, string> } {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new SettingsValidationError(
      "Settings payload must be a JSON object.",
      {
        _root: "Expected a JSON object.",
      },
    );
  }

  const clientMessages = options?.clientMessages ?? false;
  const allowEmptyAsNull = options?.allowEmptyAsNull ?? !clientMessages;
  const fieldErrors: Record<string, string> = {};
  const next = cloneRuntimeSettings(current);
  const nextRecord = next as unknown as Record<string, unknown>;

  for (const [key, rawValue] of Object.entries(
    patch as Record<string, unknown>,
  )) {
    if (!SETTING_KEY_SET.has(key)) {
      fieldErrors[key] = `Unknown setting key "${key}".`;
      continue;
    }

    const typedKey = key as RuntimeSettingKey;
    const spec = SETTING_SPECS[typedKey];

    switch (spec.kind) {
      case "boolean":
        if (typeof rawValue !== "boolean") {
          fieldErrors[typedKey] = "Must be true or false.";
        } else {
          nextRecord[typedKey] = rawValue;
        }
        break;

      case "int":
        if (typeof rawValue !== "number" || !Number.isInteger(rawValue)) {
          fieldErrors[typedKey] =
            clientMessages && spec.clientRange
              ? `Must be between ${spec.clientRange}.`
              : `${spec.label} must be a whole number.`;
        } else if (rawValue < spec.min || rawValue > spec.max) {
          fieldErrors[typedKey] =
            clientMessages && spec.clientRange
              ? `Must be between ${spec.clientRange}.`
              : `${spec.label} must be between ${spec.min.toLocaleString("en-US")} and ${spec.max.toLocaleString("en-US")}.`;
        } else {
          nextRecord[typedKey] = rawValue;
        }
        break;

      case "modelSlug":
      case "providerSlug": {
        if (
          spec.nullable &&
          (rawValue === null || (allowEmptyAsNull && rawValue === ""))
        ) {
          nextRecord[typedKey] = null;
        } else {
          const isModel = spec.kind === "modelSlug";
          const res = validateSlug(
            rawValue,
            typedKey,
            isModel ? 200 : 120,
            isModel ? "Model ID" : "Provider slug",
            clientMessages
              ? isModel
                ? (spec.clientError ??
                  "Enter a valid OpenRouter model ID without spaces.")
                : "Enter a valid provider slug without spaces."
              : undefined,
          );
          if (res.error) fieldErrors[typedKey] = res.error;
          else nextRecord[typedKey] = res.value;
        }
        break;
      }

      case "text":
        if (typeof rawValue !== "string") {
          fieldErrors[typedKey] = "Custom instructions must be text.";
        } else {
          const trimmed = rawValue.trim();
          if (trimmed.length > spec.maxLength) {
            fieldErrors[typedKey] = clientMessages
              ? `Custom instructions must be at most ${spec.maxLength.toLocaleString("en-US")} characters.`
              : `Custom instructions must be at most ${spec.maxLength} characters.`;
          } else {
            nextRecord[typedKey] = trimmed;
          }
        }
        break;

      case "enum":
        if (
          spec.nullable &&
          (rawValue === null || (allowEmptyAsNull && rawValue === ""))
        ) {
          nextRecord[typedKey] = null;
        } else if (typeof rawValue !== "string" || !spec.values.has(rawValue)) {
          fieldErrors[typedKey] =
            clientMessages && spec.clientError ? spec.clientError : spec.error;
        } else {
          nextRecord[typedKey] = rawValue;
        }
        break;

      case "idList": {
        const res = validateTelegramIdList(rawValue, spec.sign);
        if (res.error) fieldErrors[typedKey] = res.error;
        else if (res.values) nextRecord[typedKey] = res.values;
        break;
      }

      case "chatAccessRuleMap": {
        const res = validateChatAccessRuleMap(rawValue);
        if (res.error) fieldErrors[typedKey] = res.error;
        else if (res.values) nextRecord[typedKey] = res.values;
        break;
      }

      case "aliasList": {
        const res = validateTriggerAliasList(rawValue);
        if (res.error) fieldErrors[typedKey] = res.error;
        else if (res.values) nextRecord[typedKey] = res.values;
        break;
      }

      case "domainList": {
        const res = validateDomainList(rawValue, spec.label);
        if (res.error) fieldErrors[typedKey] = res.error;
        else if (res.values) nextRecord[typedKey] = res.values;
        break;
      }
    }
  }

  for (const rule of CROSS_FIELD_RULES) {
    if (
      !fieldErrors[rule.target] &&
      !fieldErrors[rule.dependsOn] &&
      rule.fails(next)
    ) {
      fieldErrors[rule.target] =
        clientMessages && rule.clientError
          ? rule.clientError
          : rule.serverError;
    }
  }

  return { next, fieldErrors };
}
