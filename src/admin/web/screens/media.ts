import type { AdminModelInfo } from "../../types.ts";
import {
  createInputRow,
  createSection,
  createStepperRow,
  createToggleRow,
  el,
} from "../components.ts";
import { createModelCombobox } from "../model-combobox.ts";
import type { AppData } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

const BYTES_PER_MIB = 1024 * 1024;

let screenAbortController: AbortController | null = null;

export function cleanupMediaScreen(): void {
  screenAbortController?.abort();
  screenAbortController = null;
}

function bytesToMbText(bytes: number): string {
  if (!Number.isFinite(bytes)) {
    return "";
  }
  const mb = bytes / BYTES_PER_MIB;
  return Number.isInteger(mb)
    ? String(mb)
    : mb.toFixed(2).replace(/\.?0+$/, "");
}

function mbTextToBytes(raw: string): number {
  const cleaned = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    return Number.NaN;
  }
  return Math.round(Number(cleaned) * BYTES_PER_MIB);
}

function parseIntOrNaN(raw: string): number {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) {
    return Number.NaN;
  }
  return Number(cleaned);
}

function buildMergedTranscriptionCatalog(
  modelCatalog: readonly AdminModelInfo[],
  transcriptionModels: readonly AdminModelInfo[],
): {
  models: AdminModelInfo[];
  byId: Map<string, AdminModelInfo>;
  sttModelIds: Set<string>;
} {
  const models: AdminModelInfo[] = [];
  const byId = new Map<string, AdminModelInfo>();
  const sttModelIds = new Set<string>();

  for (const model of transcriptionModels) {
    if (byId.has(model.id)) {
      continue;
    }
    const modalities = model.inputModalities?.includes("audio")
      ? model.inputModalities
      : [...(model.inputModalities ?? []), "audio"];
    const enriched: AdminModelInfo = {
      ...model,
      inputModalities: modalities,
    };
    sttModelIds.add(enriched.id);
    byId.set(enriched.id, enriched);
    models.push(enriched);
  }

  for (const model of modelCatalog) {
    if (byId.has(model.id)) {
      continue;
    }
    if (!model.inputModalities?.includes("audio")) {
      continue;
    }
    byId.set(model.id, model);
    models.push(model);
  }

  return { models, byId, sttModelIds };
}

function resolveCombinedCatalogStatus(
  generalStatus: AppData["modelCatalogStatus"],
  transcriptionStatus: AppData["transcriptionModelsStatus"],
  mergedCount: number,
): AppData["modelCatalogStatus"] {
  if (mergedCount > 0) {
    return "ready";
  }
  if (generalStatus === "loading" || transcriptionStatus === "loading") {
    return "loading";
  }
  if (generalStatus === "ready" || transcriptionStatus === "ready") {
    return "ready";
  }
  if (
    generalStatus === "unavailable" &&
    transcriptionStatus === "unavailable"
  ) {
    return "unavailable";
  }
  return "idle";
}

export function renderMediaScreen(ctx: ScreenContext): HTMLElement {
  screenAbortController?.abort();
  screenAbortController = new AbortController();
  const signal = screenAbortController.signal;

  const container = el("div", "screen-inner");
  const {
    draft,
    modelCatalog,
    modelCatalogStatus,
    transcriptionModels,
    transcriptionModelsStatus,
  } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "Media & Vision"));

  // Master Vision Toggle
  container.appendChild(
    createSection({
      header: "Vision",
      rows: [
        createToggleRow({
          label: "Process Images",
          subtitle: "Send photos and stickers to the model",
          checked: draft.imagesEnabled,
          onChange: (checked) => {
            ctx.updateDraft("imagesEnabled", checked, { rerender: true });
          },
        }),
      ],
      footer: "When off, only captions and [photo] tags stay in context.",
    }),
  );

  // Voice Messages
  const mergedVoiceCatalog = buildMergedTranscriptionCatalog(
    modelCatalog,
    transcriptionModels,
  );
  const voiceCatalogStatus = resolveCombinedCatalogStatus(
    modelCatalogStatus,
    transcriptionModelsStatus,
    mergedVoiceCatalog.models.length,
  );
  const voiceError =
    ctx.errors.audioEnabled ??
    ctx.errors.transcriptionModel ??
    ctx.errors.passiveAudioLookbackCount;

  const voiceSection = createSection({
    header: "Voice Messages",
    rows: [
      createToggleRow({
        label: "Transcribe Voice Messages",
        subtitle: "Transcribe voice notes on demand when replying",
        checked: draft.audioEnabled,
        onChange: (checked) => {
          ctx.updateDraft("audioEnabled", checked, { rerender: true });
        },
      }),
    ],
    errorKeys: [
      "audioEnabled",
      "transcriptionModel",
      "passiveAudioLookbackCount",
    ],
    errorFooter: voiceError,
    footer:
      "0 transcribes only the triggering or replied-to voice note; higher values also transcribe up to N recent voice notes from the last 10 minutes.",
  });
  const voiceCard = voiceSection.querySelector(".tg-section") as HTMLElement;

  const transcriptionCombobox = createModelCombobox({
    field: "transcriptionModel",
    value: draft.transcriptionModel,
    getSavedValue: () => ctx.data.saved.transcriptionModel,
    placeholder: "google/gemini-3.1-flash-lite",
    catalog: mergedVoiceCatalog.models,
    catalogById: mergedVoiceCatalog.byId,
    catalogStatus: voiceCatalogStatus,
    catalogComplete:
      modelCatalogStatus === "ready" && transcriptionModelsStatus === "ready",
    initialError: ctx.errors.transcriptionModel,
    signal,
    ariaLabel: "Transcription models",
    loadingText: "Loading transcription models…",
    emptyText: "No matching audio or STT models",
    legendModalities: ["audio"],
    sttModelIds: mergedVoiceCatalog.sttModelIds,
    onValueChange: (val, save) => {
      ctx.updateDraft("transcriptionModel", val, {
        rerender: save === "immediate",
        save,
      });
    },
    onBlur: ctx.flushSave,
  });

  voiceCard.append(...transcriptionCombobox.elements);
  const lookbackRow = createStepperRow({
    label: "Passive Voice Lookback",
    value: draft.passiveAudioLookbackCount,
    min: 0,
    max: 5,
    onChange: (value) => {
      ctx.updateDraft("passiveAudioLookbackCount", value, { rerender: true });
    },
  });
  lookbackRow.classList.add("tg-model-provider-row");
  voiceCard.appendChild(lookbackRow);

  const generalCatalogUnavailable = modelCatalogStatus === "unavailable";
  const transcriptionCatalogUnavailable =
    transcriptionModelsStatus === "unavailable";
  if (generalCatalogUnavailable || transcriptionCatalogUnavailable) {
    const row = el("div", "tg-section-footer-row");
    const unavailableMessage =
      generalCatalogUnavailable && transcriptionCatalogUnavailable
        ? "OpenRouter transcription model catalog is unavailable. Basic model ID validation is active."
        : generalCatalogUnavailable
          ? "OpenRouter general model catalog is unavailable. Showing dedicated STT models only; basic model ID validation is active."
          : "OpenRouter dedicated STT model catalog is unavailable. Showing audio-capable models only; basic model ID validation is active.";
    row.appendChild(el("span", undefined, unavailableMessage));
    const retryBtn = el("button", "tg-model-retry-btn", "Retry");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      if (generalCatalogUnavailable) {
        void ctx.loadModelCatalog({ force: true });
      }
      if (transcriptionCatalogUnavailable) {
        void ctx.loadTranscriptionModels({ force: true });
      }
    });
    row.appendChild(retryBtn);
    voiceSection.appendChild(row);
  }

  container.appendChild(voiceSection);

  // Per-request limits
  const limitError =
    ctx.errors.maxImagesPerRequest ??
    ctx.errors.maxImageBytes ??
    ctx.errors.maxTotalImageBytesPerRequest ??
    ctx.errors.maxPhotoDimension;

  container.appendChild(
    createSection({
      header: "Per-Request Limits",
      rows: [
        createStepperRow({
          label: "Max Images / Request",
          value: draft.maxImagesPerRequest,
          min: 1,
          max: 20,
          onChange: (value) => {
            ctx.updateDraft("maxImagesPerRequest", value, { rerender: true });
          },
        }),
        createInputRow({
          label: "Max Single Image",
          fieldKey: "maxImageBytes",
          value: bytesToMbText(draft.maxImageBytes),
          unit: "MB",
          inputMode: "decimal",
          error: Boolean(ctx.errors.maxImageBytes),
          onInput: (val) => {
            ctx.updateDraft("maxImageBytes", mbTextToBytes(val));
          },
          onBlur: ctx.flushSave,
        }),
        createInputRow({
          label: "Max Total Payload",
          fieldKey: "maxTotalImageBytesPerRequest",
          value: bytesToMbText(draft.maxTotalImageBytesPerRequest),
          unit: "MB",
          inputMode: "decimal",
          error: Boolean(ctx.errors.maxTotalImageBytesPerRequest),
          onInput: (val) => {
            ctx.updateDraft("maxTotalImageBytesPerRequest", mbTextToBytes(val));
          },
          onBlur: ctx.flushSave,
        }),
        createInputRow({
          label: "Max Photo Dimension",
          fieldKey: "maxPhotoDimension",
          value: Number.isFinite(draft.maxPhotoDimension)
            ? String(draft.maxPhotoDimension)
            : "",
          unit: "px",
          inputMode: "numeric",
          error: Boolean(ctx.errors.maxPhotoDimension),
          onInput: (val) => {
            ctx.updateDraft("maxPhotoDimension", parseIntOrNaN(val));
          },
          onBlur: ctx.flushSave,
        }),
      ],
      errorKeys: [
        "maxImagesPerRequest",
        "maxImageBytes",
        "maxTotalImageBytesPerRequest",
        "maxPhotoDimension",
      ],
      errorFooter: limitError,
      footer:
        "Telegram caps downloads at 20 MB. Replied-to photos take priority.",
    }),
  );

  // Album Buffering
  const albumError =
    ctx.errors.mediaGroupDebounceMs ?? ctx.errors.mediaGroupMaxWaitMs;

  container.appendChild(
    createSection({
      header: "Album Buffering",
      rows: [
        createInputRow({
          label: "Album Debounce",
          fieldKey: "mediaGroupDebounceMs",
          value: Number.isFinite(draft.mediaGroupDebounceMs)
            ? String(draft.mediaGroupDebounceMs)
            : "",
          unit: "ms",
          inputMode: "numeric",
          error: Boolean(ctx.errors.mediaGroupDebounceMs),
          onInput: (val) => {
            ctx.updateDraft("mediaGroupDebounceMs", parseIntOrNaN(val));
          },
          onBlur: ctx.flushSave,
        }),
        createInputRow({
          label: "Album Max Wait",
          fieldKey: "mediaGroupMaxWaitMs",
          value: Number.isFinite(draft.mediaGroupMaxWaitMs)
            ? String(draft.mediaGroupMaxWaitMs)
            : "",
          unit: "ms",
          inputMode: "numeric",
          error: Boolean(ctx.errors.mediaGroupMaxWaitMs),
          onInput: (val) => {
            ctx.updateDraft("mediaGroupMaxWaitMs", parseIntOrNaN(val));
          },
          onBlur: ctx.flushSave,
        }),
      ],
      errorKeys: ["mediaGroupDebounceMs", "mediaGroupMaxWaitMs"],
      errorFooter: albumError,
      footer: "Wait window to group multi-photo albums into one turn.",
    }),
  );

  return container;
}
