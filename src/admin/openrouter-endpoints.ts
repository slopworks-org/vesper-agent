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

interface RawOpenRouterEndpoint {
  tag?: unknown;
  provider_name?: unknown;
  quantization?: unknown;
  service_tier?: unknown;
  context_length?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown } | null;
  latency_last_30m?: { p50?: unknown } | null;
  throughput_last_30m?: { p50?: unknown } | null;
  uptime_last_30m?: unknown;
  status?: unknown;
}

const trimmedString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

export function parseOpenRouterModelSlug(
  modelId: string,
): { author: string; slug: string } | null {
  const trimmed = modelId.trim();
  const slash = trimmed.indexOf("/");
  if (
    !trimmed ||
    /\s/.test(trimmed) ||
    slash <= 0 ||
    slash !== trimmed.lastIndexOf("/")
  ) {
    return null;
  }
  const author = trimmed.slice(0, slash);
  const slug = trimmed.slice(slash + 1);
  return author && slug ? { author, slug } : null;
}

function parseNonNegativeNumber(raw: unknown): number | null {
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim()
        ? Number(raw.trim())
        : Number.NaN;
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function parsePricePerMillion(raw: unknown): number | null {
  const perToken = parseNonNegativeNumber(raw);
  return perToken === null
    ? null
    : Math.round(perToken * 1_000_000 * 10_000) / 10_000;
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
  const tag = trimmedString(raw.tag);
  if (!tag || /\s/.test(tag)) return null;
  const rawQuant = trimmedString(raw.quantization);

  return {
    tag,
    providerName: trimmedString(raw.providerName) || tag,
    quantization:
      rawQuant && rawQuant.toLowerCase() !== "unknown" ? rawQuant : null,
    serviceTier: trimmedString(raw.serviceTier) || null,
    contextLength:
      typeof raw.contextLength === "number" &&
      Number.isFinite(raw.contextLength) &&
      raw.contextLength > 0
        ? Math.trunc(raw.contextLength)
        : null,
    promptPricePerMillion: parseNonNegativeNumber(raw.promptPricePerMillion),
    completionPricePerMillion: parseNonNegativeNumber(
      raw.completionPricePerMillion,
    ),
    latencyMsP50: parseNonNegativeNumber(raw.latencyMsP50),
    throughputTpsP50: parseNonNegativeNumber(raw.throughputTpsP50),
    uptimePercent: parseNonNegativeNumber(raw.uptimePercent),
    status:
      typeof raw.status === "number" && Number.isFinite(raw.status)
        ? Math.trunc(raw.status)
        : null,
  };
}

export function buildValidProviderSlugs(
  endpoints: readonly AdminModelEndpointInfo[],
): Set<string> {
  const validSlugs = new Set<string>();
  for (const { tag } of endpoints) {
    validSlugs.add(tag);
    const slash = tag.indexOf("/");
    if (slash > 0) validSlugs.add(tag.slice(0, slash));
  }
  return validSlugs;
}

function normalizeAndSortEndpoints(items: readonly AdminModelEndpointInfo[]) {
  const seen = new Set<string>();
  const indexed: Array<{ ep: AdminModelEndpointInfo; idx: number }> = [];
  for (const [idx, item] of items.entries()) {
    const ep = normalizeEndpointInfo(item);
    if (!ep || seen.has(ep.tag)) continue;
    seen.add(ep.tag);
    indexed.push({ ep, idx });
  }

  // Healthy endpoints first, then fastest median TTFT, preserving original order as tie-breaker.
  indexed.sort((a, b) => {
    const aOk = a.ep.status === null || a.ep.status >= 0;
    const bOk = b.ep.status === null || b.ep.status >= 0;
    if (aOk !== bOk) return aOk ? -1 : 1;
    const aLat = a.ep.latencyMsP50;
    const bLat = b.ep.latencyMsP50;
    if (aLat !== bLat) {
      if (aLat === null) return 1;
      if (bLat === null) return -1;
      return aLat - bLat;
    }
    return a.idx - b.idx;
  });

  const endpoints = indexed.map((entry) => entry.ep);
  return { endpoints, validSlugs: buildValidProviderSlugs(endpoints) };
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

  const baseUrl = (options?.baseUrl ?? OPENROUTER_ENDPOINTS_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const url = `${baseUrl}/${encodeURIComponent(parsedSlug.author)}/${encodeURIComponent(parsedSlug.slug)}/endpoints`;
  const headers: Record<string, string> = { Accept: "application/json" };
  const apiKey = options?.apiKey?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const response = await (options?.fetchFn ?? fetch)(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(
      options?.timeoutMs ?? DEFAULT_ENDPOINTS_FETCH_TIMEOUT_MS,
    ),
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
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON from OpenRouter endpoints API: ${msg}`, {
      cause: error,
    });
  }

  const rawEndpoints =
    typeof payload === "object" && payload !== null
      ? (payload as { data?: { endpoints?: unknown } | null }).data?.endpoints
      : undefined;
  if (!Array.isArray(rawEndpoints)) {
    throw new Error(
      "Unexpected OpenRouter endpoints payload: expected { data: { endpoints: [...] } }.",
    );
  }

  const parsed: AdminModelEndpointInfo[] = [];
  for (const entry of rawEndpoints) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as RawOpenRouterEndpoint;
    const ep = normalizeEndpointInfo({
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
    if (ep) parsed.push(ep);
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
    ((id: string) =>
      fetchOpenRouterModelEndpoints(id, { apiKey: options?.apiKey }));
  const ttlMs = options?.ttlMs ?? DEFAULT_ENDPOINTS_CACHE_TTL_MS;
  const nowMs = options?.nowMs ?? (() => Date.now());
  const logger = options?.logger;

  type CacheEntry = {
    endpoints: AdminModelEndpointInfo[];
    validSlugs: Set<string>;
    cachedAt: number;
  };
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<OpenRouterModelEndpointsResult>>();
  const toAvail = (
    model: string,
    entry: CacheEntry,
  ): OpenRouterModelEndpointsResult => ({ model, ...entry, available: true });

  const remember = (modelId: string, entry: CacheEntry): void => {
    if (cache.has(modelId)) cache.delete(modelId);
    else if (cache.size >= MAX_CACHED_MODELS) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(modelId, entry);
  };

  return {
    async getEndpoints(modelId, opts) {
      const normalizedId = modelId.trim();
      const cached = cache.get(normalizedId);
      if (!opts?.force && cached && nowMs() - cached.cachedAt < ttlMs) {
        return toAvail(normalizedId, cached);
      }
      const active = inFlight.get(normalizedId);
      if (active) return active;

      const request = (async (): Promise<OpenRouterModelEndpointsResult> => {
        try {
          const { endpoints, validSlugs } = normalizeAndSortEndpoints(
            await loader(normalizedId),
          );
          const entry: CacheEntry = {
            endpoints,
            validSlugs,
            cachedAt: nowMs(),
          };
          remember(normalizedId, entry);
          return toAvail(normalizedId, entry);
        } catch (error) {
          logger?.warn("openrouter_endpoints_fetch_failed", {
            model: normalizedId,
            ...serializeError(error),
          });
          const stale = cache.get(normalizedId);
          return stale
            ? toAvail(normalizedId, stale)
            : {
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
