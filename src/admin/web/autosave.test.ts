import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { RuntimeSettingKey, RuntimeSettings } from "../settings-store.ts";
import { RuntimeSettingsStore } from "../settings-store.ts";
import type { AdminModelInfo, AdminSettingsResponse } from "../types.ts";
import { ApiError } from "./api.ts";
import { type AutosaveSnapshot, createAutosaveController } from "./autosave.ts";
import { type AppData, cloneRuntimeSettings } from "./state.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTestHarness(options?: {
  debounceMs?: number;
  modelCatalog?: AdminModelInfo[];
  modelCatalogStatus?: AppData["modelCatalogStatus"];
  getValidModelIds?: () => ReadonlySet<string> | null;
  savePatch?: (
    patch: Partial<RuntimeSettings>,
  ) => Promise<AdminSettingsResponse>;
  onStateChange?: (
    snapshot: AutosaveSnapshot,
    controller: ReturnType<typeof createAutosaveController>,
  ) => void;
}) {
  const db = new Database(":memory:");
  const store = new RuntimeSettingsStore(db);
  const initial = store.getSnapshot();

  const data: AppData = {
    status: {
      appVersion: "0.1.0",
      bunVersion: "1.4.5",
      startedAt: 0,
      uptimeSeconds: 10,
      ownerId: 1,
      webAppUrl: "https://example.test",
      databasePath: ":memory:",
      dbSizeBytes: null,
      bot: {
        id: 1,
        username: "vesper_test_bot",
        firstName: "Vesper",
        canJoinGroups: true,
        canReadAllGroupMessages: true,
      },
      stats: {
        threadCount: 0,
        eventCount: 0,
        attachmentCount: 0,
        activeCompactionCount: 0,
      },
    },
    saved: cloneRuntimeSettings(initial.settings),
    draft: cloneRuntimeSettings(initial.settings),
    defaults: cloneRuntimeSettings(initial.defaults),
    overriddenKeys: initial.overriddenKeys,
    coreInstructions: "Core",
    threads: [],
    knownUsers: [],
    threadDetails: new Map(),
    modelCatalog: options?.modelCatalog ?? [],
    modelCatalogStatus: options?.modelCatalogStatus ?? "idle",
    transcriptionModels: [],
    transcriptionModelsStatus: "idle",
    modelEndpointsByModel: new Map(),
    karmaSummary: {
      trackedCount: 0,
      warningCount: 0,
      cooldownCount: 0,
      blockedCount: 0,
    },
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
    toolsSummary: {
      enabled: true,
      activeBuiltinCount: 3,
      mcpServerCount: 0,
      activeMcpServerCount: 0,
      activeMcpToolCount: 0,
      mcpErrorCount: 0,
      pendingReminderCount: 0,
    },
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
    proactiveSummary: {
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
    },
    proactiveHealth: null,
    proactiveTriggers: [],
    proactiveFilter: "all",
    proactiveLoaded: false,
    proactiveLoading: false,
    proactiveError: null,
    proactiveBusy: false,
  };

  let serverErrors: Record<string, string> = {};
  const snapshots: AutosaveSnapshot[] = [];
  const savedEvents: Array<{ overriddenKeysChanged: boolean }> = [];
  const patches: Array<Partial<RuntimeSettings>> = [];

  const controller = createAutosaveController({
    getData: () => data,
    getValidModelIds: options?.getValidModelIds,
    savePatch: async (patch) => {
      patches.push(patch);
      if (options?.savePatch) {
        return options.savePatch(patch);
      }
      return store.update(patch);
    },
    getServerErrors: () => serverErrors,
    setServerErrors: (errors) => {
      serverErrors = errors;
    },
    onStateChange: (snapshot) => {
      snapshots.push(snapshot);
      options?.onStateChange?.(snapshot, controller);
    },
    onSaved: (info) => {
      savedEvents.push(info);
    },
    debounceMs: options?.debounceMs ?? 30,
  });

  const edit = <K extends RuntimeSettingKey>(
    key: K,
    value: RuntimeSettings[K],
    mode: "immediate" | "debounced" | "deferred",
  ): void => {
    data.draft[key] = value;
    controller.notifyDraftChange(key, mode);
  };

  return {
    db,
    store,
    data,
    controller,
    edit,
    patches,
    snapshots,
    savedEvents,
    getServerErrors: () => serverErrors,
    makeResponse: (
      settings: RuntimeSettings,
      overriddenKeys: RuntimeSettingKey[],
    ): AdminSettingsResponse => ({
      settings: cloneRuntimeSettings(settings),
      defaults: cloneRuntimeSettings(initial.defaults),
      overriddenKeys,
    }),
  };
}

describe("createAutosaveController", () => {
  test("saves immediately for discrete controls and debounces rapid text/numeric edits", async () => {
    const h = createTestHarness({ debounceMs: 40 });
    try {
      // Immediate discrete toggle
      h.edit("repliesEnabled", false, "immediate");
      expect(h.patches).toEqual([{ repliesEnabled: false }]);
      await sleep(5);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.savedEvents).toEqual([{ overriddenKeysChanged: true }]);

      // Rapid debounced numeric edits reset the timer and only send final value
      h.edit("maxContextChars", 100_000, "debounced");
      expect(h.controller.getSnapshot().status).toEqual({ kind: "pending" });
      expect(h.patches.length).toBe(1);

      await sleep(20);
      h.edit("maxContextChars", 150_000, "debounced");
      expect(h.patches.length).toBe(1);

      await sleep(25);
      expect(h.patches.length).toBe(1);

      await sleep(30);
      expect(h.patches).toEqual([
        { repliesEnabled: false },
        { maxContextChars: 150_000 },
      ]);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.data.saved.maxContextChars).toBe(150_000);
    } finally {
      h.db.close();
    }
  });

  test("flushes pending debounced edits immediately on flush()", async () => {
    const h = createTestHarness({ debounceMs: 500 });
    try {
      h.edit("customInstructions", "Keep answers crisp", "debounced");
      expect(h.patches.length).toBe(0);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "pending" });

      h.controller.flush();
      expect(h.patches).toEqual([{ customInstructions: "Keep answers crisp" }]);

      await sleep(5);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().hasPending).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("blocks invalid drafts without calling savePatch and recovers automatically once valid", async () => {
    const h = createTestHarness({ debounceMs: 25 });
    try {
      h.edit("maxContextChars", 500, "debounced");
      await sleep(45);

      expect(h.patches.length).toBe(0);
      expect(h.data.draft.maxContextChars).toBe(500);
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      // Fixing the field clears invalid status to pending and autosaves after debounce
      h.edit("maxContextChars", 90_000, "debounced");
      expect(h.controller.getSnapshot().status).toEqual({ kind: "pending" });

      await sleep(45);
      expect(h.patches).toEqual([{ maxContextChars: 90_000 }]);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("serializes concurrent edits while a PATCH is in flight and coalesces follow-ups", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    const d2 = createDeferred<AdminSettingsResponse>();
    const calls = [d1, d2];
    let callIdx = 0;

    const h = createTestHarness({
      debounceMs: 30,
      savePatch: () => calls[callIdx++]!.promise,
    });

    try {
      h.edit("repliesEnabled", false, "immediate");
      expect(h.patches.length).toBe(1);
      expect(h.controller.getSnapshot().isSaving).toBe(true);

      // Multiple immediate edits during in-flight PATCH #1
      h.edit("imagesEnabled", false, "immediate");
      h.edit("imageDetail", "high", "immediate");
      h.edit("maxImagesPerRequest", 3, "immediate");

      // Never overlaps PATCH #1
      expect(h.patches.length).toBe(1);
      expect(h.controller.getSnapshot().hasPending).toBe(true);

      const s1 = cloneRuntimeSettings(h.data.saved);
      s1.repliesEnabled = false;
      d1.resolve(h.makeResponse(s1, ["repliesEnabled"]));
      await sleep(5);

      // Coalesced into a single follow-up PATCH #2
      expect(h.patches.length).toBe(2);
      expect(h.patches[1]).toEqual({
        imagesEnabled: false,
        imageDetail: "high",
        maxImagesPerRequest: 3,
      });

      const s2 = cloneRuntimeSettings(s1);
      s2.imagesEnabled = false;
      s2.imageDetail = "high";
      s2.maxImagesPerRequest = 3;
      d2.resolve(
        h.makeResponse(s2, [
          "repliesEnabled",
          "imagesEnabled",
          "imageDetail",
          "maxImagesPerRequest",
        ]),
      );
      await sleep(5);

      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().isSaving).toBe(false);
      expect(h.savedEvents).toEqual([{ overriddenKeysChanged: true }]);
    } finally {
      h.db.close();
    }
  });

  test("preserves newer in-flight edits to the same key while syncing server-normalized untouched keys", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    const d2 = createDeferred<AdminSettingsResponse>();
    const calls = [d1, d2];
    let callIdx = 0;

    const h = createTestHarness({
      debounceMs: 30,
      savePatch: () => calls[callIdx++]!.promise,
    });

    try {
      // Edit both model (will be re-edited in flight) and customInstructions (will be trimmed by server)
      h.edit("customInstructions", "  hi  ", "debounced");
      h.edit("model", "openai/gpt-4.1-mini", "immediate");
      expect(h.patches.length).toBe(1);
      expect(h.patches[0]).toEqual({
        customInstructions: "  hi  ",
        model: "openai/gpt-4.1-mini",
      });

      // User edits model again while PATCH #1 is still in flight
      h.edit("model", "anthropic/claude-sonnet-4", "immediate");
      expect(h.patches.length).toBe(1);

      // Server returns trimmed customInstructions ("hi") and old model ("openai/gpt-4.1-mini")
      const s1 = cloneRuntimeSettings(h.data.saved);
      s1.customInstructions = "hi";
      s1.model = "openai/gpt-4.1-mini";
      d1.resolve(h.makeResponse(s1, ["customInstructions", "model"]));
      await sleep(5);

      // Newer draft edit to model was NOT clobbered; untouched customInstructions synced to "hi"
      expect(h.data.draft.model).toBe("anthropic/claude-sonnet-4");
      expect(h.data.draft.customInstructions).toBe("hi");

      // Follow-up PATCH only sends model, not customInstructions again
      expect(h.patches.length).toBe(2);
      expect(h.patches[1]).toEqual({ model: "anthropic/claude-sonnet-4" });

      const s2 = cloneRuntimeSettings(s1);
      s2.model = "anthropic/claude-sonnet-4";
      d2.resolve(h.makeResponse(s2, ["customInstructions", "model"]));
      await sleep(5);

      expect(h.patches.length).toBe(2);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
    } finally {
      h.db.close();
    }
  });

  test("waits for debounce window when debounced edit happens during an earlier in-flight PATCH", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    const d2 = createDeferred<AdminSettingsResponse>();
    const calls = [d1, d2];
    let callIdx = 0;

    const h = createTestHarness({
      debounceMs: 50,
      savePatch: () => calls[callIdx++]!.promise,
    });

    try {
      h.edit("repliesEnabled", false, "immediate");
      expect(h.patches.length).toBe(1);

      // User starts typing in a debounced field while PATCH #1 is in flight
      h.edit("customInstructions", "Drafting...", "debounced");

      // PATCH #1 finishes before debounce window expires
      const s1 = cloneRuntimeSettings(h.data.saved);
      s1.repliesEnabled = false;
      d1.resolve(h.makeResponse(s1, ["repliesEnabled"]));
      await sleep(10);

      // Must NOT fire PATCH #2 prematurely; should stay in pending until debounce finishes
      expect(h.patches.length).toBe(1);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "pending" });
      expect(h.controller.getSnapshot().hasPending).toBe(true);

      await sleep(55);
      expect(h.patches.length).toBe(2);
      expect(h.patches[1]).toEqual({ customInstructions: "Drafting..." });

      const s2 = cloneRuntimeSettings(s1);
      s2.customInstructions = "Drafting...";
      d2.resolve(h.makeResponse(s2, ["repliesEnabled", "customInstructions"]));
      await sleep(5);

      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
    } finally {
      h.db.close();
    }
  });

  test("enters invalid state on server 400 ApiError fieldErrors without overwriting draft and clears error on edit", async () => {
    let failNext = true;
    const h = createTestHarness({
      debounceMs: 25,
      savePatch: async (patch) => {
        if (failNext) {
          throw new ApiError(400, "Validation failed", "validation_error", {
            model: "Unknown OpenRouter model slug.",
          });
        }
        return h.store.update(patch);
      },
    });

    try {
      h.edit("model", "bad/model-slug", "immediate");
      await sleep(5);

      expect(h.data.draft.model).toBe("bad/model-slug");
      expect(h.getServerErrors()).toEqual({
        model: "Unknown OpenRouter model slug.",
      });
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      // Editing the field clears its server error immediately
      failNext = false;
      h.edit("model", "openai/gpt-4.1-mini", "immediate");
      expect(h.getServerErrors()).toEqual({});

      await sleep(5);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("enters error state on network/5xx failure with needsClosingConfirmation=true and recovers via retry()", async () => {
    let shouldFail = true;
    const h = createTestHarness({
      debounceMs: 25,
      savePatch: async (patch) => {
        if (shouldFail) {
          throw new ApiError(503, "Service temporarily unavailable");
        }
        return h.store.update(patch);
      },
    });

    try {
      h.edit("repliesEnabled", false, "immediate");
      await sleep(5);

      expect(h.patches.length).toBe(1);
      expect(h.data.draft.repliesEnabled).toBe(false);
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "error",
        message: "Service temporarily unavailable",
      });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      // flush() should not auto-loop a failed error state
      h.controller.flush();
      await sleep(5);
      expect(h.patches.length).toBe(1);

      // Explicit retry() recovers
      shouldFail = false;
      h.controller.retry();
      await sleep(5);

      expect(h.patches.length).toBe(2);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("cancelAndWaitForIdle awaits in-flight PATCH, discards stale response, and stays idle for reset", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    const h = createTestHarness({
      debounceMs: 25,
      savePatch: () => d1.promise,
    });

    try {
      h.edit("repliesEnabled", false, "immediate");
      h.edit("customInstructions", "Pending note", "debounced");
      expect(h.patches.length).toBe(1);

      let settled = false;
      const cancelPromise = h.controller.cancelAndWaitForIdle().then(() => {
        settled = true;
      });

      await sleep(10);
      expect(settled).toBe(false);

      // Resolve the old in-flight PATCH after cancellation started
      const stale = cloneRuntimeSettings(h.data.saved);
      stale.repliesEnabled = false;
      d1.resolve(h.makeResponse(stale, ["repliesEnabled"]));

      await cancelPromise;
      expect(settled).toBe(true);

      // Stale response did NOT overwrite data.saved and pending debounce did NOT fire
      expect(h.data.saved.repliesEnabled).toBe(true);
      expect(h.patches.length).toBe(1);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "idle" });
      expect(h.controller.getSnapshot().isSaving).toBe(false);
      expect(h.controller.getSnapshot().hasPending).toBe(false);

      await sleep(40);
      expect(h.patches.length).toBe(1);
    } finally {
      h.db.close();
    }
  });

  test("needsClosingConfirmation toggles false once saved and clean", async () => {
    const h = createTestHarness({ debounceMs: 25 });
    try {
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);

      h.edit("maxContextChars", 140_000, "debounced");
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      await sleep(45);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);

      // Reverting back to saved value while debounced clears confirmation cleanly
      h.edit("maxContextChars", 120_000, "debounced");
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);
      h.edit("maxContextChars", 140_000, "debounced");
      expect(h.controller.getSnapshot().status).toEqual({ kind: "idle" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("ignores stale 400 fieldErrors when key was edited in flight and sends follow-up save", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    let callIdx = 0;

    const h = createTestHarness({
      debounceMs: 25,
      savePatch: (patch) => {
        if (callIdx++ === 0) {
          return d1.promise;
        }
        return Promise.resolve(h.store.update(patch));
      },
    });

    try {
      h.edit("model", "bad/model-slug", "immediate");
      expect(h.patches).toEqual([{ model: "bad/model-slug" }]);

      // User corrects the field while PATCH #1 is still in flight
      h.edit("model", "openai/gpt-4.1-mini", "immediate");
      expect(h.patches.length).toBe(1);

      // PATCH #1 rejects with stale 400 fieldErrors for the older value
      d1.reject(
        new ApiError(400, "Validation failed", "validation_error", {
          model: "Unknown OpenRouter model slug.",
        }),
      );
      await sleep(10);

      // Stale error was ignored and follow-up PATCH persisted the newer valid value
      expect(h.getServerErrors()).toEqual({});
      expect(h.patches).toEqual([
        { model: "bad/model-slug" },
        { model: "openai/gpt-4.1-mini" },
      ]);
      expect(h.data.saved.model).toBe("openai/gpt-4.1-mini");
      expect(h.data.draft.model).toBe("openai/gpt-4.1-mini");
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("emits isSaving=true whenever status.kind is saving and blocks re-entrant PATCH", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    let reentrantAttempted = false;

    const h = createTestHarness({
      debounceMs: 25,
      savePatch: () => d1.promise,
      onStateChange: (snapshot, controller) => {
        if (snapshot.status.kind === "saving") {
          expect(snapshot.isSaving).toBe(true);
          if (!reentrantAttempted) {
            reentrantAttempted = true;
            h.data.draft.imagesEnabled = false;
            controller.notifyDraftChange("imagesEnabled", "immediate");
            controller.flush();
          }
        }
      },
    });

    try {
      h.edit("repliesEnabled", false, "immediate");
      expect(reentrantAttempted).toBe(true);
      expect(h.patches).toEqual([{ repliesEnabled: false }]);

      const s1 = cloneRuntimeSettings(h.data.saved);
      s1.repliesEnabled = false;
      d1.resolve(h.makeResponse(s1, ["repliesEnabled"]));
      await sleep(5);

      const savingSnapshots = h.snapshots.filter(
        (snap) => snap.status.kind === "saving",
      );
      expect(savingSnapshots.length).toBeGreaterThanOrEqual(1);
      for (const snap of savingSnapshots) {
        expect(snap.isSaving).toBe(true);
      }
      expect(h.patches.length).toBe(2);
    } finally {
      h.db.close();
    }
  });

  test("flush() while PATCH is in flight sends pending debounced edit immediately after resolve", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    const d2 = createDeferred<AdminSettingsResponse>();
    const calls = [d1, d2];
    let callIdx = 0;

    const h = createTestHarness({
      debounceMs: 500,
      savePatch: () => calls[callIdx++]!.promise,
    });

    try {
      h.edit("repliesEnabled", false, "immediate");
      expect(h.patches.length).toBe(1);

      h.edit("customInstructions", "Flush immediately", "debounced");
      h.controller.flush();

      // Still serialized behind PATCH #1
      expect(h.patches.length).toBe(1);
      expect(h.controller.getSnapshot().hasPending).toBe(true);

      const s1 = cloneRuntimeSettings(h.data.saved);
      s1.repliesEnabled = false;
      d1.resolve(h.makeResponse(s1, ["repliesEnabled"]));
      await sleep(10);

      // Fires immediately without waiting for the 500ms debounce
      expect(h.patches).toEqual([
        { repliesEnabled: false },
        { customInstructions: "Flush immediately" },
      ]);

      const s2 = cloneRuntimeSettings(s1);
      s2.customInstructions = "Flush immediately";
      d2.resolve(h.makeResponse(s2, ["repliesEnabled", "customInstructions"]));
      await sleep(5);

      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().hasPending).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("flush() on an invalid debounced edit enters invalid immediately and saves once fixed", async () => {
    const h = createTestHarness({ debounceMs: 500 });
    try {
      h.edit("maxContextChars", 500, "debounced");
      expect(h.controller.getSnapshot().status).toEqual({ kind: "pending" });

      h.controller.flush();
      expect(h.patches.length).toBe(0);
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      h.edit("maxContextChars", 95_000, "debounced");
      expect(h.controller.getSnapshot().status).toEqual({ kind: "pending" });

      h.controller.flush();
      expect(h.patches).toEqual([{ maxContextChars: 95_000 }]);
      await sleep(5);

      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("server fieldErrors on key A keeps blocking PATCH while editing key B until key A is edited", async () => {
    let failModel = true;
    const h = createTestHarness({
      debounceMs: 25,
      savePatch: async (patch) => {
        if (failModel) {
          throw new ApiError(400, "Validation failed", "validation_error", {
            model: "Unknown OpenRouter model slug.",
          });
        }
        return h.store.update(patch);
      },
    });

    try {
      h.edit("model", "bad/model-slug", "immediate");
      await sleep(5);

      expect(h.patches.length).toBe(1);
      expect(h.getServerErrors()).toEqual({
        model: "Unknown OpenRouter model slug.",
      });
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });

      // Editing an unrelated key B must NOT clear key A's server error or send a PATCH
      h.edit("repliesEnabled", false, "immediate");
      expect(h.patches.length).toBe(1);
      expect(h.getServerErrors()).toEqual({
        model: "Unknown OpenRouter model slug.",
      });
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });

      // Editing key A clears the server error and sends both pending edits
      failModel = false;
      h.edit("model", "openai/gpt-4.1-mini", "immediate");
      await sleep(5);

      expect(h.patches).toEqual([
        { model: "bad/model-slug" },
        { model: "openai/gpt-4.1-mini", repliesEnabled: false },
      ]);
      expect(h.getServerErrors()).toEqual({});
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
    } finally {
      h.db.close();
    }
  });

  test("clones array settings when syncing draft from saved so draft and saved are not aliased", async () => {
    const h = createTestHarness({ debounceMs: 25 });
    try {
      h.edit("allowedChatIds", [-1001234567890], "immediate");
      await sleep(5);

      expect(h.data.saved.allowedChatIds).toEqual([-1001234567890]);
      expect(h.data.draft.allowedChatIds).toEqual([-1001234567890]);
      expect(h.data.draft.allowedChatIds).not.toBe(h.data.saved.allowedChatIds);

      h.data.draft.allowedChatIds.push(-1009999999999);
      expect(h.data.saved.allowedChatIds).toEqual([-1001234567890]);

      h.edit("allowedUserIds", [123456789], "immediate");
      await sleep(5);

      expect(h.data.saved.allowedUserIds).toEqual([123456789]);
      expect(h.data.draft.allowedUserIds).toEqual([123456789]);
      expect(h.data.draft.allowedUserIds).not.toBe(h.data.saved.allowedUserIds);

      h.data.draft.allowedUserIds.push(987654321);
      expect(h.data.saved.allowedUserIds).toEqual([123456789]);
    } finally {
      h.db.close();
    }
  });

  test("resync() restores dirty error or invalid state after cancelAndWaitForIdle()", async () => {
    const h = createTestHarness({ debounceMs: 500 });
    try {
      // Dirty valid draft -> cancel -> resync() surfaces Retry error state
      h.edit("customInstructions", "Pending note", "debounced");
      await h.controller.cancelAndWaitForIdle();
      expect(h.controller.getSnapshot().status).toEqual({ kind: "idle" });

      h.controller.resync();
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "error",
        message: "Unsaved changes.",
      });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      // Invalid draft -> cancel -> resync() surfaces invalid state
      h.edit("maxContextChars", 500, "debounced");
      await h.controller.cancelAndWaitForIdle();
      h.controller.resync();
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });

      // Clean draft -> resync() stays idle
      h.data.draft = cloneRuntimeSettings(h.data.saved);
      h.controller.resync();
      expect(h.controller.getSnapshot().status).toEqual({ kind: "idle" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("gates unknown model IDs against OpenRouter catalog and recovers once a valid model ID is entered", async () => {
    const validIds = new Set([
      "openai/gpt-5.4-mini",
      "anthropic/claude-sonnet-4.6",
    ]);
    const h = createTestHarness({
      debounceMs: 25,
      modelCatalogStatus: "ready",
      modelCatalog: [
        {
          id: "openai/gpt-5.4-mini",
          name: "OpenAI: GPT-5.4 Mini",
          contextLength: 400_000,
          supportsImages: true,
        },
        {
          id: "anthropic/claude-sonnet-4.6",
          name: "Anthropic: Claude Sonnet 4.6",
          contextLength: 1_000_000,
          supportsImages: true,
        },
      ],
      getValidModelIds: () => validIds,
    });

    try {
      h.edit("model", "unknown/not-in-catalog", "debounced");
      await sleep(45);

      expect(h.patches.length).toBe(0);
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      // Selecting or typing a valid catalog model recovers and persists immediately
      h.edit("model", "anthropic/claude-sonnet-4.6", "immediate");
      await sleep(5);

      expect(h.patches).toEqual([{ model: "anthropic/claude-sonnet-4.6" }]);
      expect(h.data.saved.model).toBe("anthropic/claude-sonnet-4.6");
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test("deferred mode stays pending without firing invalid status until flush or immediate selection", async () => {
    const validIds = new Set([
      "openai/gpt-5.4-mini",
      "anthropic/claude-sonnet-4.6",
    ]);
    const h = createTestHarness({
      debounceMs: 25,
      modelCatalogStatus: "ready",
      getValidModelIds: () => validIds,
    });

    try {
      h.edit("model", "claude", "deferred");
      await sleep(50);

      expect(h.patches.length).toBe(0);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "pending" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);

      // Flushing validates and surfaces invalid status
      h.controller.flush();
      expect(h.patches.length).toBe(0);
      expect(h.controller.getSnapshot().status).toEqual({
        kind: "invalid",
        errorCount: 1,
      });

      // Selecting a catalog option immediately persists
      h.edit("model", "anthropic/claude-sonnet-4.6", "immediate");
      await sleep(5);

      expect(h.patches).toEqual([{ model: "anthropic/claude-sonnet-4.6" }]);
      expect(h.controller.getSnapshot().status).toEqual({ kind: "saved" });
      expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);
    } finally {
      h.db.close();
    }
  });
});
