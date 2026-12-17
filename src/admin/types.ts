import type { AgentReasoningEffort } from "../agent.ts";
import type { CompactThreadResult } from "../compaction.ts";
import type {
  KarmaEventRecord,
  KarmaSummary,
  KarmaUserState,
} from "../karma-store.ts";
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
}

export interface AdminKarmaListResponse {
  summary: KarmaSummary;
  users: KarmaUserState[];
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
