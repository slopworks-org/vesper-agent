import type { AgentReasoningEffort } from "../agent.ts";
import { type Logger, serializeError } from "../log.ts";
import type { AdminModelInfo, AdminModelReasoningInfo } from "./types.ts";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const OPENROUTER_DECISION_MODELS_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=decisions";
export const OPENROUTER_TRANSCRIPTION_MODELS_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription";
const DEFAULT_MODELS_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MODELS_FETCH_TIMEOUT_MS = 8_000;

export type OpenRouterModelsLoader = () => Promise<AdminModelInfo[]>;

export interface FetchOpenRouterModelsOptions {
  fetchFn?: typeof fetch | undefined;
  url?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface OpenRouterModelCatalogOptions {
  loader?: OpenRouterModelsLoader | undefined;
  ttlMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  logger?: Logger | undefined;
}

export interface OpenRouterModelCatalogResult {
  models: AdminModelInfo[];
  idSet: ReadonlySet<string>;
  available: boolean;
  cachedAt: number | null;
}

type OpenRouterModelCatalog = {
  getCatalog: (getOptions?: {
    forceRefresh?: boolean | undefined;
  }) => Promise<OpenRouterModelCatalogResult>;
};

const REASONING_EFFORT_ORDER: readonly AgentReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const REASONING_EFFORT_SET = new Set<string>(REASONING_EFFORT_ORDER);

interface RawOpenRouterModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  architecture?: { input_modalities?: unknown } | null;
  reasoning?: Record<string, unknown> | null;
  supported_parameters?: unknown;
}

function parseReasoningEffortValue(raw: unknown): AgentReasoningEffort | null {
  const norm = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return REASONING_EFFORT_SET.has(norm) ? (norm as AgentReasoningEffort) : null;
}

function normalizeReasoningInfo(
  raw: unknown,
): AdminModelReasoningInfo | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== "object") return undefined;

  const r = raw as Record<string, unknown>;
  const mandatory = Boolean(r.mandatory);
  const rawDefaultEnabled =
    r.defaultEnabled !== undefined ? r.defaultEnabled : r.default_enabled;
  const rawDefaultEffort =
    r.defaultEffort !== undefined ? r.defaultEffort : r.default_effort;
  const rawSupported =
    r.supportedEfforts !== undefined ? r.supportedEfforts : r.supported_efforts;

  let supportedEfforts: AgentReasoningEffort[] | null = null;
  if (Array.isArray(rawSupported)) {
    const parsedSet = new Set<AgentReasoningEffort>();
    for (const item of rawSupported) {
      const parsed = parseReasoningEffortValue(item);
      if (parsed && (!mandatory || parsed !== "none")) parsedSet.add(parsed);
    }
    supportedEfforts = REASONING_EFFORT_ORDER.filter((e) => parsedSet.has(e));
  }

  return {
    mandatory,
    defaultEnabled:
      typeof rawDefaultEnabled === "boolean" ? rawDefaultEnabled : null,
    defaultEffort: parseReasoningEffortValue(rawDefaultEffort),
    supportedEfforts,
  };
}

function normalizeInputModalities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  for (const item of raw) {
    const norm = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (norm) seen.add(norm);
  }
  return [...seen];
}

function normalizeModelInfo(raw: {
  id: unknown;
  name?: unknown;
  contextLength?: unknown;
  supportsImages?: unknown;
  inputModalities?: unknown;
  reasoning?: unknown;
}): AdminModelInfo | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const name =
    typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const contextLength =
    typeof raw.contextLength === "number" &&
    Number.isFinite(raw.contextLength) &&
    raw.contextLength > 0
      ? Math.trunc(raw.contextLength)
      : null;
  const inputModalities = normalizeInputModalities(raw.inputModalities);
  const reasoning = normalizeReasoningInfo(raw.reasoning);

  return {
    id,
    name,
    contextLength,
    supportsImages:
      Boolean(raw.supportsImages) ||
      Boolean(inputModalities?.includes("image")),
    ...(inputModalities !== undefined ? { inputModalities } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

function deduplicateModels(items: readonly AdminModelInfo[]) {
  const models: AdminModelInfo[] = [];
  const idSet = new Set<string>();
  for (const item of items) {
    const normalized = normalizeModelInfo(item);
    if (!normalized || idSet.has(normalized.id)) continue;
    idSet.add(normalized.id);
    models.push(normalized);
  }
  return { models, idSet };
}

export async function fetchOpenRouterModels(
  options?: FetchOpenRouterModelsOptions,
): Promise<AdminModelInfo[]> {
  const response = await (options?.fetchFn ?? fetch)(
    options?.url ?? OPENROUTER_MODELS_URL,
    {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(
        options?.timeoutMs ?? DEFAULT_MODELS_FETCH_TIMEOUT_MS,
      ),
    },
  );
  if (!response.ok) {
    throw new Error(
      `OpenRouter models request failed with HTTP ${response.status}.`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON from OpenRouter models API: ${msg}`, {
      cause: error,
    });
  }

  const rawItems =
    typeof payload === "object" && payload !== null
      ? (payload as { data?: unknown }).data
      : undefined;
  if (!Array.isArray(rawItems)) {
    throw new Error(
      "Unexpected OpenRouter models payload: expected { data: [...] }.",
    );
  }

  const parsed: AdminModelInfo[] = [];
  for (const entry of rawItems) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as RawOpenRouterModel;
    const inputModalities = normalizeInputModalities(
      item.architecture?.input_modalities,
    );
    const hasReasoning =
      Array.isArray(item.supported_parameters) &&
      item.supported_parameters.includes("reasoning");
    const reasoning =
      typeof item.reasoning === "object" && item.reasoning !== null
        ? item.reasoning
        : hasReasoning
          ? {
              mandatory: false,
              defaultEnabled: null,
              defaultEffort: null,
              supportedEfforts: null,
            }
          : null;
    const normalized = normalizeModelInfo({
      id: item.id,
      name: item.name,
      contextLength: item.context_length,
      supportsImages: inputModalities?.includes("image") ?? false,
      inputModalities,
      reasoning,
    });
    if (normalized) parsed.push(normalized);
  }

  const { models } = deduplicateModels(parsed);
  if (models.length === 0) {
    throw new Error("OpenRouter models API returned an empty model catalog.");
  }
  return models;
}

export const fetchOpenRouterDecisionModels = (
  options?: FetchOpenRouterModelsOptions,
): Promise<AdminModelInfo[]> =>
  fetchOpenRouterModels({
    ...options,
    url: options?.url ?? OPENROUTER_DECISION_MODELS_URL,
  });

export const fetchOpenRouterTranscriptionModels = (
  options?: FetchOpenRouterModelsOptions,
): Promise<AdminModelInfo[]> =>
  fetchOpenRouterModels({
    ...options,
    url: options?.url ?? OPENROUTER_TRANSCRIPTION_MODELS_URL,
  });

export function createOpenRouterModelCatalog(
  options?: OpenRouterModelCatalogOptions,
): OpenRouterModelCatalog {
  const loader = options?.loader ?? (() => fetchOpenRouterModels());
  const ttlMs = options?.ttlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
  const nowMs = options?.nowMs ?? (() => Date.now());
  const logger = options?.logger;

  let cached: {
    models: AdminModelInfo[];
    idSet: Set<string>;
    cachedAt: number;
  } | null = null;
  let inFlight: Promise<OpenRouterModelCatalogResult> | null = null;
  const toAvail = (
    e: NonNullable<typeof cached>,
  ): OpenRouterModelCatalogResult => ({ ...e, available: true });

  return {
    async getCatalog(getOptions) {
      if (
        getOptions?.forceRefresh !== true &&
        cached &&
        nowMs() - cached.cachedAt < ttlMs
      ) {
        return toAvail(cached);
      }
      if (inFlight) return inFlight;

      inFlight = (async () => {
        try {
          const { models, idSet } = deduplicateModels(await loader());
          if (models.length === 0) {
            throw new Error(
              "OpenRouter model catalog loader returned no valid models.",
            );
          }
          cached = { models, idSet, cachedAt: nowMs() };
          return toAvail(cached);
        } catch (error) {
          logger?.warn("openrouter_models_fetch_failed", serializeError(error));
          return cached
            ? toAvail(cached)
            : {
                models: [],
                idSet: new Set<string>(),
                available: false,
                cachedAt: null,
              };
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}

export const createOpenRouterDecisionModelCatalog = (
  options?: OpenRouterModelCatalogOptions,
): OpenRouterModelCatalog =>
  createOpenRouterModelCatalog({
    ...options,
    loader: options?.loader ?? (() => fetchOpenRouterDecisionModels()),
  });

export const createOpenRouterTranscriptionModelCatalog = (
  options?: OpenRouterModelCatalogOptions,
): OpenRouterModelCatalog =>
  createOpenRouterModelCatalog({
    ...options,
    loader: options?.loader ?? (() => fetchOpenRouterTranscriptionModels()),
  });
