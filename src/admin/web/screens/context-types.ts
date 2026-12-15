import type { RuntimeSettings } from "../../settings-store.ts";
import type { AppData, Route } from "../state.ts";

export interface ScreenContext {
  data: AppData;
  errors: Record<string, string>;
  navigate: (route: Route) => void;
  updateDraft: <K extends keyof RuntimeSettings>(
    key: K,
    value: RuntimeSettings[K],
    options?: { rerender?: boolean },
  ) => void;
  rerender: () => void;
  showToast: (message: string) => void;
  resetAllSettings: () => Promise<void>;
  reapplyGroupSettings: () => Promise<void>;
  refreshThreads: () => Promise<void>;
  compactThread: (threadKey: string) => Promise<void>;
  clearThread: (threadKey: string) => Promise<void>;
  loadModelCatalog: (options?: { force?: boolean }) => Promise<void>;
}
