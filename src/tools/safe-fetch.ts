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
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function stripZoneId(ip: string): string {
  const idx = ip.indexOf("%");
  return idx === -1 ? ip : ip.slice(0, idx);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isBlockedIpv4Octets(a: number, b: number, c: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8 unspecified
    a === 10 || // 10.0.0.0/8 private
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    a === 127 || // 127.0.0.0/8 loopback
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local / metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 & TEST-NET-1
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast & reserved/broadcast
  );
}

function parseIpv6SegmentList(segmentStr: string): number[] | null {
  if (segmentStr === "") return [];
  const tokens = segmentStr.split(":");
  const groups: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.includes(".")) {
      if (i !== tokens.length - 1) return null;
      const octets = parseIpv4Octets(token);
      if (!octets) return null;
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
  }
  return groups;
}

function parseIpv6Groups(raw: string): number[] | null {
  const parts = raw.toLowerCase().split("::");
  if (parts.length > 2) return null;
  if (parts.length === 1) {
    const groups = parseIpv6SegmentList(parts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseIpv6SegmentList(parts[0]!);
  const right = parseIpv6SegmentList(parts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  return missing >= 1
    ? [...left, ...Array.from({ length: missing }, () => 0), ...right]
    : null;
}

function isBlockedIpv6Groups(g: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const embeddedV4Blocked = () =>
    isBlockedIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff);

  // Unspecified (::), loopback (::1), or deprecated IPv4-compatible ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return (g6 === 0 && (g7 === 0 || g7 === 1)) || embeddedV4Blocked();
  }
  // IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96), NAT64 (64:ff9b::/96)
  if (
    (g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      ((g4 === 0 && g5 === 0xffff) || (g4 === 0xffff && g5 === 0))) ||
    (g0 === 0x0064 &&
      g1 === 0xff9b &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0)
  ) {
    return embeddedV4Blocked();
  }

  return (
    (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) || // NAT64 local-use
    (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) || // Discard-only 100::/64
    (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) || // Teredo & documentation
    g0 === 0x2002 || // 6to4
    (g0 & 0xfe00) === 0xfc00 || // Unique local fc00::/7
    (g0 & 0xffc0) === 0xfe80 || // Link-local fe80::/10
    (g0 & 0xffc0) === 0xfec0 || // Deprecated site-local fec0::/10
    (g0 & 0xff00) === 0xff00 // Multicast ff00::/8
  );
}

export function isBlockedIpAddress(ip: string): boolean {
  const cleaned = stripZoneId(stripBrackets(ip.trim())).toLowerCase();
  if (!cleaned) return true;

  const v4 = parseIpv4Octets(cleaned);
  if (v4) return isBlockedIpv4Octets(v4[0], v4[1], v4[2]);

  const v6 = parseIpv6Groups(cleaned);
  return v6 ? isBlockedIpv6Groups(v6) : true;
}

export function normalizeDomain(raw: string): string | null {
  let candidate = raw
    .trim()
    .toLowerCase()
    .replace(/^\*?\.|\.+$/g, "");
  // Strip any remaining trailing dots after leading prefix removal
  candidate = candidate.replace(/\.+$/, "");
  if (!candidate || candidate.length > 253) return null;
  for (const label of candidate.split(".")) {
    if (
      !label ||
      label.length > 63 ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    ) {
      return null;
    }
  }
  return candidate;
}

function normalizeHostnameForMatch(hostname: string): string {
  return stripBrackets(hostname.trim()).toLowerCase().replace(/\.+$/, "");
}

export function matchesDomainList(
  hostname: string,
  domains: readonly string[],
): boolean {
  const host = normalizeHostnameForMatch(hostname);
  if (!host) return false;
  return domains.some((entry) => {
    const normalized = normalizeDomain(entry);
    return (
      normalized !== null &&
      (host === normalized || host.endsWith(`.${normalized}`))
    );
  });
}

function isBlockedHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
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
  if (!hostname) {
    throw new Error("URL must include a hostname.");
  }

  const domainPolicy = options?.domainPolicy;
  if (domainPolicy?.allowedDomains?.length) {
    const validAllowed = domainPolicy.allowedDomains
      .map(normalizeDomain)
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
    domainPolicy?.blockedDomains?.length &&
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

    if (isIP(stripZoneId(hostname)) !== 0) {
      if (isBlockedIpAddress(hostname)) {
        throw new Error(
          `Access to private or reserved IP address "${hostname}" is not allowed.`,
        );
      }
    } else {
      const addresses = await (options?.lookupFn ?? defaultLookup)(hostname);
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
      if (done) break;
      if (!value?.byteLength) continue;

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

  return {
    body: new TextDecoder("utf-8", { fatal: false }).decode(combined),
    byteLength: totalBytes,
    truncated,
  };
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
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  const sensitiveHeaderNames = new Set<string>(DEFAULT_SENSITIVE_HEADERS);
  for (const name of options?.sensitiveHeaders ?? []) {
    const normalized = name.trim().toLowerCase();
    if (normalized) sensitiveHeaderNames.add(normalized);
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
      ...(currentHeaders !== null
        ? { headers: new Headers(currentHeaders) }
        : {}),
      ...(currentBody !== null &&
      currentMethod !== "GET" &&
      currentMethod !== "HEAD"
        ? { body: currentBody }
        : {}),
    };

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
