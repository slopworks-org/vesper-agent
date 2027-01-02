import type { AgentReasoningEffort } from "../agent.ts";
import type { CompactThreadResult } from "../compaction.ts";
import type {
  KarmaEvaluationLogSummary,
  KarmaEventRecord,
  KarmaSummary,
  KarmaUserState,
} from "../karma-store.ts";
import type {
  ProactiveLogSummary,
  ProactiveTriggerRecord,
} from "../proactive-store.ts";
import type { ProactiveHealthStatus } from "../proactive-trigger.ts";
import type {
  KnownUserSummary,
  StoreStats,
  ThreadDetail,
  ThreadSummary,
} from "../thread-store.ts";
import type { RuntimeSettingKey, RuntimeSettings } from "./settings-store.ts";

export interface AdminBotInfo {
  id: number | null;
  username: string | null;
  firstName: string | null;
  canJoinGroups: boolean | null;
  canReadAllGroupMessages: boolean | null;
  supportsGuestQueries: boolean | null;
  guestSettingsWarning?: string | null | undefined;
}

export interface AdminStatus {
  appVersion: string;
  bunVersion: string;
  startedAt: number;
  uptimeSeconds: number;
  ownerId: number;
  webAppUrl: string;
  databasePath: string;
  dbSizeBytes: number | null;
  bot: AdminBotInfo;
  stats: StoreStats;
}

export interface AdminThreadSummary extends ThreadSummary {
  isAllowed: boolean;
}

export interface AdminThreadDetail extends ThreadDetail {
  isAllowed: boolean;
}

export interface AdminStateResponse {
  status: AdminStatus;
  settings: RuntimeSettings;
  defaults: RuntimeSettings;
  overriddenKeys: RuntimeSettingKey[];
  coreInstructions: string;
  threads: AdminThreadSummary[];
  knownUsers: KnownUserSummary[];
  karmaSummary: KarmaSummary;
  toolsSummary?: AdminToolsSummary | undefined;
  proactiveSummary?: AdminProactiveSummary | undefined;
}

export interface AdminProactiveSummary extends ProactiveLogSummary {
  configured: boolean;
}

export type AdminProactiveTriggerRecord = ProactiveTriggerRecord;

export interface AdminProactiveTriggersResponse {
  configured: boolean;
  health: ProactiveHealthStatus;
  summary: AdminProactiveSummary;
  triggers: AdminProactiveTriggerRecord[];
}

export interface AdminClearProactiveTriggersResponse {
  cleared: number;
  summary: AdminProactiveSummary;
}

export type AdminMcpToolAccessMode = "all" | "allowlist" | "blocklist";

type AdminMcpServerStatus = "unknown" | "ok" | "error";

interface AdminMcpDiscoveredTool {
  name: string;
  description?: string | undefined;
}

export interface AdminMcpServer {
  id: string;
  name: string;
  url: string;
  authHeaderName: string | null;
  hasAuthHeader: boolean;
  authHeaderMasked: string | null;
  enabled: boolean;
  timeoutMs: number;
  toolAccessMode: AdminMcpToolAccessMode;
  toolList: string[];
  discoveredTools: AdminMcpDiscoveredTool[];
  activeToolCount: number;
  lastStatus: AdminMcpServerStatus;
  lastError: string | null;
  lastCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AdminMcpServerCreateInput {
  name: string;
  url: string;
  authHeaderName?: string | null | undefined;
  authHeaderValue?: string | null | undefined;
  enabled?: boolean | undefined;
  timeoutMs?: number | undefined;
  toolAccessMode?: AdminMcpToolAccessMode | undefined;
  toolList?: string[] | undefined;
}

export interface AdminMcpServerUpdateInput {
  name?: string | undefined;
  url?: string | undefined;
  authHeaderName?: string | null | undefined;
  authHeaderValue?: string | null | undefined;
  enabled?: boolean | undefined;
  timeoutMs?: number | undefined;
  toolAccessMode?: AdminMcpToolAccessMode | undefined;
  toolList?: string[] | undefined;
}

export interface AdminReminder {
  id: number;
  threadKey: string;
  chatId: number;
  topicId: number | null;
  createdByName: string | null;
  message: string;
  dueAt: number;
  createdAt: number;
}

export interface AdminToolsSummary {
  enabled: boolean;
  activeBuiltinCount: number;
  mcpServerCount: number;
  activeMcpServerCount: number;
  activeMcpToolCount: number;
  mcpErrorCount: number;
  pendingReminderCount: number;
}

export interface AdminMcpServersResponse {
  servers: AdminMcpServer[];
}

export interface AdminMcpServerResponse {
  server: AdminMcpServer;
}

export interface AdminRemindersResponse {
  reminders: AdminReminder[];
}

export interface AdminKarmaListResponse {
  summary: KarmaSummary;
  users: KarmaUserState[];
  evaluationSummary: KarmaEvaluationLogSummary;
}

export interface AdminKarmaUserDetailResponse {
  user: KarmaUserState;
  tracked: boolean;
  events: KarmaEventRecord[];
  summary: KarmaSummary;
}

export interface AdminSettingsResponse {
  settings: RuntimeSettings;
  defaults: RuntimeSettings;
  overriddenKeys: RuntimeSettingKey[];
  bot?: AdminBotInfo | undefined;
}

export interface AdminThreadsResponse {
  threads: AdminThreadSummary[];
}

export interface AdminThreadDetailResponse {
  thread: AdminThreadDetail;
}

export interface AdminCompactThreadResponse {
  result: CompactThreadResult;
  thread: AdminThreadDetail | null;
}

export interface AdminClearThreadResponse {
  cleared: boolean;
  epoch: number;
  thread: AdminThreadDetail | null;
}

export interface AdminReapplyGroupSettingsResponse {
  updated: boolean;
  bot: AdminBotInfo;
}

export interface AdminModelReasoningInfo {
  mandatory: boolean;
  defaultEnabled: boolean | null;
  defaultEffort: AgentReasoningEffort | null;
  supportedEfforts: AgentReasoningEffort[] | null;
}

export interface AdminModelInfo {
  id: string;
  name: string;
  contextLength: number | null;
  supportsImages: boolean;
  inputModalities?: string[] | undefined;
  reasoning?: AdminModelReasoningInfo | null | undefined;
}

export interface AdminModelsResponse {
  models: AdminModelInfo[];
  available: boolean;
  cachedAt: number | null;
}

export interface AdminModelEndpointInfo {
  tag: string;
  providerName: string;
  quantization: string | null;
  serviceTier: string | null;
  contextLength: number | null;
  promptPricePerMillion: number | null;
  completionPricePerMillion: number | null;
  latencyMsP50: number | null;
  throughputTpsP50: number | null;
  uptimePercent: number | null;
  status: number | null;
}

export interface AdminModelEndpointsResponse {
  model: string;
  endpoints: AdminModelEndpointInfo[];
  available: boolean;
  cachedAt: number | null;
}

export interface AdminErrorResponse {
  error: string;
  code?: string | undefined;
  fieldErrors?: Record<string, string> | undefined;
}
