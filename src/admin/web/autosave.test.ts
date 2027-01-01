import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeSettingKey, RuntimeSettings } from "../settings-store.ts";
import { RuntimeSettingsStore } from "../settings-store.ts";
import type { AdminModelInfo, AdminSettingsResponse } from "../types.ts";
import { ApiError } from "./api.ts";
import {
  type AutosaveSnapshot,
  type AutosaveStatus,
  createAutosaveController,
} from "./autosave.ts";
import {
  type AppData,
  cloneRuntimeSettings,
  createInitialAppData,
} from "./state.ts";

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

function createDeferredQueue(count: number) {
  const deferreds = Array.from({ length: count }, () =>
    createDeferred<AdminSettingsResponse>(),
  );
  let idx = 0;
  return { deferreds, savePatch: () => deferreds[idx++]!.promise };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const openDbs: Database[] = [];
afterEach(() => {
  while (openDbs.length > 0) openDbs.pop()?.close();
});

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
  openDbs.push(db);
  const store = new RuntimeSettingsStore(db);
  const initial = store.getSnapshot();
  const data: AppData = createInitialAppData(initial, {
    coreInstructions: "Core",
    modelCatalog: options?.modelCatalog ?? [],
    modelCatalogStatus: options?.modelCatalogStatus ?? "idle",
  });

  let serverErrors: Record<string, string> = {};
  const snapshots: AutosaveSnapshot[] = [];
  const savedEvents: Array<{ overriddenKeysChanged: boolean }> = [];
  const patches: Array<Partial<RuntimeSettings>> = [];

  const controller = createAutosaveController({
    getData: () => data,
    getValidModelIds: options?.getValidModelIds,
    savePatch: async (patch) => {
      patches.push(patch);
      return options?.savePatch
        ? options.savePatch(patch)
        : store.update(patch);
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

  const makeResponse = (
    settings: RuntimeSettings,
    overriddenKeys: RuntimeSettingKey[],
  ): AdminSettingsResponse => ({
    settings: cloneRuntimeSettings(settings),
    defaults: cloneRuntimeSettings(initial.defaults),
    overriddenKeys,
  });

  const resolvePatch = async (
    deferred: Deferred<AdminSettingsResponse>,
    base: RuntimeSettings,
    changes: Partial<RuntimeSettings>,
    overriddenKeys: RuntimeSettingKey[],
    waitMs = 5,
  ): Promise<RuntimeSettings> => {
    const next = Object.assign(cloneRuntimeSettings(base), changes);
    deferred.resolve(makeResponse(next, overriddenKeys));
    await sleep(waitMs);
    return next;
  };

  const expectState = (
    status: AutosaveStatus,
    extra?: Partial<Omit<AutosaveSnapshot, "status">>,
  ) => {
    expect(controller.getSnapshot()).toMatchObject({ status, ...extra });
  };

  return {
    store,
    data,
    controller,
    edit,
    patches,
    snapshots,
    savedEvents,
    getServerErrors: () => serverErrors,
    makeResponse,
    resolvePatch,
    expectState,
  };
}

describe("createAutosaveController", () => {
  test("saves immediately for discrete controls and debounces rapid text/numeric edits", async () => {
    const h = createTestHarness({ debounceMs: 40 });
    h.edit("repliesEnabled", false, "immediate");
    expect(h.patches).toEqual([{ repliesEnabled: false }]);
    await sleep(5);
    h.expectState({ kind: "saved" });
    expect(h.savedEvents).toEqual([{ overriddenKeysChanged: true }]);

    h.edit("maxContextChars", 100_000, "debounced");
    h.expectState({ kind: "pending" });
    expect(h.patches).toHaveLength(1);

    await sleep(20);
    h.edit("maxContextChars", 150_000, "debounced");
    expect(h.patches).toHaveLength(1);

    await sleep(25);
    expect(h.patches).toHaveLength(1);

    await sleep(30);
    expect(h.patches).toEqual([
      { repliesEnabled: false },
      { maxContextChars: 150_000 },
    ]);
    h.expectState({ kind: "saved" });
    expect(h.data.saved.maxContextChars).toBe(150_000);
  });

  test("flushes pending debounced edits immediately on flush()", async () => {
    const h = createTestHarness({ debounceMs: 500 });
    h.edit("customInstructions", "Keep answers crisp", "debounced");
    expect(h.patches).toHaveLength(0);
    h.expectState({ kind: "pending" });

    h.controller.flush();
    expect(h.patches).toEqual([{ customInstructions: "Keep answers crisp" }]);
    await sleep(5);
    h.expectState({ kind: "saved" }, { hasPending: false });
  });

  test("blocks invalid drafts without calling savePatch and recovers automatically once valid", async () => {
    const h = createTestHarness({ debounceMs: 25 });
    h.edit("maxContextChars", 500, "debounced");
    await sleep(45);
    expect(h.patches).toHaveLength(0);
    expect(h.data.draft.maxContextChars).toBe(500);
    h.expectState(
      { kind: "invalid", errorCount: 1 },
      { needsClosingConfirmation: true },
    );

    h.edit("maxContextChars", 90_000, "debounced");
    h.expectState({ kind: "pending" });

    await sleep(45);
    expect(h.patches).toEqual([{ maxContextChars: 90_000 }]);
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });
  });

  test("serializes concurrent edits while a PATCH is in flight and coalesces follow-ups", async () => {
    const {
      deferreds: [d1, d2],
      savePatch,
    } = createDeferredQueue(2);
    const h = createTestHarness({ debounceMs: 30, savePatch });

    h.edit("repliesEnabled", false, "immediate");
    expect(h.patches).toHaveLength(1);
    expect(h.controller.getSnapshot().isSaving).toBe(true);

    h.edit("imagesEnabled", false, "immediate");
    h.edit("imageDetail", "high", "immediate");
    h.edit("maxImagesPerRequest", 3, "immediate");
    expect(h.patches).toHaveLength(1);
    expect(h.controller.getSnapshot().hasPending).toBe(true);

    const s1 = await h.resolvePatch(
      d1!,
      h.data.saved,
      { repliesEnabled: false },
      ["repliesEnabled"],
    );
    expect(h.patches).toEqual([
      { repliesEnabled: false },
      { imagesEnabled: false, imageDetail: "high", maxImagesPerRequest: 3 },
    ]);

    await h.resolvePatch(
      d2!,
      s1,
      { imagesEnabled: false, imageDetail: "high", maxImagesPerRequest: 3 },
      ["repliesEnabled", "imagesEnabled", "imageDetail", "maxImagesPerRequest"],
    );
    h.expectState({ kind: "saved" }, { isSaving: false });
    expect(h.savedEvents).toEqual([{ overriddenKeysChanged: true }]);
  });

  test("preserves newer in-flight edits to the same key while syncing server-normalized untouched keys", async () => {
    const {
      deferreds: [d1, d2],
      savePatch,
    } = createDeferredQueue(2);
    const h = createTestHarness({ debounceMs: 30, savePatch });

    h.edit("customInstructions", "  hi  ", "debounced");
    h.edit("model", "openai/gpt-4.1-mini", "immediate");
    expect(h.patches).toEqual([
      { customInstructions: "  hi  ", model: "openai/gpt-4.1-mini" },
    ]);

    h.edit("model", "anthropic/claude-sonnet-4", "immediate");
    expect(h.patches).toHaveLength(1);

    const s1 = await h.resolvePatch(
      d1!,
      h.data.saved,
      { customInstructions: "hi", model: "openai/gpt-4.1-mini" },
      ["customInstructions", "model"],
    );
    expect(h.data.draft.model).toBe("anthropic/claude-sonnet-4");
    expect(h.data.draft.customInstructions).toBe("hi");
    expect(h.patches).toEqual([
      { customInstructions: "  hi  ", model: "openai/gpt-4.1-mini" },
      { model: "anthropic/claude-sonnet-4" },
    ]);

    await h.resolvePatch(d2!, s1, { model: "anthropic/claude-sonnet-4" }, [
      "customInstructions",
      "model",
    ]);
    expect(h.patches).toHaveLength(2);
    h.expectState({ kind: "saved" });
  });

  test("waits for debounce window when debounced edit happens during an earlier in-flight PATCH", async () => {
    const {
      deferreds: [d1, d2],
      savePatch,
    } = createDeferredQueue(2);
    const h = createTestHarness({ debounceMs: 50, savePatch });

    h.edit("repliesEnabled", false, "immediate");
    expect(h.patches).toHaveLength(1);
    h.edit("customInstructions", "Drafting...", "debounced");

    const s1 = await h.resolvePatch(
      d1!,
      h.data.saved,
      { repliesEnabled: false },
      ["repliesEnabled"],
      10,
    );
    expect(h.patches).toHaveLength(1);
    h.expectState({ kind: "pending" }, { hasPending: true });

    await sleep(55);
    expect(h.patches).toEqual([
      { repliesEnabled: false },
      { customInstructions: "Drafting..." },
    ]);

    await h.resolvePatch(d2!, s1, { customInstructions: "Drafting..." }, [
      "repliesEnabled",
      "customInstructions",
    ]);
    h.expectState({ kind: "saved" });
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

    h.edit("model", "bad/model-slug", "immediate");
    await sleep(5);
    expect(h.data.draft.model).toBe("bad/model-slug");
    expect(h.getServerErrors()).toEqual({
      model: "Unknown OpenRouter model slug.",
    });
    h.expectState(
      { kind: "invalid", errorCount: 1 },
      { needsClosingConfirmation: true },
    );

    failNext = false;
    h.edit("model", "openai/gpt-4.1-mini", "immediate");
    expect(h.getServerErrors()).toEqual({});
    await sleep(5);
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });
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

    h.edit("repliesEnabled", false, "immediate");
    await sleep(5);
    expect(h.patches).toHaveLength(1);
    expect(h.data.draft.repliesEnabled).toBe(false);
    h.expectState(
      { kind: "error", message: "Service temporarily unavailable" },
      { needsClosingConfirmation: true },
    );

    h.controller.flush();
    await sleep(5);
    expect(h.patches).toHaveLength(1);

    shouldFail = false;
    h.controller.retry();
    await sleep(5);
    expect(h.patches).toHaveLength(2);
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });
  });

  test("cancelAndWaitForIdle awaits in-flight PATCH, discards stale response, and stays idle for reset", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    const h = createTestHarness({
      debounceMs: 25,
      savePatch: () => d1.promise,
    });

    h.edit("repliesEnabled", false, "immediate");
    h.edit("customInstructions", "Pending note", "debounced");
    expect(h.patches).toHaveLength(1);

    let settled = false;
    const cancelPromise = h.controller.cancelAndWaitForIdle().then(() => {
      settled = true;
    });
    await sleep(10);
    expect(settled).toBe(false);

    d1.resolve(
      h.makeResponse(
        Object.assign(cloneRuntimeSettings(h.data.saved), {
          repliesEnabled: false,
        }),
        ["repliesEnabled"],
      ),
    );
    await cancelPromise;
    expect(settled).toBe(true);
    expect(h.data.saved.repliesEnabled).toBe(true);
    expect(h.patches).toHaveLength(1);
    h.expectState({ kind: "idle" }, { isSaving: false, hasPending: false });

    await sleep(40);
    expect(h.patches).toHaveLength(1);
  });

  test("needsClosingConfirmation toggles false once saved and clean", async () => {
    const h = createTestHarness({ debounceMs: 25 });
    expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(false);

    h.edit("maxContextChars", 140_000, "debounced");
    expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);
    await sleep(45);
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });

    h.edit("maxContextChars", 120_000, "debounced");
    expect(h.controller.getSnapshot().needsClosingConfirmation).toBe(true);
    h.edit("maxContextChars", 140_000, "debounced");
    h.expectState({ kind: "idle" }, { needsClosingConfirmation: false });
  });

  test("ignores stale 400 fieldErrors when key was edited in flight and sends follow-up save", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    let callIdx = 0;
    const h = createTestHarness({
      debounceMs: 25,
      savePatch: (patch) =>
        callIdx++ === 0 ? d1.promise : Promise.resolve(h.store.update(patch)),
    });

    h.edit("model", "bad/model-slug", "immediate");
    expect(h.patches).toEqual([{ model: "bad/model-slug" }]);
    h.edit("model", "openai/gpt-4.1-mini", "immediate");
    expect(h.patches).toHaveLength(1);

    d1.reject(
      new ApiError(400, "Validation failed", "validation_error", {
        model: "Unknown OpenRouter model slug.",
      }),
    );
    await sleep(10);

    expect(h.getServerErrors()).toEqual({});
    expect(h.patches).toEqual([
      { model: "bad/model-slug" },
      { model: "openai/gpt-4.1-mini" },
    ]);
    expect(h.data.saved.model).toBe("openai/gpt-4.1-mini");
    expect(h.data.draft.model).toBe("openai/gpt-4.1-mini");
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });
  });

  test("emits isSaving=true whenever status.kind is saving and blocks re-entrant PATCH", async () => {
    const d1 = createDeferred<AdminSettingsResponse>();
    let reentrant = false;
    const h = createTestHarness({
      debounceMs: 25,
      savePatch: () => d1.promise,
      onStateChange: (snapshot, controller) => {
        if (snapshot.status.kind === "saving") {
          expect(snapshot.isSaving).toBe(true);
          if (!reentrant) {
            reentrant = true;
            h.data.draft.imagesEnabled = false;
            controller.notifyDraftChange("imagesEnabled", "immediate");
            controller.flush();
          }
        }
      },
    });

    h.edit("repliesEnabled", false, "immediate");
    expect(reentrant).toBe(true);
    expect(h.patches).toEqual([{ repliesEnabled: false }]);

    await h.resolvePatch(d1, h.data.saved, { repliesEnabled: false }, [
      "repliesEnabled",
    ]);
    const saving = h.snapshots.filter((s) => s.status.kind === "saving");
    expect(saving.length).toBeGreaterThanOrEqual(1);
    for (const s of saving) expect(s.isSaving).toBe(true);
    expect(h.patches).toHaveLength(2);
  });

  test("flush() while PATCH is in flight sends pending debounced edit immediately after resolve", async () => {
    const {
      deferreds: [d1, d2],
      savePatch,
    } = createDeferredQueue(2);
    const h = createTestHarness({ debounceMs: 500, savePatch });

    h.edit("repliesEnabled", false, "immediate");
    expect(h.patches).toHaveLength(1);
    h.edit("customInstructions", "Flush immediately", "debounced");
    h.controller.flush();
    expect(h.patches).toHaveLength(1);
    expect(h.controller.getSnapshot().hasPending).toBe(true);

    const s1 = await h.resolvePatch(
      d1!,
      h.data.saved,
      { repliesEnabled: false },
      ["repliesEnabled"],
      10,
    );
    expect(h.patches).toEqual([
      { repliesEnabled: false },
      { customInstructions: "Flush immediately" },
    ]);

    await h.resolvePatch(d2!, s1, { customInstructions: "Flush immediately" }, [
      "repliesEnabled",
      "customInstructions",
    ]);
    h.expectState({ kind: "saved" }, { hasPending: false });
  });

  test("flush() on an invalid debounced edit enters invalid immediately and saves once fixed", async () => {
    const h = createTestHarness({ debounceMs: 500 });
    h.edit("maxContextChars", 500, "debounced");
    h.expectState({ kind: "pending" });

    h.controller.flush();
    expect(h.patches).toHaveLength(0);
    h.expectState(
      { kind: "invalid", errorCount: 1 },
      { needsClosingConfirmation: true },
    );

    h.edit("maxContextChars", 95_000, "debounced");
    h.expectState({ kind: "pending" });

    h.controller.flush();
    expect(h.patches).toEqual([{ maxContextChars: 95_000 }]);
    await sleep(5);
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });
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

    h.edit("model", "bad/model-slug", "immediate");
    await sleep(5);
    expect(h.patches).toHaveLength(1);
    expect(h.getServerErrors()).toEqual({
      model: "Unknown OpenRouter model slug.",
    });
    h.expectState({ kind: "invalid", errorCount: 1 });

    h.edit("repliesEnabled", false, "immediate");
    expect(h.patches).toHaveLength(1);
    expect(h.getServerErrors()).toEqual({
      model: "Unknown OpenRouter model slug.",
    });
    h.expectState({ kind: "invalid", errorCount: 1 });

    failModel = false;
    h.edit("model", "openai/gpt-4.1-mini", "immediate");
    await sleep(5);
    expect(h.patches).toEqual([
      { model: "bad/model-slug" },
      { model: "openai/gpt-4.1-mini", repliesEnabled: false },
    ]);
    expect(h.getServerErrors()).toEqual({});
    h.expectState({ kind: "saved" });
  });

  test("clones array and map settings when syncing draft from saved so draft and saved are not aliased", async () => {
    const h = createTestHarness({ debounceMs: 25 });
    for (const [key, val, extra] of [
      ["allowedChatIds", [-1001234567890], -1009999999999],
      ["allowedUserIds", [123456789], 987654321],
    ] as const) {
      h.edit(key, [...val], "immediate");
      await sleep(5);
      expect(h.data.saved[key]).toEqual([...val]);
      expect(h.data.draft[key]).toEqual([...val]);
      expect(h.data.draft[key]).not.toBe(h.data.saved[key]);
      h.data.draft[key].push(extra);
      expect(h.data.saved[key]).toEqual([...val]);
    }

    h.edit(
      "chatAccessRules",
      {
        "-1001234567890": { mode: "allowlist", userIds: [123456789] },
      },
      "immediate",
    );
    await sleep(5);
    expect(h.data.saved.chatAccessRules).toEqual({
      "-1001234567890": { mode: "allowlist", userIds: [123456789] },
    });
    expect(h.data.draft.chatAccessRules).toEqual({
      "-1001234567890": { mode: "allowlist", userIds: [123456789] },
    });
    expect(h.data.draft.chatAccessRules).not.toBe(h.data.saved.chatAccessRules);
    const draftRule = h.data.draft.chatAccessRules["-1001234567890"]!;
    const savedRule = h.data.saved.chatAccessRules["-1001234567890"]!;
    expect(draftRule).not.toBe(savedRule);
    if (draftRule.mode === "allowlist") {
      draftRule.userIds.push(987654321);
    }
    expect(h.data.saved.chatAccessRules["-1001234567890"]).toEqual({
      mode: "allowlist",
      userIds: [123456789],
    });
  });

  test("resync() restores dirty error or invalid state after cancelAndWaitForIdle()", async () => {
    const h = createTestHarness({ debounceMs: 500 });
    h.edit("customInstructions", "Pending note", "debounced");
    await h.controller.cancelAndWaitForIdle();
    h.expectState({ kind: "idle" });

    h.controller.resync();
    h.expectState(
      { kind: "error", message: "Unsaved changes." },
      { needsClosingConfirmation: true },
    );

    h.edit("maxContextChars", 500, "debounced");
    await h.controller.cancelAndWaitForIdle();
    h.controller.resync();
    h.expectState({ kind: "invalid", errorCount: 1 });

    h.data.draft = cloneRuntimeSettings(h.data.saved);
    h.controller.resync();
    h.expectState({ kind: "idle" }, { needsClosingConfirmation: false });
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

    h.edit("model", "unknown/not-in-catalog", "debounced");
    await sleep(45);
    expect(h.patches).toHaveLength(0);
    h.expectState(
      { kind: "invalid", errorCount: 1 },
      { needsClosingConfirmation: true },
    );

    h.edit("model", "anthropic/claude-sonnet-4.6", "immediate");
    await sleep(5);
    expect(h.patches).toEqual([{ model: "anthropic/claude-sonnet-4.6" }]);
    expect(h.data.saved.model).toBe("anthropic/claude-sonnet-4.6");
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });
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

    h.edit("model", "claude", "deferred");
    await sleep(50);
    expect(h.patches).toHaveLength(0);
    h.expectState({ kind: "pending" }, { needsClosingConfirmation: true });

    h.controller.flush();
    expect(h.patches).toHaveLength(0);
    h.expectState({ kind: "invalid", errorCount: 1 });

    h.edit("model", "anthropic/claude-sonnet-4.6", "immediate");
    await sleep(5);
    expect(h.patches).toEqual([{ model: "anthropic/claude-sonnet-4.6" }]);
    h.expectState({ kind: "saved" }, { needsClosingConfirmation: false });
  });
});
