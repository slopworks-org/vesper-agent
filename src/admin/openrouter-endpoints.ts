import { type Logger, serializeError } from "../log.ts";
import type { AdminModelEndpointInfo } from "./types.ts";

const OPENROUTER_ENDPOINTS_BASE_URL = "https://openrouter.ai/api/v1/models";
const DEFAULT_ENDPOINTS_CACHE_TTL_MS = 2 * 60 * 1000;
const DEFAULT_ENDPOINTS_FETCH_TIMEOUT_MS = 8_000;
const MAX_CACHED_MODELS = 64;

export type OpenRouterModelEndpointsLoader = (
  modelId: string,
) => Promise<AdminModelEndpointInfo[]>;

export interface OpenRouterModelEndpointsResult {
  model: string;
  endpoints: AdminModelEndpointInfo[];
  validSlugs: ReadonlySet<string>;
  available: boolean;
  cachedAt: number | null;
}

interface RawPercentileStats {
  p50?: unknown;
}

interface RawEndpointPricing {
  prompt?: unknown;
  completion?: unknown;
}

interface RawOpenRouterEndpoint {
  tag?: unknown;
  provider_name?: unknown;
  quantization?: unknown;
  service_tier?: unknown;
  context_length?: unknown;
  pricing?: RawEndpointPricing | null;
  latency_last_30m?: RawPercentileStats | null;
  throughput_last_30m?: RawPercentileStats | null;
  uptime_last_30m?: unknown;
  status?: unknown;
}

export function parseOpenRouterModelSlug(
  modelId: string,
): { author: string; slug: string } | null {
  const trimmed = modelId.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex !== trimmed.lastIndexOf("/")) {
    return null;
  }
  const author = trimmed.slice(0, slashIndex);
  const slug = trimmed.slice(slashIndex + 1);
  if (!author || !slug) {
    return null;
  }
  return { author, slug };
}

function parseNonNegativeNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parsePricePerMillion(raw: unknown): number | null {
  const perToken = parseNonNegativeNumber(raw);
  if (perToken === null) {
    return null;
  }
  return Math.round(perToken * 1_000_000 * 10_000) / 10_000;
}

function normalizeEndpointInfo(raw: {
  tag: unknown;
  providerName?: unknown;
  quantization?: unknown;
  serviceTier?: unknown;
  contextLength?: unknown;
  promptPricePerMillion?: unknown;
  completionPricePerMillion?: unknown;
  latencyMsP50?: unknown;
  throughputTpsP50?: unknown;
  uptimePercent?: unknown;
  status?: unknown;
}): AdminModelEndpointInfo | null {
  if (typeof raw.tag !== "string") {
    return null;
  }
  const tag = raw.tag.trim();
  if (!tag || /\s/.test(tag)) {
    return null;
  }

  const providerName =
    typeof raw.providerName === "string" && raw.providerName.trim().length > 0
      ? raw.providerName.trim()
      : tag;

  const rawQuant =
    typeof raw.quantization === "string" ? raw.quantization.trim() : "";
  const quantization =
    rawQuant.length > 0 && rawQuant.toLowerCase() !== "unknown"
      ? rawQuant
      : null;

  const rawTier =
    typeof raw.serviceTier === "string" ? raw.serviceTier.trim() : "";
  const serviceTier = rawTier.length > 0 ? rawTier : null;

  const contextLength =
    typeof raw.contextLength === "number" &&
    Number.isFinite(raw.contextLength) &&
    raw.contextLength > 0
      ? Math.trunc(raw.contextLength)
      : null;

  const promptPricePerMillion = parseNonNegativeNumber(
    raw.promptPricePerMillion,
  );
  const completionPricePerMillion = parseNonNegativeNumber(
    raw.completionPricePerMillion,
  );
  const latencyMsP50 = parseNonNegativeNumber(raw.latencyMsP50);
  const throughputTpsP50 = parseNonNegativeNumber(raw.throughputTpsP50);
  const uptimePercent = parseNonNegativeNumber(raw.uptimePercent);
  const status =
    typeof raw.status === "number" && Number.isFinite(raw.status)
      ? Math.trunc(raw.status)
      : null;

  return {
    tag,
    providerName,
    quantization,
    serviceTier,
    contextLength,
    promptPricePerMillion,
    completionPricePerMillion,
    latencyMsP50,
    throughputTpsP50,
    uptimePercent,
    status,
  };
}

export function buildValidProviderSlugs(
  endpoints: readonly AdminModelEndpointInfo[],
): Set<string> {
  const validSlugs = new Set<string>();
  for (const endpoint of endpoints) {
    validSlugs.add(endpoint.tag);
    const slash = endpoint.tag.indexOf("/");
    if (slash > 0) {
      validSlugs.add(endpoint.tag.slice(0, slash));
    }
  }
  return validSlugs;
}

function normalizeAndSortEndpoints(items: readonly AdminModelEndpointInfo[]): {
  endpoints: AdminModelEndpointInfo[];
  validSlugs: Set<string>;
} {
  const seenTags = new Set<string>();
  const indexed: Array<{ endpoint: AdminModelEndpointInfo; index: number }> =
    [];

  for (const [index, item] of items.entries()) {
    const normalized = normalizeEndpointInfo(item);
    if (!normalized || seenTags.has(normalized.tag)) {
      continue;
    }
    seenTags.add(normalized.tag);
    indexed.push({ endpoint: normalized, index });
  }

  // Healthy endpoints first, then fastest median TTFT first, preserving original order as tie-breaker.
  indexed.sort((a, b) => {
    const aHealthy = a.endpoint.status === null || a.endpoint.status >= 0;
    const bHealthy = b.endpoint.status === null || b.endpoint.status >= 0;
    if (aHealthy !== bHealthy) {
      return aHealthy ? -1 : 1;
    }

    const aLatency = a.endpoint.latencyMsP50;
    const bLatency = b.endpoint.latencyMsP50;
    if (aLatency !== null && bLatency !== null && aLatency !== bLatency) {
      return aLatency - bLatency;
    }
    if (aLatency !== null && bLatency === null) {
      return -1;
    }
    if (aLatency === null && bLatency !== null) {
      return 1;
    }

    return a.index - b.index;
  });

  const endpoints = indexed.map((entry) => entry.endpoint);
  return {
    endpoints,
    validSlugs: buildValidProviderSlugs(endpoints),
  };
}

export async function fetchOpenRouterModelEndpoints(
  modelId: string,
  options?: {
    apiKey?: string | undefined;
    fetchFn?: typeof fetch | undefined;
    baseUrl?: string | undefined;
    timeoutMs?: number | undefined;
  },
): Promise<AdminModelEndpointInfo[]> {
  const parsedSlug = parseOpenRouterModelSlug(modelId);
  if (!parsedSlug) {
    throw new Error(`Invalid OpenRouter model ID: "${modelId}".`);
  }

  const fetchFn = options?.fetchFn ?? fetch;
  const baseUrl = (options?.baseUrl ?? OPENROUTER_ENDPOINTS_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ENDPOINTS_FETCH_TIMEOUT_MS;
  const url = `${baseUrl}/${encodeURIComponent(parsedSlug.author)}/${encodeURIComponent(parsedSlug.slug)}/endpoints`;

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  const apiKey = options?.apiKey?.trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const response = await fetchFn(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(
      `OpenRouter endpoints request failed with HTTP ${response.status}.`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON from OpenRouter endpoints API: ${message}`, {
      cause: error,
    });
  }

  const data =
    typeof payload === "object" && payload !== null
      ? (payload as { data?: unknown }).data
      : undefined;
  const rawEndpoints =
    typeof data === "object" && data !== null
      ? (data as { endpoints?: unknown }).endpoints
      : undefined;

  if (!Array.isArray(rawEndpoints)) {
    throw new Error(
      "Unexpected OpenRouter endpoints payload: expected { data: { endpoints: [...] } }.",
    );
  }

  const parsed: AdminModelEndpointInfo[] = [];
  for (const entry of rawEndpoints) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const item = entry as RawOpenRouterEndpoint;
    const normalized = normalizeEndpointInfo({
      tag: item.tag,
      providerName: item.provider_name,
      quantization: item.quantization,
      serviceTier: item.service_tier,
      contextLength: item.context_length,
      promptPricePerMillion: parsePricePerMillion(item.pricing?.prompt),
      completionPricePerMillion: parsePricePerMillion(item.pricing?.completion),
      latencyMsP50: item.latency_last_30m?.p50,
      throughputTpsP50: item.throughput_last_30m?.p50,
      uptimePercent: item.uptime_last_30m,
      status: item.status,
    });
    if (normalized) {
      parsed.push(normalized);
    }
  }

  return normalizeAndSortEndpoints(parsed).endpoints;
}

export function createOpenRouterEndpointsCatalog(options?: {
  apiKey?: string | undefined;
  loader?: OpenRouterModelEndpointsLoader | undefined;
  ttlMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  logger?: Logger | undefined;
}): {
  getEndpoints: (
    modelId: string,
    opts?: { force?: boolean },
  ) => Promise<OpenRouterModelEndpointsResult>;
} {
  const loader =
    options?.loader ??
    ((modelId: string) =>
      fetchOpenRouterModelEndpoints(modelId, { apiKey: options?.apiKey }));
  const ttlMs = options?.ttlMs ?? DEFAULT_ENDPOINTS_CACHE_TTL_MS;
  const nowMs = options?.nowMs ?? (() => Date.now());
  const logger = options?.logger;

  const cache = new Map<
    string,
    {
      endpoints: AdminModelEndpointInfo[];
      validSlugs: Set<string>;
      cachedAt: number;
    }
  >();
  const inFlight = new Map<string, Promise<OpenRouterModelEndpointsResult>>();

  const remember = (
    modelId: string,
    entry: {
      endpoints: AdminModelEndpointInfo[];
      validSlugs: Set<string>;
      cachedAt: number;
    },
  ): void => {
    if (cache.has(modelId)) {
      cache.delete(modelId);
    } else if (cache.size >= MAX_CACHED_MODELS) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(modelId, entry);
  };

  return {
    async getEndpoints(
      modelId: string,
      opts?: { force?: boolean },
    ): Promise<OpenRouterModelEndpointsResult> {
      const normalizedId = modelId.trim();
      const cached = cache.get(normalizedId);
      const now = nowMs();

      if (
        !opts?.force &&
        cached !== undefined &&
        now - cached.cachedAt < ttlMs
      ) {
        return {
          model: normalizedId,
          endpoints: cached.endpoints,
          validSlugs: cached.validSlugs,
          available: true,
          cachedAt: cached.cachedAt,
        };
      }

      const activeRequest = inFlight.get(normalizedId);
      if (activeRequest) {
        return activeRequest;
      }

      const request = (async (): Promise<OpenRouterModelEndpointsResult> => {
        try {
          const loaded = await loader(normalizedId);
          const { endpoints, validSlugs } = normalizeAndSortEndpoints(loaded);
          const cachedAt = nowMs();
          remember(normalizedId, { endpoints, validSlugs, cachedAt });
          return {
            model: normalizedId,
            endpoints,
            validSlugs,
            available: true,
            cachedAt,
          };
        } catch (error) {
          logger?.warn("openrouter_endpoints_fetch_failed", {
            model: normalizedId,
            ...serializeError(error),
          });
          const stale = cache.get(normalizedId);
          if (stale !== undefined) {
            return {
              model: normalizedId,
              endpoints: stale.endpoints,
              validSlugs: stale.validSlugs,
              available: true,
              cachedAt: stale.cachedAt,
            };
          }
          return {
            model: normalizedId,
            endpoints: [],
            validSlugs: new Set<string>(),
            available: false,
            cachedAt: null,
          };
        } finally {
          inFlight.delete(normalizedId);
        }
      })();

      inFlight.set(normalizedId, request);
      return request;
    },
  };
}
