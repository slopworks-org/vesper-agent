import { type Logger, serializeError } from "../log.ts";
import type { AdminModelInfo } from "./types.ts";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const DEFAULT_MODELS_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MODELS_FETCH_TIMEOUT_MS = 8_000;

export type OpenRouterModelsLoader = () => Promise<AdminModelInfo[]>;

export interface OpenRouterModelCatalogResult {
  models: AdminModelInfo[];
  idSet: ReadonlySet<string>;
  available: boolean;
  cachedAt: number | null;
}

interface RawOpenRouterModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  architecture?: {
    input_modalities?: unknown;
  } | null;
}

function normalizeModelInfo(raw: {
  id: unknown;
  name?: unknown;
  contextLength?: unknown;
  supportsImages?: unknown;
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

  return {
    id,
    name,
    contextLength,
    supportsImages: Boolean(raw.supportsImages),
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

export async function fetchOpenRouterModels(options?: {
  fetchFn?: typeof fetch | undefined;
  url?: string | undefined;
  timeoutMs?: number | undefined;
}): Promise<AdminModelInfo[]> {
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
    const inputModalities =
      typeof item.architecture === "object" && item.architecture !== null
        ? item.architecture.input_modalities
        : undefined;
    const normalized = normalizeModelInfo({
      id: item.id,
      name: item.name,
      contextLength: item.context_length,
      supportsImages:
        Array.isArray(inputModalities) && inputModalities.includes("image"),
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

export function createOpenRouterModelCatalog(options?: {
  loader?: OpenRouterModelsLoader | undefined;
  ttlMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  logger?: Logger | undefined;
}): {
  getCatalog: () => Promise<OpenRouterModelCatalogResult>;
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
    async getCatalog(): Promise<OpenRouterModelCatalogResult> {
      const now = nowMs();
      if (cached !== null && now - cached.cachedAt < ttlMs) {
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
