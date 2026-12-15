import {
  createInputRow,
  createSection,
  createStepperRow,
  createToggleRow,
  el,
} from "../components.ts";
import type { ScreenContext } from "./context-types.ts";

const BYTES_PER_MIB = 1024 * 1024;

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

export function renderMediaScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { draft } = ctx.data;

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
