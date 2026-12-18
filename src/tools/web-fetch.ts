import { type Tool, tool } from "@openrouter/agent";
import { z } from "zod";
import { type DnsLookupFn, type FetchLike, safeFetch } from "./safe-fetch.ts";

export interface UrlFetchToolOptions {
  allowedDomains?: readonly string[] | undefined;
  blockedDomains?: readonly string[] | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  maxOutputChars?: number | undefined;
  allowPrivateNetwork?: boolean | undefined;
  fetchFn?: FetchLike | undefined;
  lookupFn?: DnsLookupFn | undefined;
}

const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const TRUNCATED_SUFFIX = "\n… [truncated]";

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g,
    (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const codePoint = Number.parseInt(entity.slice(2), 16);
        if (
          Number.isInteger(codePoint) &&
          codePoint >= 0 &&
          codePoint <= 0x10ffff
        ) {
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      if (entity.startsWith("#")) {
        const codePoint = Number.parseInt(entity.slice(1), 10);
        if (
          Number.isInteger(codePoint) &&
          codePoint >= 0 &&
          codePoint <= 0x10ffff
        ) {
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      const mapped = NAMED_HTML_ENTITIES[entity.toLowerCase()];
      return mapped !== undefined ? mapped : match;
    },
  );
}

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

function parseMimeType(contentType: string): string {
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

function isSupportedContentType(contentType: string, body: string): boolean {
  const mime = parseMimeType(contentType);
  if (mime === "") {
    return !body.includes("\0");
  }
  if (mime.startsWith("text/")) {
    return true;
  }
  if (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/xhtml+xml"
  ) {
    return true;
  }
  if (mime.endsWith("+json") || mime.endsWith("+xml")) {
    return true;
  }
  return false;
}

function normalizeWhitespace(input: string): string {
  const normalized = input.replace(/\r\n?/g, "\n");
  const lines = normalized
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim());
  const collapsed: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line.length === 0) {
      blankRun++;
      if (blankRun <= 1 && collapsed.length > 0) {
        collapsed.push("");
      }
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }
  return collapsed.join("\n");
}

function extractHtmlText(html: string): {
  title?: string | undefined;
  text: string;
} {
  let title: string | undefined;
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch?.[1] !== undefined) {
    const cleanedTitle = decodeHtmlEntities(
      titleMatch[1].replace(/<[^>]+>/g, ""),
    )
      .replace(/\s+/g, " ")
      .trim();
    if (cleanedTitle.length > 0) {
      title = cleanedTitle;
    }
  }

  let stripped = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ")
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, " ");

  stripped = stripped
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:li|tr|dt|dd)>/gi, "\n")
    .replace(/<(?:li|tr|dt|dd)\b[^>]*>/gi, "")
    .replace(
      /<\/?(?:p|div|h[1-6]|section|article|header|footer|blockquote|pre|hr|table|ul|ol)\b[^>]*>/gi,
      "\n",
    )
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(stripped);
  const text = normalizeWhitespace(decoded);

  return title !== undefined ? { title, text } : { text };
}

export function extractReadableText(
  body: string,
  contentType: string,
): { title?: string | undefined; text: string } {
  const mime = parseMimeType(contentType);

  if (mime === "text/html" || mime === "application/xhtml+xml") {
    return extractHtmlText(body);
  }

  if (mime === "application/json" || mime.endsWith("+json")) {
    try {
      const parsed: unknown = JSON.parse(body);
      return { text: JSON.stringify(parsed, null, 2) };
    } catch {
      return { text: normalizeWhitespace(body) };
    }
  }

  return { text: normalizeWhitespace(body) };
}

export function createUrlFetchTool(options: UrlFetchToolOptions = {}): Tool {
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  return tool({
    name: "fetch_url",
    description:
      "Fetch the readable text content of a public HTTP/HTTPS webpage, JSON API, or text/XML document.",
    inputSchema: z.object({
      url: z.string().url(),
    }),
    execute: async ({ url }, ctx) => {
      try {
        const result = await safeFetch(url, {
          timeoutMs: options.timeoutMs,
          maxBytes: options.maxBytes,
          allowPrivateNetwork: options.allowPrivateNetwork,
          domainPolicy: {
            allowedDomains: options.allowedDomains,
            blockedDomains: options.blockedDomains,
          },
          signal: ctx?.signal,
          fetchFn: options.fetchFn,
          lookupFn: options.lookupFn,
          headers: {
            Accept:
              "text/html, application/xhtml+xml, application/json, text/plain, application/xml;q=0.9, */*;q=0.1",
            "User-Agent":
              "vesper-agent/0.1 (+https://github.com/slopworks-org/vesper-agent)",
          },
        });

        if (!isSupportedContentType(result.contentType, result.body)) {
          return truncateToolOutput(
            `Error: Unsupported content type "${result.contentType}" at ${result.url}. Only text, HTML, JSON, and XML content can be fetched.`,
            maxOutputChars,
          );
        }

        if (result.status >= 400) {
          const extracted = extractReadableText(
            result.body,
            result.contentType,
          );
          const snippet = extracted.text.slice(0, 500);
          const detail = snippet.length > 0 ? `\n${snippet}` : "";
          return truncateToolOutput(
            `HTTP ${result.status} fetching ${result.url}.${detail}`,
            maxOutputChars,
          );
        }

        const extracted = extractReadableText(result.body, result.contentType);
        const headerLines = [`URL: ${result.url}`];
        if (extracted.title) {
          headerLines.push(`Title: ${extracted.title}`);
        }
        if (result.truncated) {
          headerLines.push(
            "Note: Response body exceeded byte limit and was truncated.",
          );
        }

        const bodyText =
          extracted.text.length > 0 ? extracted.text : "(empty response body)";
        const combined = `${headerLines.join("\n")}\n\n${bodyText}`;
        return truncateToolOutput(combined, maxOutputChars);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return truncateToolOutput(
          `Error fetching URL: ${message}`,
          maxOutputChars,
        );
      }
    },
  });
}
