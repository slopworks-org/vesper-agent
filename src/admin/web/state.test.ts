import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { RuntimeSettingsStore } from "../settings-store.ts";
import type { AdminModelInfo } from "../types.ts";
import {
  filterModelSuggestions,
  formatShortModelName,
  validateDraftSettings,
} from "./state.ts";

const TEST_MODELS: AdminModelInfo[] = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek: DeepSeek V4.1 Flash",
    contextLength: 128_000,
    supportsImages: false,
  },
  {
    id: "anthropic/claude-sonnet-4.6",
    name: "Anthropic: Claude Sonnet 4.6",
    contextLength: 1_000_000,
    supportsImages: true,
  },
  {
    id: "openai/gpt-5.4-mini",
    name: "OpenAI: GPT-5.4 Mini",
    contextLength: 400_000,
    supportsImages: true,
  },
  {
    id: "openai/gpt-5.4",
    name: "OpenAI: GPT-5.4",
    contextLength: 400_000,
    supportsImages: true,
  },
  {
    id: "google/gemini-2.5-flash",
    name: "Google: Gemini 2.5 Flash",
    contextLength: 1_048_576,
    supportsImages: true,
  },
];

describe("formatShortModelName", () => {
  test("strips provider prefix and preserves bare model strings", () => {
    expect(formatShortModelName("anthropic/claude-sonnet-4.6")).toBe(
      "claude-sonnet-4.6",
    );
    expect(formatShortModelName("deepseek/deepseek-v4.1-flash")).toBe(
      "deepseek-v4.1-flash",
    );
    expect(formatShortModelName("custom-model")).toBe("custom-model");
  });
});

describe("filterModelSuggestions", () => {
  test("returns up to limit in catalog order when query is empty", () => {
    expect(filterModelSuggestions(TEST_MODELS, "", 3)).toEqual(
      TEST_MODELS.slice(0, 3),
    );
    expect(filterModelSuggestions(TEST_MODELS, "   ", 10)).toEqual(TEST_MODELS);
  });

  test("ranks exact ID, prefix, name, slug-after-slash, and multi-token matches", () => {
    const exactFirst = filterModelSuggestions(TEST_MODELS, "openai/gpt-5.4");
    expect(exactFirst.map((m) => m.id)).toEqual([
      "openai/gpt-5.4",
      "openai/gpt-5.4-mini",
    ]);

    const slugPrefix = filterModelSuggestions(TEST_MODELS, "claude-sonnet");
    expect(slugPrefix.map((m) => m.id)).toEqual([
      "anthropic/claude-sonnet-4.6",
    ]);

    const multiToken = filterModelSuggestions(TEST_MODELS, "google flash");
    expect(multiToken.map((m) => m.id)).toEqual(["google/gemini-2.5-flash"]);
  });

  test("respects result limit", () => {
    const limited = filterModelSuggestions(TEST_MODELS, "flash", 1);
    expect(limited).toHaveLength(1);
    expect(limited[0]?.id).toBe("deepseek/deepseek-v4.1-flash");
  });
});

function makeDraft() {
  const db = new Database(":memory:");
  const store = new RuntimeSettingsStore(db);
  const settings = store.getSnapshot().settings;
  db.close();
  return settings;
}

describe("validateDraftSettings model catalog validation", () => {
  test("rejects unknown model and compactionModel when validModelIds is provided", () => {
    const validModelIds = new Set(TEST_MODELS.map((m) => m.id));
    const draft = makeDraft();
    draft.model = "unknown/nonexistent-model";
    draft.compactionModel = "unknown/bad-compaction";

    const errors = validateDraftSettings(draft, { validModelIds });
    expect(errors.model).toBe("Unknown OpenRouter model ID.");
    expect(errors.compactionModel).toBe("Unknown OpenRouter model ID.");
  });

  test("accepts known models and compactionModel: null", () => {
    const validModelIds = new Set(TEST_MODELS.map((m) => m.id));
    const draft = makeDraft();
    draft.model = "anthropic/claude-sonnet-4.6";
    draft.compactionModel = null;

    expect(validateDraftSettings(draft, { validModelIds })).toEqual({});

    draft.compactionModel = "google/gemini-2.5-flash";
    expect(validateDraftSettings(draft, { validModelIds })).toEqual({});
  });

  test("falls back to syntax validation when validModelIds is null or undefined", () => {
    const draft = makeDraft();
    draft.model = "custom/not-in-catalog";
    draft.compactionModel = "custom/other";

    expect(validateDraftSettings(draft)).toEqual({});
    expect(validateDraftSettings(draft, { validModelIds: null })).toEqual({});

    draft.model = "invalid model with spaces";
    expect(
      validateDraftSettings(draft, { validModelIds: null }).model,
    ).toBeDefined();
  });

  test("allows unchanged legacy saved.model and saved.compactionModel absent from catalog, while rejecting unknown edits", () => {
    const validModelIds = new Set(TEST_MODELS.map((m) => m.id));
    const saved = makeDraft();
    saved.model = "legacy/delisted-model";
    saved.compactionModel = "legacy/delisted-compaction";

    const draft = {
      ...saved,
      allowedChatIds: [...saved.allowedChatIds],
      allowedUserIds: [...saved.allowedUserIds],
    };

    // Unchanged delisted values should not block saving unrelated settings.
    draft.maxContextChars = 50_000;
    expect(validateDraftSettings(draft, { validModelIds, saved })).toEqual({});

    // Editing model or compactionModel to another unknown slug is rejected.
    draft.model = "unknown/edited-model";
    draft.compactionModel = "unknown/edited-compaction";
    const errors = validateDraftSettings(draft, { validModelIds, saved });
    expect(errors.model).toBe("Unknown OpenRouter model ID.");
    expect(errors.compactionModel).toBe("Unknown OpenRouter model ID.");

    // Enabling compactionModel from saved null to an unknown slug is rejected.
    saved.compactionModel = null;
    expect(
      validateDraftSettings(draft, { validModelIds, saved }).compactionModel,
    ).toBe("Unknown OpenRouter model ID.");
  });
});
