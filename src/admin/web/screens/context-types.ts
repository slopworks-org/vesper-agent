import type { RuntimeSettings } from "../../settings-store.ts";
import type {
  AdminMcpServer,
  AdminMcpServerCreateInput,
  AdminMcpServerUpdateInput,
} from "../../types.ts";
import type { AppData, ProactiveTriggerFilter, Route } from "../state.ts";

export type McpServerMutationResult =
  | { ok: true; server: AdminMcpServer }
  | {
      ok: false;
      error: string;
      fieldErrors?: Record<string, string> | undefined;
    };

export type DraftSaveMode = "immediate" | "debounced" | "deferred";

export interface ScreenContext {
  data: AppData;
  errors: Record<string, string>;
  navigate: (route: Route) => void;
  updateDraft: <K extends keyof RuntimeSettings>(
    key: K,
    value: RuntimeSettings[K],
    options?: { rerender?: boolean; save?: DraftSaveMode },
  ) => void;
  updateDraftBatch: (
    patch: Partial<RuntimeSettings>,
    options?: { rerender?: boolean; save?: DraftSaveMode },
  ) => void;
  flushSave: () => void;
  rerender: () => void;
  showToast: (message: string) => void;
  resetAllSettings: () => Promise<void>;
  reapplyGroupSettings: () => Promise<void>;
  refreshThreads: () => Promise<void>;
  compactThread: (threadKey: string) => Promise<void>;
  clearThread: (threadKey: string) => Promise<void>;
  loadModelCatalog: (options?: { force?: boolean }) => Promise<void>;
  loadTranscriptionModels: (options?: { force?: boolean }) => Promise<void>;
  loadModelEndpoints: (
    model: string,
    options?: { force?: boolean },
  ) => Promise<void>;
  loadKarmaUsers: (force?: boolean) => Promise<void>;
  loadDecisionModels: (forceRefresh?: boolean) => Promise<void>;
  loadKarmaUserDetail: (userId: number, force?: boolean) => Promise<void>;
  adjustKarmaUser: (
    userId: number,
    body: {
      delta?: number | undefined;
      score?: number | undefined;
      unblock?: boolean | undefined;
      note?: string | undefined;
    },
  ) => Promise<boolean>;
  resetKarmaUser: (userId: number) => Promise<boolean>;
  loadMcpServers: (force?: boolean) => Promise<void>;
  createMcpServer: (
    input: AdminMcpServerCreateInput,
  ) => Promise<McpServerMutationResult>;
  updateMcpServer: (
    id: string,
    patch: AdminMcpServerUpdateInput,
  ) => Promise<McpServerMutationResult>;
  deleteMcpServer: (id: string) => Promise<boolean>;
  testMcpServer: (id: string) => Promise<AdminMcpServer | null>;
  loadReminders: (force?: boolean) => Promise<void>;
  cancelReminder: (id: number) => Promise<boolean>;
  loadProactiveTriggers: (
    force?: boolean,
    options?: { filter?: ProactiveTriggerFilter | undefined },
  ) => Promise<void>;
  clearProactiveTriggers: () => Promise<boolean>;
}
