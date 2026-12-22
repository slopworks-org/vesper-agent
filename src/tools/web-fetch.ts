import { serverTool, type Tool } from "@openrouter/agent";

export interface UrlFetchToolOptions {
  allowedDomains?: readonly string[] | undefined;
  blockedDomains?: readonly string[] | undefined;
  maxOutputChars?: number | undefined;
  maxUses?: number | undefined;
}

const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const MIN_MAX_CONTENT_TOKENS = 250;
const TRUNCATED_SUFFIX = "\n… [truncated]";

export function truncateToolOutput(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= TRUNCATED_SUFFIX.length) {
    return text.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
}

function normalizeDomainList(
  domains?: readonly string[] | undefined,
): string[] {
  if (!domains || domains.length === 0) {
    return [];
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of domains) {
    const normalized = raw.trim().toLowerCase();
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    unique.push(normalized);
  }
  unique.sort();
  return unique;
}

export function createUrlFetchTool(options: UrlFetchToolOptions = {}): Tool {
  const maxOutputChars =
    options.maxOutputChars !== undefined &&
    Number.isFinite(options.maxOutputChars)
      ? Math.max(0, Math.floor(options.maxOutputChars))
      : DEFAULT_MAX_OUTPUT_CHARS;
  const maxContentTokens = Math.max(
    MIN_MAX_CONTENT_TOKENS,
    Math.floor(maxOutputChars / 4),
  );
  const allowedDomains = normalizeDomainList(options.allowedDomains);
  const blockedDomains = normalizeDomainList(options.blockedDomains);
  const maxUses =
    options.maxUses !== undefined && Number.isFinite(options.maxUses)
      ? Math.max(1, Math.floor(options.maxUses))
      : undefined;

  return serverTool({
    type: "openrouter:web_fetch",
    parameters: {
      engine: "auto",
      maxContentTokens,
      ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
      ...(blockedDomains.length > 0 ? { blockedDomains } : {}),
      ...(maxUses !== undefined ? { maxUses } : {}),
    },
  });
}
