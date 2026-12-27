import { describe, expect, test } from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminModelInfo } from "../../types.ts";
import { renderHomeScreen } from "./home.ts";
import { cleanupMediaScreen, renderMediaScreen } from "./media.ts";
import {
  createMockScreenContext,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";

installMockDom(undefined, cleanupMediaScreen);

function createHarness(options?: {
  settings?: Partial<RuntimeSettings>;
  modelCatalog?: AdminModelInfo[];
  modelCatalogStatus?: "idle" | "loading" | "ready" | "unavailable";
  transcriptionModels?: AdminModelInfo[];
  transcriptionModelsStatus?: "idle" | "loading" | "ready" | "unavailable";
}) {
  const loadModelCatalogCalls: Array<{ force?: boolean } | undefined> = [];
  const loadTranscriptionModelsCalls: Array<{ force?: boolean } | undefined> =
    [];
  let root: MockElement | undefined;

  const { ctx, updates } = createMockScreenContext({
    settings: options?.settings,
    data: {
      modelCatalog: options?.modelCatalog ?? [],
      modelCatalogStatus: options?.modelCatalogStatus ?? "ready",
      transcriptionModels: options?.transcriptionModels ?? [],
      transcriptionModelsStatus: options?.transcriptionModelsStatus ?? "ready",
    },
    onRerender: () => {
      root = renderMediaScreen(ctx) as unknown as MockElement;
    },
    overrides: {
      loadModelCatalog: async (opts) => {
        loadModelCatalogCalls.push(opts);
      },
      loadTranscriptionModels: async (opts) => {
        loadTranscriptionModelsCalls.push(opts);
      },
    },
  });

  root = renderMediaScreen(ctx) as unknown as MockElement;
  return {
    ctx,
    getRoot: () => root!,
    updates,
    loadModelCatalogCalls,
    loadTranscriptionModelsCalls,
  };
}

describe("renderMediaScreen voice messages section", () => {
  test("merges dedicated STT models and audio-capable general models while excluding text-only models", () => {
    const h = createHarness({
      modelCatalog: [
        {
          id: "deepseek/deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          contextLength: 128_000,
          supportsImages: false,
          inputModalities: ["text"],
        },
        {
          id: "google/gemini-3.1-flash-lite",
          name: "Google: Gemini 3.1 Flash Lite",
          contextLength: 1_048_576,
          supportsImages: true,
          inputModalities: ["text", "image", "audio"],
        },
      ],
      transcriptionModels: [
        {
          id: "openai/gpt-4o-mini-transcribe",
          name: "OpenAI: GPT-4o Mini Transcribe",
          contextLength: 16_000,
          supportsImages: false,
          inputModalities: ["audio"],
        },
      ],
    });

    const input = h
      .getRoot()
      .querySelector('input[data-field-key="transcriptionModel"]');
    expect(input).not.toBeNull();
    expect(input?.value).toBe("google/gemini-3.1-flash-lite");

    // Clear and open suggestions to inspect all merged audio/STT options
    input!.value = "";
    input!.dispatch("input");
    const options = h.getRoot().querySelectorAll("button.tg-model-option");
    const optionIds = options.map(
      (opt) => opt.querySelector(".tg-model-option-id")?.textContent,
    );
    expect(optionIds).toEqual([
      "openai/gpt-4o-mini-transcribe",
      "google/gemini-3.1-flash-lite",
    ]);

    // Dedicated STT model displays STT tag
    expect(options[0]?.textContent).toContain("STT");

    // Clicking STT option saves immediately
    options[0]!.click();
    expect(h.ctx.data.draft.transcriptionModel).toBe(
      "openai/gpt-4o-mini-transcribe",
    );
    expect(h.updates.at(-1)).toEqual({
      key: "transcriptionModel",
      value: "openai/gpt-4o-mini-transcribe",
      save: "immediate",
    });
    // Passive Voice Lookback row has top separator styling below the combobox
    const lookbackRow = h
      .getRoot()
      .querySelectorAll(".tg-row")
      .find((row) => row.textContent.includes("Passive Voice Lookback"));
    expect(lookbackRow?.classList.contains("tg-model-provider-row")).toBe(true);
  });

  test("avoids false catalog warning while one catalog is loading or unavailable and shows Retry for partial failures", () => {
    const audioGeneralModel: AdminModelInfo = {
      id: "google/gemini-3.1-flash-lite",
      name: "Google: Gemini 3.1 Flash Lite",
      contextLength: 1_048_576,
      supportsImages: true,
      inputModalities: ["text", "image", "audio"],
    };
    const sttModel: AdminModelInfo = {
      id: "openai/gpt-4o-mini-transcribe",
      name: "OpenAI: GPT-4o Mini Transcribe",
      contextLength: 16_000,
      supportsImages: false,
      inputModalities: ["audio"],
    };

    // 1. General catalog ready, dedicated STT catalog still loading -> no false warning, no Retry row
    const loadingPartial = createHarness({
      settings: { transcriptionModel: "openai/gpt-4o-mini-transcribe" },
      modelCatalog: [audioGeneralModel],
      modelCatalogStatus: "ready",
      transcriptionModels: [],
      transcriptionModelsStatus: "loading",
    });
    const loadingMeta = loadingPartial
      .getRoot()
      .querySelector(".tg-model-meta");
    expect(loadingMeta?.hidden).toBe(true);
    expect(loadingMeta?.textContent).not.toContain(
      "Not in current OpenRouter catalog",
    );
    expect(
      loadingPartial.getRoot().querySelector("button.tg-model-retry-btn"),
    ).toBeNull();

    // 2. General catalog ready, dedicated STT catalog unavailable -> no false warning, Retry reloads only STT catalog
    const sttFailed = createHarness({
      settings: { transcriptionModel: "openai/gpt-4o-mini-transcribe" },
      modelCatalog: [audioGeneralModel],
      modelCatalogStatus: "ready",
      transcriptionModels: [],
      transcriptionModelsStatus: "unavailable",
    });
    const sttFailedMeta = sttFailed.getRoot().querySelector(".tg-model-meta");
    expect(sttFailedMeta?.hidden).toBe(true);
    expect(sttFailedMeta?.textContent).not.toContain(
      "Not in current OpenRouter catalog",
    );
    const sttRetryRow = sttFailed
      .getRoot()
      .querySelector(".tg-section-footer-row");
    expect(sttRetryRow).not.toBeNull();
    expect(sttRetryRow?.textContent).toContain("dedicated STT");
    const sttRetryBtn = sttFailed
      .getRoot()
      .querySelector("button.tg-model-retry-btn");
    expect(sttRetryBtn).not.toBeNull();
    sttRetryBtn!.click();
    expect(sttFailed.loadModelCatalogCalls).toEqual([]);
    expect(sttFailed.loadTranscriptionModelsCalls).toEqual([{ force: true }]);

    // 3. General catalog unavailable, dedicated STT catalog ready -> Retry reloads only general catalog
    const generalFailed = createHarness({
      settings: { transcriptionModel: "google/gemini-3.1-flash-lite" },
      modelCatalog: [],
      modelCatalogStatus: "unavailable",
      transcriptionModels: [sttModel],
      transcriptionModelsStatus: "ready",
    });
    const generalFailedMeta = generalFailed
      .getRoot()
      .querySelector(".tg-model-meta");
    expect(generalFailedMeta?.hidden).toBe(true);
    const generalRetryRow = generalFailed
      .getRoot()
      .querySelector(".tg-section-footer-row");
    expect(generalRetryRow?.textContent).toContain("general model catalog");
    const generalRetryBtn = generalFailed
      .getRoot()
      .querySelector("button.tg-model-retry-btn");
    expect(generalRetryBtn).not.toBeNull();
    generalRetryBtn!.click();
    expect(generalFailed.loadModelCatalogCalls).toEqual([{ force: true }]);
    expect(generalFailed.loadTranscriptionModelsCalls).toEqual([]);

    // 4. Both catalogs ready and saved model missing from both -> shows catalog warning
    const completeMissing = createHarness({
      settings: { transcriptionModel: "legacy/removed-stt-model" },
      modelCatalog: [audioGeneralModel],
      modelCatalogStatus: "ready",
      transcriptionModels: [sttModel],
      transcriptionModelsStatus: "ready",
    });
    const completeMeta = completeMissing
      .getRoot()
      .querySelector(".tg-model-meta");
    expect(completeMeta?.hidden).toBe(false);
    expect(completeMeta?.textContent).toBe("Not in current OpenRouter catalog");
  });

  test("summarizes Vision and Voice states on the Home screen Media & Vision row", () => {
    const h = createHarness({
      settings: { imagesEnabled: true, audioEnabled: true },
    });
    const homeBothOn = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeBothOn.textContent).toContain("Img · Voice");

    h.ctx.data.draft.audioEnabled = false;
    const homeImagesOnly = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeImagesOnly.textContent).toContain("Media & VisionImages");

    h.ctx.data.draft.imagesEnabled = false;
    h.ctx.data.draft.audioEnabled = true;
    const homeVoiceOnly = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeVoiceOnly.textContent).toContain("Media & VisionVoice");

    h.ctx.data.draft.audioEnabled = false;
    const homeBothOff = renderHomeScreen(h.ctx) as unknown as MockElement;
    expect(homeBothOff.textContent).toContain("Media & VisionOff");
  });
});
