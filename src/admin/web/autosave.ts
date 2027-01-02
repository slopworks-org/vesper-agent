import {
  cloneSettingValue,
  type RuntimeSettingKey,
  type RuntimeSettings,
} from "../settings-schema.ts";
import type { AdminSettingsResponse } from "../types.ts";
import { ApiError } from "./api.ts";
import {
  type AppData,
  cloneRuntimeSettings,
  computeSettingsDiff,
  getValidTranscriptionModelIds as resolveValidTranscriptionModelIds,
  isSettingsDirty,
  validateDraftSettings,
} from "./state.ts";

export type AutosaveStatus =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "invalid"; errorCount: number }
  | { kind: "error"; message: string };

export interface AutosaveSnapshot {
  status: AutosaveStatus;
  isSaving: boolean;
  hasPending: boolean;
  needsClosingConfirmation: boolean;
}

export interface AutosaveControllerOptions {
  getData: () => AppData | null;
  getValidModelIds?: (() => ReadonlySet<string> | null) | undefined;
  getValidDecisionModelIds?: (() => ReadonlySet<string> | null) | undefined;
  getValidTranscriptionModelIds?:
    (() => ReadonlySet<string> | null) | undefined;
  savePatch: (
    patch: Partial<RuntimeSettings>,
  ) => Promise<AdminSettingsResponse>;
  getServerErrors: () => Record<string, string>;
  setServerErrors: (errors: Record<string, string>) => void;
  onStateChange: (snapshot: AutosaveSnapshot) => void;
  onSaved?:
    | ((info: {
        overriddenKeysChanged: boolean;
        botUpdated?: boolean | undefined;
      }) => void)
    | undefined;
  debounceMs?: number | undefined;
}

export interface AutosaveController {
  getSnapshot: () => AutosaveSnapshot;
  notifyDraftChange: (
    key: RuntimeSettingKey,
    mode: "immediate" | "debounced" | "deferred",
  ) => void;
  notifyDraftChanges: (
    keys: readonly RuntimeSettingKey[],
    mode: "immediate" | "debounced" | "deferred",
  ) => void;
  flush: () => void;
  retry: () => void;
  resync: () => void;
  cancelAndWaitForIdle: () => Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 550;

function stringArraysEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

/**
 * Coordinates debounced and immediate settings saves with single-flight
 * serialization, stale-response protection, and validation gating.
 */
export function createAutosaveController(
  options: AutosaveControllerOptions,
): AutosaveController {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  let status: AutosaveStatus = { kind: "idle" };
  let generation = 0;
  let keyVersions: Partial<Record<RuntimeSettingKey, number>> = {};
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightPromise: Promise<void> | null = null;
  let immediatePending = false;
  let pendingOverriddenKeysChanged = false;
  let pendingBotUpdated = false;

  const getValidModelIds = (data: AppData): ReadonlySet<string> | null => {
    if (options.getValidModelIds) {
      return options.getValidModelIds();
    }
    if (data.modelCatalogStatus === "ready") {
      return new Set(data.modelCatalog.map((model) => model.id));
    }
    return null;
  };

  const getValidDecisionModelIds = (
    data: AppData,
  ): ReadonlySet<string> | null => {
    if (options.getValidDecisionModelIds) {
      return options.getValidDecisionModelIds();
    }
    if (data.decisionModelsAvailable && data.decisionModels.length > 0) {
      return new Set(data.decisionModels.map((model) => model.id));
    }
    return null;
  };

  const getValidTranscriptionModelIds = (
    data: AppData,
  ): ReadonlySet<string> | null => {
    if (options.getValidTranscriptionModelIds) {
      return options.getValidTranscriptionModelIds();
    }
    return resolveValidTranscriptionModelIds(data);
  };

  const getMergedErrors = (data: AppData): Record<string, string> => ({
    ...options.getServerErrors(),
    ...validateDraftSettings(data.draft, {
      validModelIds: getValidModelIds(data),
      validDecisionModelIds: getValidDecisionModelIds(data),
      validTranscriptionModelIds: getValidTranscriptionModelIds(data),
      saved: data.saved,
    }),
  });

  const clearDebounceTimer = (): boolean => {
    if (debounceTimer === undefined) {
      return false;
    }
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
    return true;
  };

  const getSnapshot = (): AutosaveSnapshot => {
    const data = options.getData();
    const isSaving = inFlightPromise !== null;
    const hasPending = debounceTimer !== undefined || immediatePending;
    const dirty = data !== null && isSettingsDirty(data.saved, data.draft);
    const needsClosingConfirmation =
      isSaving ||
      hasPending ||
      status.kind === "error" ||
      status.kind === "invalid" ||
      dirty;

    return {
      status,
      isSaving,
      hasPending,
      needsClosingConfirmation,
    };
  };

  const emitState = (): void => {
    options.onStateChange(getSnapshot());
  };

  const startSaveCycle = (): void => {
    const data = options.getData();
    if (!data) {
      status = { kind: "idle" };
      emitState();
      return;
    }

    if (inFlightPromise !== null) {
      return;
    }

    const errors = getMergedErrors(data);
    const errorCount = Object.keys(errors).length;
    if (errorCount > 0) {
      status = isSettingsDirty(data.saved, data.draft)
        ? { kind: "invalid", errorCount }
        : { kind: "idle" };
      emitState();
      return;
    }

    const patch = computeSettingsDiff(data.saved, data.draft);
    const patchKeys = Object.keys(patch) as RuntimeSettingKey[];
    if (patchKeys.length === 0) {
      status = { kind: "idle" };
      emitState();
      return;
    }

    const requestGen = generation;
    const sentVersions: Partial<Record<RuntimeSettingKey, number>> = {
      ...keyVersions,
    };
    const prevOverriddenKeys = data.overriddenKeys;

    let requestPromise: Promise<AdminSettingsResponse>;
    try {
      requestPromise = options.savePatch(patch);
    } catch (syncError) {
      requestPromise = Promise.reject(syncError);
    }

    let selfPromise: Promise<void> | null = null;
    selfPromise = (async () => {
      try {
        const updated = await requestPromise;
        if (generation !== requestGen) {
          if (inFlightPromise === selfPromise) {
            inFlightPromise = null;
          }
          return;
        }

        if (inFlightPromise === selfPromise) {
          inFlightPromise = null;
        }

        const currentData = options.getData();
        if (!currentData) {
          status = { kind: "idle" };
          emitState();
          return;
        }

        if (!stringArraysEqual(prevOverriddenKeys, updated.overriddenKeys)) {
          pendingOverriddenKeysChanged = true;
        }
        if (updated.bot !== undefined) {
          currentData.status.bot = updated.bot;
          pendingBotUpdated = true;
        }

        currentData.saved = cloneRuntimeSettings(updated.settings);
        currentData.defaults = cloneRuntimeSettings(updated.defaults);
        currentData.overriddenKeys = updated.overriddenKeys;

        // Sync only keys from the completed patch that were not edited while in flight.
        for (const key of patchKeys) {
          if ((keyVersions[key] ?? 0) === (sentVersions[key] ?? 0)) {
            (currentData.draft as Record<RuntimeSettingKey, unknown>)[key] =
              cloneSettingValue(updated.settings[key]);
          }
        }

        options.setServerErrors({});

        const remainingDiff = computeSettingsDiff(
          currentData.saved,
          currentData.draft,
        );
        const hasRemainingDiff = Object.keys(remainingDiff).length > 0;

        if (immediatePending) {
          immediatePending = false;
          if (hasRemainingDiff) {
            startSaveCycle();
            return;
          }
        } else if (debounceTimer !== undefined) {
          if (hasRemainingDiff) {
            status = { kind: "pending" };
            emitState();
            return;
          }
          clearDebounceTimer();
        }

        if (!hasRemainingDiff) {
          const overriddenKeysChanged = pendingOverriddenKeysChanged;
          const botUpdated = pendingBotUpdated;
          pendingOverriddenKeysChanged = false;
          pendingBotUpdated = false;
          status = { kind: "saved" };
          emitState();
          options.onSaved?.(
            botUpdated
              ? { overriddenKeysChanged, botUpdated: true }
              : { overriddenKeysChanged },
          );
          return;
        }

        // Remaining diff without an active timer (e.g., an untouched invalid field).
        const remainingErrors = getMergedErrors(currentData);
        const remainingErrorCount = Object.keys(remainingErrors).length;
        if (remainingErrorCount > 0) {
          status = { kind: "invalid", errorCount: remainingErrorCount };
          emitState();
          return;
        }

        startSaveCycle();
      } catch (error) {
        if (generation !== requestGen) {
          if (inFlightPromise === selfPromise) {
            inFlightPromise = null;
          }
          return;
        }

        if (inFlightPromise === selfPromise) {
          inFlightPromise = null;
        }
        const hadImmediatePending = immediatePending;
        immediatePending = false;

        const currentData = options.getData();
        if (
          error instanceof ApiError &&
          error.fieldErrors &&
          Object.keys(error.fieldErrors).length > 0
        ) {
          const freshFieldErrors: Record<string, string> = {};
          for (const [key, message] of Object.entries(error.fieldErrors)) {
            if (
              !Object.hasOwn(keyVersions, key) ||
              (keyVersions[key as RuntimeSettingKey] ?? 0) ===
                (sentVersions[key as RuntimeSettingKey] ?? 0)
            ) {
              freshFieldErrors[key] = message;
            }
          }
          options.setServerErrors(freshFieldErrors);

          if (currentData && Object.keys(freshFieldErrors).length === 0) {
            if (hadImmediatePending) {
              startSaveCycle();
              return;
            }
            if (debounceTimer !== undefined) {
              status = { kind: "pending" };
              emitState();
              return;
            }
            if (isSettingsDirty(currentData.saved, currentData.draft)) {
              startSaveCycle();
              return;
            }
            status = { kind: "idle" };
            emitState();
            return;
          }

          const merged = currentData
            ? getMergedErrors(currentData)
            : freshFieldErrors;
          status = {
            kind: "invalid",
            errorCount: Math.max(1, Object.keys(merged).length),
          };
        } else {
          const message =
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : "Could not save changes.";
          status = { kind: "error", message };
        }
        emitState();
      }
    })();

    inFlightPromise = selfPromise;
    status = { kind: "saving" };
    emitState();
  };

  const notifyDraftChanges = (
    keys: readonly RuntimeSettingKey[],
    mode: "immediate" | "debounced" | "deferred",
  ): void => {
    const data = options.getData();
    if (!data || keys.length === 0) {
      return;
    }

    const currentServerErrors = options.getServerErrors();
    let nextServerErrors: Record<string, string> | null = null;
    for (const key of keys) {
      keyVersions[key] = (keyVersions[key] ?? 0) + 1;
      if (Object.hasOwn(currentServerErrors, key)) {
        if (nextServerErrors === null) {
          nextServerErrors = { ...currentServerErrors };
        }
        delete nextServerErrors[key];
      }
    }
    if (nextServerErrors !== null) {
      options.setServerErrors(nextServerErrors);
    }

    if (mode === "immediate") {
      clearDebounceTimer();
      if (inFlightPromise !== null) {
        immediatePending = true;
        emitState();
        return;
      }
      startSaveCycle();
      return;
    }

    if (mode === "deferred") {
      clearDebounceTimer();
      if (inFlightPromise === null) {
        status = isSettingsDirty(data.saved, data.draft)
          ? { kind: "pending" }
          : { kind: "idle" };
      }
      emitState();
      return;
    }

    // Debounced mode
    if (!isSettingsDirty(data.saved, data.draft)) {
      clearDebounceTimer();
      if (inFlightPromise === null) {
        status = { kind: "idle" };
      }
      emitState();
      return;
    }

    clearDebounceTimer();
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (inFlightPromise !== null) {
        immediatePending = true;
        emitState();
        return;
      }
      startSaveCycle();
    }, debounceMs);

    if (inFlightPromise !== null) {
      emitState();
      return;
    }

    const errors = getMergedErrors(data);
    const errorCount = Object.keys(errors).length;
    if (errorCount > 0 && status.kind === "invalid") {
      status = { kind: "invalid", errorCount };
    } else {
      status = { kind: "pending" };
    }
    emitState();
  };

  const notifyDraftChange = (
    key: RuntimeSettingKey,
    mode: "immediate" | "debounced" | "deferred",
  ): void => {
    notifyDraftChanges([key], mode);
  };

  const flush = (): void => {
    const data = options.getData();
    if (!data) {
      return;
    }

    const hadTimer = clearDebounceTimer();
    if (inFlightPromise !== null) {
      if (hadTimer || isSettingsDirty(data.saved, data.draft)) {
        immediatePending = true;
        emitState();
      }
      return;
    }

    if (hadTimer) {
      startSaveCycle();
      return;
    }

    if (
      status.kind !== "error" &&
      isSettingsDirty(data.saved, data.draft) &&
      (status.kind === "pending" || status.kind === "invalid")
    ) {
      startSaveCycle();
    }
  };

  const retry = (): void => {
    const data = options.getData();
    if (!data) {
      return;
    }

    clearDebounceTimer();
    if (inFlightPromise !== null) {
      immediatePending = true;
      emitState();
      return;
    }

    startSaveCycle();
  };

  const resync = (): void => {
    const data = options.getData();
    if (!data) {
      status = { kind: "idle" };
      emitState();
      return;
    }

    const errors = getMergedErrors(data);
    const errorCount = Object.keys(errors).length;
    if (errorCount > 0) {
      status = { kind: "invalid", errorCount };
    } else if (isSettingsDirty(data.saved, data.draft)) {
      status = { kind: "error", message: "Unsaved changes." };
    } else {
      status = { kind: "idle" };
    }
    emitState();
  };

  const cancelAndWaitForIdle = async (): Promise<void> => {
    generation += 1;
    clearDebounceTimer();
    immediatePending = false;
    pendingOverriddenKeysChanged = false;
    pendingBotUpdated = false;
    keyVersions = {};

    const pending = inFlightPromise;
    if (pending !== null) {
      try {
        await pending;
      } catch {
        // Stale request errors are discarded after cancellation.
      }
      if (inFlightPromise === pending) {
        inFlightPromise = null;
      }
    }

    status = { kind: "idle" };
    emitState();
  };

  return {
    getSnapshot,
    notifyDraftChange,
    notifyDraftChanges,
    flush,
    retry,
    resync,
    cancelAndWaitForIdle,
  };
}
