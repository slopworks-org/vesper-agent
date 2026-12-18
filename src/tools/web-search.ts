import { serverTool, type Tool } from "@openrouter/agent";

export interface WebSearchToolOptions {
  maxResults?: number | undefined;
  maxOutputChars?: number | undefined;
  maxUses?: number | undefined;
}

const MIN_MAX_RESULTS = 1;
const MAX_MAX_RESULTS = 10;
const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const MIN_MAX_CHARACTERS = 300;
const MAX_MAX_CHARACTERS = 2_000;

function clampInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const finite =
    value !== undefined && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.floor(finite)));
}

export function createWebSearchTool(options: WebSearchToolOptions = {}): Tool {
  const maxResults = clampInteger(
    options.maxResults,
    DEFAULT_MAX_RESULTS,
    MIN_MAX_RESULTS,
    MAX_MAX_RESULTS,
  );
  const rawMaxOutputChars =
    options.maxOutputChars !== undefined &&
    Number.isFinite(options.maxOutputChars)
      ? Math.max(0, Math.floor(options.maxOutputChars))
      : DEFAULT_MAX_OUTPUT_CHARS;
  const maxCharacters = Math.min(
    MAX_MAX_CHARACTERS,
    Math.max(
      MIN_MAX_CHARACTERS,
      Math.floor(rawMaxOutputChars / Math.max(1, maxResults)),
    ),
  );
  const maxUses =
    options.maxUses !== undefined && Number.isFinite(options.maxUses)
      ? Math.max(1, Math.floor(options.maxUses))
      : undefined;

  return serverTool({
    type: "openrouter:web_search",
    parameters: {
      engine: "auto",
      maxResults,
      maxCharacters,
      ...(maxUses !== undefined ? { maxUses } : {}),
    },
  });
}
