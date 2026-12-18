import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

interface DnsLookupResult {
  address: string;
  family?: number | undefined;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<readonly DnsLookupResult[]>;

interface DomainPolicy {
  allowedDomains?: readonly string[] | undefined;
  blockedDomains?: readonly string[] | undefined;
}

export interface ValidateHttpUrlOptions {
  allowPrivateNetwork?: boolean | undefined;
  domainPolicy?: DomainPolicy | undefined;
  lookupFn?: DnsLookupFn | undefined;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface SafeFetchOptions {
  method?: string | undefined;
  headers?: HeadersInit | undefined;
  body?: BodyInit | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  maxRedirects?: number | undefined;
  allowCrossOriginRedirects?: boolean | undefined;
  sensitiveHeaders?: readonly string[] | undefined;
  allowPrivateNetwork?: boolean | undefined;
  domainPolicy?: DomainPolicy | undefined;
  signal?: AbortSignal | undefined;
  fetchFn?: FetchLike | undefined;
  lookupFn?: DnsLookupFn | undefined;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  contentType: string;
  headers: Headers;
  body: string;
  byteLength: number;
  truncated: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 524_288; // 512 KiB
const DEFAULT_MAX_REDIRECTS = 5;

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
] as const;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const DEFAULT_SENSITIVE_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
] as const;

function defaultLookup(hostname: string): Promise<readonly DnsLookupResult[]> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

function stripBrackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

function stripZoneId(ip: string): string {
  const idx = ip.indexOf("%");
  return idx === -1 ? ip : ip.slice(0, idx);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isBlockedIpv4Octets(
  a: number,
  b: number,
  c: number,
  _d: number,
): boolean {
  // 0.0.0.0/8 (current network / unspecified)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC 1918 private)
  if (a === 10) return true;
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC 1918 private)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 (TEST-NET-1 documentation)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.168.0.0/16 (RFC 1918 private)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2 documentation)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3 documentation)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved & broadcast 255.255.255.255)
  if (a >= 224) return true;
  return false;
}

function parseIpv6SegmentList(segmentStr: string): number[] | null {
  if (segmentStr === "") {
    return [];
  }
  const tokens = segmentStr.split(":");
  const groups: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.includes(".")) {
      if (i !== tokens.length - 1) {
        return null;
      }
      const octets = parseIpv4Octets(token);
      if (!octets) {
        return null;
      }
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(token)) {
        return null;
      }
      groups.push(Number.parseInt(token, 16));
    }
  }
  return groups;
}

function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.toLowerCase();
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  if (doubleColonParts.length === 1) {
    const groups = parseIpv6SegmentList(doubleColonParts[0]!);
    if (!groups || groups.length !== 8) {
      return null;
    }
    return groups;
  }

  const left = parseIpv6SegmentList(doubleColonParts[0]!);
  const right = parseIpv6SegmentList(doubleColonParts[1]!);
  if (!left || !right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isBlockedIpv6Groups(g: readonly number[]): boolean {
  const g0 = g[0] ?? 0;
  const g1 = g[1] ?? 0;
  const g2 = g[2] ?? 0;
  const g3 = g[3] ?? 0;
  const g4 = g[4] ?? 0;
  const g5 = g[5] ?? 0;
  const g6 = g[6] ?? 0;
  const g7 = g[7] ?? 0;

  // Unspecified (::) and loopback (::1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true;
    }
    // Deprecated IPv4-compatible IPv6 ::/96
    return isBlockedIpv4Octets(
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    );
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    return isBlockedIpv4Octets(
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    );
  }

  // IPv4-translated ::ffff:0:0:0/96
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0xffff &&
    g5 === 0
  ) {
    return isBlockedIpv4Octets(
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    );
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  ) {
    return isBlockedIpv4Octets(
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    );
  }

  // NAT64 local-use prefix 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return true;
  }

  // Discard-only 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true;
  }

  // Teredo 2001:0000::/32
  if (g0 === 0x2001 && g1 === 0x0000) {
    return true;
  }

  // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return true;
  }

  // 6to4 2002::/16
  if (g0 === 0x2002) {
    return true;
  }

  // Unique local fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // Link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // Deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const cleaned = stripZoneId(stripBrackets(ip.trim())).toLowerCase();
  if (cleaned.length === 0) {
    return true;
  }

  const v4 = parseIpv4Octets(cleaned);
  if (v4) {
    return isBlockedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }

  const v6 = parseIpv6Groups(cleaned);
  if (v6) {
    return isBlockedIpv6Groups(v6);
  }

  return true;
}

export function normalizeDomain(raw: string): string | null {
  let candidate = raw.trim().toLowerCase();
  if (candidate.startsWith("*.")) {
    candidate = candidate.slice(2);
  } else if (candidate.startsWith(".")) {
    candidate = candidate.slice(1);
  }
  while (candidate.endsWith(".")) {
    candidate = candidate.slice(0, -1);
  }
  if (candidate.length === 0 || candidate.length > 253) {
    return null;
  }
  const labels = candidate.split(".");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) {
      return null;
    }
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
      return null;
    }
  }
  return candidate;
}

function normalizeHostnameForMatch(hostname: string): string {
  let host = stripBrackets(hostname.trim()).toLowerCase();
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

export function matchesDomainList(
  hostname: string,
  domains: readonly string[],
): boolean {
  const host = normalizeHostnameForMatch(hostname);
  if (host.length === 0) {
    return false;
  }
  for (const entry of domains) {
    const normalized = normalizeDomain(entry);
    if (!normalized) {
      continue;
    }
    if (host === normalized || host.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  if (hostname === "localhost") {
    return true;
  }
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (hostname.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

export async function validateHttpUrl(
  rawUrl: string,
  options?: ValidateHttpUrlOptions,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}".`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("URLs with embedded credentials are not allowed.");
  }

  const hostname = normalizeHostnameForMatch(parsed.hostname);
  if (hostname.length === 0) {
    throw new Error("URL must include a hostname.");
  }

  const domainPolicy = options?.domainPolicy;
  if (domainPolicy?.allowedDomains && domainPolicy.allowedDomains.length > 0) {
    const validAllowed = domainPolicy.allowedDomains
      .map((entry) => normalizeDomain(entry))
      .filter((entry): entry is string => entry !== null);
    if (
      validAllowed.length === 0 ||
      !matchesDomainList(hostname, validAllowed)
    ) {
      throw new Error(
        `Domain "${hostname}" is not in the allowed domains list.`,
      );
    }
  }

  if (
    domainPolicy?.blockedDomains &&
    domainPolicy.blockedDomains.length > 0 &&
    matchesDomainList(hostname, domainPolicy.blockedDomains)
  ) {
    throw new Error(`Domain "${hostname}" is blocked by policy.`);
  }

  if (!options?.allowPrivateNetwork) {
    if (isBlockedHostname(hostname)) {
      throw new Error(
        `Access to local or internal host "${hostname}" is not allowed.`,
      );
    }

    const ipKind = isIP(stripZoneId(hostname));
    if (ipKind !== 0) {
      if (isBlockedIpAddress(hostname)) {
        throw new Error(
          `Access to private or reserved IP address "${hostname}" is not allowed.`,
        );
      }
    } else {
      const lookupFn = options?.lookupFn ?? defaultLookup;
      const addresses = await lookupFn(hostname);
      if (addresses.length === 0) {
        throw new Error(
          `DNS resolution for "${hostname}" returned no records.`,
        );
      }
      for (const entry of addresses) {
        if (isBlockedIpAddress(entry.address)) {
          throw new Error(
            `Host "${hostname}" resolved to blocked IP address "${entry.address}".`,
          );
        }
      }
    }
  }

  return parsed;
}

function buildCombinedSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return timeoutSignal;
  }
  return AbortSignal.any([timeoutSignal, callerSignal]);
}

async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<{ body: string; byteLength: number; truncated: boolean }> {
  if (!response.body) {
    return { body: "", byteLength: 0, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const body = new TextDecoder("utf-8", { fatal: false }).decode(combined);
  return { body, byteLength: totalBytes, truncated };
}

export async function safeFetch(
  rawUrl: string,
  options?: SafeFetchOptions,
): Promise<SafeFetchResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowCrossOriginRedirects = options?.allowCrossOriginRedirects ?? true;
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const signal = buildCombinedSignal(timeoutMs, options?.signal);

  const sensitiveHeaderNames = new Set<string>(DEFAULT_SENSITIVE_HEADERS);
  if (options?.sensitiveHeaders) {
    for (const name of options.sensitiveHeaders) {
      const normalized = name.trim().toLowerCase();
      if (normalized.length > 0) {
        sensitiveHeaderNames.add(normalized);
      }
    }
  }

  let currentUrl = rawUrl;
  let currentMethod = options?.method ?? "GET";
  let currentBody = options?.body ?? null;
  const currentHeaders =
    options?.headers !== undefined ? new Headers(options.headers) : null;

  for (let redirects = 0; ; redirects++) {
    const validatedUrl = await validateHttpUrl(currentUrl, {
      allowPrivateNetwork: options?.allowPrivateNetwork,
      domainPolicy: options?.domainPolicy,
      lookupFn: options?.lookupFn,
    });

    const init: RequestInit = {
      method: currentMethod,
      redirect: "manual",
      signal,
    };
    if (currentHeaders !== null) {
      init.headers = new Headers(currentHeaders);
    }
    if (
      currentBody !== null &&
      currentMethod !== "GET" &&
      currentMethod !== "HEAD"
    ) {
      init.body = currentBody;
    }

    const response = await fetchFn(validatedUrl.toString(), init);

    const location = response.headers.get("location");
    if (REDIRECT_STATUSES.has(response.status) && location !== null) {
      await response.body?.cancel().catch(() => {});
      if (redirects >= maxRedirects) {
        throw new Error(
          `Too many redirects (exceeded limit of ${maxRedirects}).`,
        );
      }
      const nextUrl = new URL(location, validatedUrl);
      const isCrossOrigin = nextUrl.origin !== validatedUrl.origin;
      const isDowngrade =
        validatedUrl.protocol === "https:" && nextUrl.protocol === "http:";

      if (isCrossOrigin || isDowngrade) {
        if (!allowCrossOriginRedirects) {
          throw new Error(
            isDowngrade
              ? `Redirect protocol downgrade from "${validatedUrl.origin}" to "${nextUrl.origin}" is not allowed.`
              : `Cross-origin redirect from "${validatedUrl.origin}" to "${nextUrl.origin}" is not allowed.`,
          );
        }
        if (currentHeaders !== null) {
          for (const headerName of sensitiveHeaderNames) {
            currentHeaders.delete(headerName);
          }
        }
      }

      currentUrl = nextUrl.toString();
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          currentMethod.toUpperCase() === "POST")
      ) {
        currentMethod = "GET";
        currentBody = null;
      }
      continue;
    }

    const { body, byteLength, truncated } = await readBodyCapped(
      response,
      maxBytes,
    );

    return {
      url: validatedUrl.toString(),
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      headers: response.headers,
      body,
      byteLength,
      truncated,
    };
  }
}
