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

interface RawOpenRouterModelReasoning {
  mandatory?: unknown;
  default_enabled?: unknown;
  default_effort?: unknown;
  supported_efforts?: unknown;
}

interface RawOpenRouterModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  architecture?: {
    input_modalities?: unknown;
  } | null;
  reasoning?: RawOpenRouterModelReasoning | null;
  supported_parameters?: unknown;
}

function parseReasoningEffortValue(raw: unknown): AgentReasoningEffort | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  return REASONING_EFFORT_SET.has(normalized)
    ? (normalized as AgentReasoningEffort)
    : null;
}

function normalizeReasoningInfo(
  raw: unknown,
): AdminModelReasoningInfo | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "object") {
    return undefined;
  }

  const record = raw as Record<string, unknown>;
  const mandatory = Boolean(record.mandatory);

  const rawDefaultEnabled =
    record.defaultEnabled !== undefined
      ? record.defaultEnabled
      : record.default_enabled;
  const defaultEnabled =
    typeof rawDefaultEnabled === "boolean" ? rawDefaultEnabled : null;

  const rawDefaultEffort =
    record.defaultEffort !== undefined
      ? record.defaultEffort
      : record.default_effort;
  const defaultEffort = parseReasoningEffortValue(rawDefaultEffort);

  const rawSupported =
    record.supportedEfforts !== undefined
      ? record.supportedEfforts
      : record.supported_efforts;

  let supportedEfforts: AgentReasoningEffort[] | null = null;
  if (Array.isArray(rawSupported)) {
    const parsedSet = new Set<AgentReasoningEffort>();
    for (const item of rawSupported) {
      const parsed = parseReasoningEffortValue(item);
      if (parsed && (!mandatory || parsed !== "none")) {
        parsedSet.add(parsed);
      }
    }
    supportedEfforts = REASONING_EFFORT_ORDER.filter((effort) =>
      parsedSet.has(effort),
    );
  }

  return {
    mandatory,
    defaultEnabled,
    defaultEffort,
    supportedEfforts,
  };
}

function normalizeInputModalities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const modalities: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      continue;
    }
    const normalized = item.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    modalities.push(normalized);
  }
  return modalities;
}

function normalizeModelInfo(raw: {
  id: unknown;
  name?: unknown;
  contextLength?: unknown;
  supportsImages?: unknown;
  inputModalities?: unknown;
  reasoning?: unknown;
}): AdminModelInfo | null {
  if (typeof raw.id !== "string") {
    return null;
  }
  const id = raw.id.trim();
  if (!id) {
    return null;
  }
  const name =
    typeof raw.name === "string" && raw.name.trim().length > 0
      ? raw.name.trim()
      : id;
  const contextLength =
    typeof raw.contextLength === "number" &&
    Number.isFinite(raw.contextLength) &&
    raw.contextLength > 0
      ? Math.trunc(raw.contextLength)
      : null;

  const normalizedModalities = normalizeInputModalities(raw.inputModalities);
  const supportsImages =
    Boolean(raw.supportsImages) ||
    (normalizedModalities !== undefined &&
      normalizedModalities.includes("image"));
  const normalizedReasoning = normalizeReasoningInfo(raw.reasoning);

  return {
    id,
    name,
    contextLength,
    supportsImages,
    ...(normalizedModalities !== undefined
      ? { inputModalities: normalizedModalities }
      : {}),
    ...(normalizedReasoning !== undefined
      ? { reasoning: normalizedReasoning }
      : {}),
  };
}

function deduplicateModels(items: readonly AdminModelInfo[]): {
  models: AdminModelInfo[];
  idSet: Set<string>;
} {
  const models: AdminModelInfo[] = [];
  const idSet = new Set<string>();

  for (const item of items) {
    const normalized = normalizeModelInfo(item);
    if (!normalized || idSet.has(normalized.id)) {
      continue;
    }
    idSet.add(normalized.id);
    models.push(normalized);
  }

  return { models, idSet };
}

export async function fetchOpenRouterModels(
  options?: FetchOpenRouterModelsOptions,
): Promise<AdminModelInfo[]> {
  const fetchFn = options?.fetchFn ?? fetch;
  const url = options?.url ?? OPENROUTER_MODELS_URL;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_MODELS_FETCH_TIMEOUT_MS;

  const response = await fetchFn(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(
      `OpenRouter models request failed with HTTP ${response.status}.`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON from OpenRouter models API: ${message}`, {
      cause: error,
    });
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    !Array.isArray((payload as { data?: unknown }).data)
  ) {
    throw new Error(
      "Unexpected OpenRouter models payload: expected { data: [...] }.",
    );
  }

  const rawItems = (payload as { data: unknown[] }).data;
  const parsed: AdminModelInfo[] = [];

  for (const entry of rawItems) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const item = entry as RawOpenRouterModel;
    const rawInputModalities =
      typeof item.architecture === "object" && item.architecture !== null
        ? item.architecture.input_modalities
        : undefined;
    const normalizedInputModalities =
      normalizeInputModalities(rawInputModalities);
    const supportsReasoningParam =
      Array.isArray(item.supported_parameters) &&
      item.supported_parameters.includes("reasoning");
    const rawReasoning =
      typeof item.reasoning === "object" && item.reasoning !== null
        ? item.reasoning
        : supportsReasoningParam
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
      supportsImages: normalizedInputModalities?.includes("image") ?? false,
      inputModalities: normalizedInputModalities,
      reasoning: rawReasoning,
    });
    if (normalized) {
      parsed.push(normalized);
    }
  }

  const { models } = deduplicateModels(parsed);
  if (models.length === 0) {
    throw new Error("OpenRouter models API returned an empty model catalog.");
  }
  return models;
}

export function fetchOpenRouterDecisionModels(
  options?: FetchOpenRouterModelsOptions,
): Promise<AdminModelInfo[]> {
  return fetchOpenRouterModels({
    ...options,
    url: options?.url ?? OPENROUTER_DECISION_MODELS_URL,
  });
}

export function fetchOpenRouterTranscriptionModels(
  options?: FetchOpenRouterModelsOptions,
): Promise<AdminModelInfo[]> {
  return fetchOpenRouterModels({
    ...options,
    url: options?.url ?? OPENROUTER_TRANSCRIPTION_MODELS_URL,
  });
}

export function createOpenRouterModelCatalog(
  options?: OpenRouterModelCatalogOptions,
): {
  getCatalog: (getOptions?: {
    forceRefresh?: boolean | undefined;
  }) => Promise<OpenRouterModelCatalogResult>;
} {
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

  return {
    async getCatalog(getOptions?: {
      forceRefresh?: boolean | undefined;
    }): Promise<OpenRouterModelCatalogResult> {
      const forceRefresh = getOptions?.forceRefresh === true;
      const now = nowMs();
      if (!forceRefresh && cached !== null && now - cached.cachedAt < ttlMs) {
        return {
          models: cached.models,
          idSet: cached.idSet,
          available: true,
          cachedAt: cached.cachedAt,
        };
      }

      if (inFlight) {
        return inFlight;
      }

      inFlight = (async (): Promise<OpenRouterModelCatalogResult> => {
        try {
          const loaded = await loader();
          const { models, idSet } = deduplicateModels(loaded);
          if (models.length === 0) {
            throw new Error(
              "OpenRouter model catalog loader returned no valid models.",
            );
          }
          const cachedAt = nowMs();
          cached = { models, idSet, cachedAt };
          return {
            models,
            idSet,
            available: true,
            cachedAt,
          };
        } catch (error) {
          logger?.warn("openrouter_models_fetch_failed", serializeError(error));
          if (cached !== null) {
            return {
              models: cached.models,
              idSet: cached.idSet,
              available: true,
              cachedAt: cached.cachedAt,
            };
          }
          return {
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

export function createOpenRouterDecisionModelCatalog(
  options?: OpenRouterModelCatalogOptions,
): {
  getCatalog: (getOptions?: {
    forceRefresh?: boolean | undefined;
  }) => Promise<OpenRouterModelCatalogResult>;
} {
  return createOpenRouterModelCatalog({
    ...options,
    loader: options?.loader ?? (() => fetchOpenRouterDecisionModels()),
  });
}

export function createOpenRouterTranscriptionModelCatalog(
  options?: OpenRouterModelCatalogOptions,
): {
  getCatalog: (getOptions?: {
    forceRefresh?: boolean | undefined;
  }) => Promise<OpenRouterModelCatalogResult>;
} {
  return createOpenRouterModelCatalog({
    ...options,
    loader: options?.loader ?? (() => fetchOpenRouterTranscriptionModels()),
  });
}
