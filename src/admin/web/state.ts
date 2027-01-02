import type { AgentReasoningEffort, AgentServiceTier } from "../../agent.ts";
import type {
  KarmaEventRecord,
  KarmaSummary,
  KarmaUserState,
} from "../../karma-store.ts";
import type { ProactiveHealthStatus } from "../../proactive-trigger.ts";
import type { KnownUserSummary } from "../../thread-store.ts";
import {
  cloneRuntimeSettings,
  cloneSettingValue,
  DEFAULT_RUNTIME_SETTINGS,
  isValidDomainHostname,
  isValidTriggerAlias,
  MAX_TRIGGER_ALIASES,
  normalizeTriggerAlias,
  type RuntimeSettingKey,
  type RuntimeSettings,
  SETTING_KEYS,
  validateRuntimeSettingsPatch,
  valuesEqual,
} from "../settings-schema.ts";
import type {
  AdminMcpServer,
  AdminModelEndpointInfo,
  AdminModelInfo,
  AdminProactiveSummary,
  AdminProactiveTriggerRecord,
  AdminReminder,
  AdminStateResponse,
  AdminStatus,
  AdminThreadDetail,
  AdminThreadSummary,
  AdminToolsSummary,
} from "../types.ts";

export {
  cloneRuntimeSettings,
  isValidDomainHostname,
  isValidTriggerAlias,
  MAX_TRIGGER_ALIASES,
  normalizeTriggerAlias,
};

export type ProviderTarget = "primary" | "compaction";

export type ProactiveTriggerFilter = "all" | "triggered";

export type Route =
  | { name: "home" }
  | { name: "model" }
  | { name: "provider"; target: ProviderTarget }
  | { name: "prompt" }
  | { name: "aliases" }
  | { name: "access" }
  | { name: "access-chat"; chatId: number }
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

const DEFAULT_ADMIN_STATUS: AdminStatus = {
  appVersion: "1.0.0",
  bunVersion: "1.0.0",
  startedAt: 0,
  uptimeSeconds: 120,
  ownerId: 1,
  webAppUrl: "https://example.com/admin",
  databasePath: ":memory:",
  dbSizeBytes: 0,
  bot: {
    id: 1,
    username: "vesper_bot",
    firstName: "Vesper",
    canJoinGroups: true,
    canReadAllGroupMessages: true,
    supportsGuestQueries: false,
    guestSettingsWarning: null,
  },
  stats: {
    threadCount: 0,
    eventCount: 0,
    attachmentCount: 0,
    activeCompactionCount: 0,
  },
};

const DEFAULT_KARMA_SUMMARY: KarmaSummary = {
  trackedCount: 0,
  warningCount: 0,
  cooldownCount: 0,
  blockedCount: 0,
};

export function createInitialAppData(
  res?: Partial<AdminStateResponse>,
  overrides?: Partial<AppData>,
): AppData {
  const saved = cloneRuntimeSettings(res?.settings ?? DEFAULT_RUNTIME_SETTINGS);
  const defaults = cloneRuntimeSettings(
    res?.defaults ?? DEFAULT_RUNTIME_SETTINGS,
  );
  return {
    status: res?.status ?? {
      ...DEFAULT_ADMIN_STATUS,
      bot: { ...DEFAULT_ADMIN_STATUS.bot },
      stats: { ...DEFAULT_ADMIN_STATUS.stats },
    },
    saved,
    draft: cloneRuntimeSettings(saved),
    defaults,
    overriddenKeys: res?.overriddenKeys ? [...res.overriddenKeys] : [],
    coreInstructions: res?.coreInstructions ?? "",
    threads: res?.threads ?? [],
    knownUsers: res?.knownUsers ?? [],
    threadDetails: new Map(),
    modelCatalog: [],
    modelCatalogStatus: "idle",
    transcriptionModels: [],
    transcriptionModelsStatus: "idle",
    modelEndpointsByModel: new Map(),
    karmaSummary: res?.karmaSummary ?? { ...DEFAULT_KARMA_SUMMARY },
    karmaUsers: [],
    karmaUsersLoaded: false,
    karmaUsersLoading: false,
    karmaUsersError: null,
    decisionModels: [],
    decisionModelsAvailable: false,
    decisionModelsLoading: false,
    karmaUserDetails: {},
    karmaUserDetailLoading: null,
    karmaUserDetailError: null,
    karmaUserBusy: false,
    toolsSummary: res?.toolsSummary ?? createDefaultToolsSummary(saved),
    mcpServers: null,
    mcpServersLoaded: false,
    mcpServersLoading: false,
    mcpServersError: null,
    reminders: null,
    remindersLoading: false,
    remindersError: null,
    mcpBusy: false,
    mcpTestingId: null,
    reminderBusyId: null,
    proactiveSummary: res?.proactiveSummary ?? createDefaultProactiveSummary(),
    proactiveHealth: null,
    proactiveTriggers: [],
    proactiveFilter: "all",
    proactiveLoaded: false,
    proactiveLoading: false,
    proactiveError: null,
    proactiveBusy: false,
    ...overrides,
  };
}

/**
 * Computes a minimal patch object containing only fields modified between `saved` and `draft`.
 */
export function computeSettingsDiff(
  saved: RuntimeSettings,
  draft: RuntimeSettings,
): Partial<RuntimeSettings> {
  const diff: Record<string, unknown> = {};
  for (const key of SETTING_KEYS) {
    const savedVal = saved[key];
    const draftVal = draft[key];
    if (!valuesEqual(savedVal, draftVal)) {
      diff[key] = cloneSettingValue(draftVal);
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

export function createDefaultProactiveSummary(): AdminProactiveSummary {
  return {
    configured: false,
    totalEvaluated: 0,
    triggeredCount: 0,
    actedCount: 0,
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

function createDefaultToolsSummary(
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

  return {
    enabled: draft.toolsEnabled,
    activeBuiltinCount,
    mcpServerCount,
    activeMcpServerCount,
    activeMcpToolCount,
    mcpErrorCount,
    pendingReminderCount:
      reminders !== null ? reminders.length : base.pendingReminderCount,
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
 * Client-side validation mirroring server rules in `src/admin/settings-schema.ts`.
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
  const { fieldErrors: errors } = validateRuntimeSettingsPatch(draft, draft, {
    clientMessages: true,
    allowEmptyAsNull: false,
  });

  const saved = options?.saved ?? null;
  const catalogChecks: ReadonlyArray<{
    key: "model" | "compactionModel" | "transcriptionModel" | "karmaModel";
    validIds: ReadonlySet<string> | null | undefined;
  }> = [
    { key: "model", validIds: options?.validModelIds },
    { key: "compactionModel", validIds: options?.validModelIds },
    {
      key: "transcriptionModel",
      validIds: options?.validTranscriptionModelIds,
    },
    { key: "karmaModel", validIds: options?.validDecisionModelIds },
  ];

  for (const { key, validIds } of catalogChecks) {
    if (errors[key] || !validIds) {
      continue;
    }
    const raw = draft[key];
    if (raw === null) {
      continue;
    }
    const trimmed = raw.trim();
    const savedVal = saved ? (saved[key]?.trim() ?? "") : null;
    if ((savedVal === null || trimmed !== savedVal) && !validIds.has(trimmed)) {
      errors[key] = "Unknown OpenRouter model ID.";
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
      winner = (higher ? a > b : a < b) ? "left" : "right";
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

const REASONING_EFFORT_LABELS: Record<AgentReasoningEffort, string> = {
  none: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

const SERVICE_TIER_LABELS: Record<AgentServiceTier, string> = {
  auto: "Auto",
  default: "Standard",
  flex: "Flex",
  priority: "Priority",
  ultrafast: "Ultrafast",
};

export function formatReasoningEffortLabel(
  effort: AgentReasoningEffort | null,
): string {
  return effort === null ? "Default" : REASONING_EFFORT_LABELS[effort];
}

export function formatServiceTierLabel(tier: AgentServiceTier): string {
  return SERVICE_TIER_LABELS[tier];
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

  const allowedEfforts = ALL_REASONING_EFFORTS.filter(
    (effort) =>
      (supportedEfforts === null || supportedEfforts.includes(effort)) &&
      (!mandatory || effort !== "none"),
  );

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
  return caps.supported && caps.allowedEfforts.includes(effort);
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

  const seen = new Set(entry.endpoints.map((ep) => ep.serviceTier));
  const specialTiers = (["flex", "priority", "ultrafast"] as const).filter(
    (t) => seen.has(t),
  );
  if (specialTiers.length === 0) {
    return { known: true, hasSpecialTiers: false, allowedTiers: ["auto"] };
  }

  const allowedTiers: AgentServiceTier[] = ["auto"];
  if (seen.has(null)) {
    allowedTiers.push("default");
  }
  allowedTiers.push(...specialTiers);

  return { known: true, hasSpecialTiers: true, allowedTiers };
}

export function isServiceTierCompatible(
  entry: ModelEndpointsEntry | undefined,
  tier: AgentServiceTier,
): boolean {
  if (tier === "auto") {
    return true;
  }
  const caps = resolveModelServiceTierCapabilities(entry);
  if (!caps.known || (!caps.hasSpecialTiers && tier === "default")) {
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
  const match =
    endpoints?.find((ep) => ep.tag === provider) ??
    endpoints?.find((ep) => ep.tag.split("/")[0] === provider);
  return match ? match.providerName : provider;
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
  return endpoints.filter((ep) => {
    const haystack = [
      ep.providerName,
      ep.tag,
      ep.quantization ?? "",
      ep.serviceTier ?? "",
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
    if (
      !tokens.every(
        (token) => idLower.includes(token) || nameLower.includes(token),
      )
    ) {
      continue;
    }

    const slash = idLower.indexOf("/");
    const slugAfterSlash = slash >= 0 ? idLower.slice(slash + 1) : idLower;

    const rank =
      idLower === trimmed
        ? 0
        : idLower.startsWith(trimmed)
          ? 1
          : nameLower.startsWith(trimmed)
            ? 2
            : slugAfterSlash.startsWith(trimmed)
              ? 3
              : idLower.includes(trimmed)
                ? 4
                : nameLower.includes(trimmed)
                  ? 5
                  : 6;

    scored.push({ model, rank, index });
  }

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return scored.slice(0, maxItems).map((item) => item.model);
}
