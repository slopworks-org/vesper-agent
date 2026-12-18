import { serverTool, type Tool, tool } from "@openrouter/agent";
import { z } from "zod";
import { type DnsLookupFn, type FetchLike, safeFetch } from "./safe-fetch.ts";
import { decodeHtmlEntities, truncateToolOutput } from "./web-fetch.ts";

export type WebSearchProvider = "openrouter" | "duckduckgo";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface DuckDuckGoSearchOptions {
  maxResults?: number | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  fetchFn?: FetchLike | undefined;
  lookupFn?: DnsLookupFn | undefined;
}

export interface WebSearchToolOptions {
  provider: WebSearchProvider;
  maxResults?: number | undefined;
  maxOutputChars?: number | undefined;
  timeoutMs?: number | undefined;
  fetchFn?: FetchLike | undefined;
  lookupFn?: DnsLookupFn | undefined;
}

const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const DUCKDUCKGO_HTML_ENDPOINT = "https://html.duckduckgo.com/html/";

function stripTagsAndDecode(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapDuckDuckGoUrl(rawHref: string): string | null {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (decoded.length === 0) {
    return null;
  }

  let normalized = decoded;
  if (normalized.startsWith("//")) {
    normalized = `https:${normalized}`;
  } else if (normalized.startsWith("/")) {
    normalized = `https://duckduckgo.com${normalized}`;
  }

  try {
    const parsed = new URL(normalized);
    if (
      (parsed.hostname === "duckduckgo.com" ||
        parsed.hostname.endsWith(".duckduckgo.com")) &&
      parsed.pathname.startsWith("/l/")
    ) {
      const uddg = parsed.searchParams.get("uddg");
      if (uddg) {
        const target = new URL(uddg);
        if (target.protocol === "http:" || target.protocol === "https:") {
          return target.toString();
        }
        return null;
      }
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function parseDuckDuckGoHtml(
  html: string,
  maxResults: number,
): WebSearchResultItem[] {
  const limit = Math.max(0, Math.floor(maxResults));
  if (limit === 0 || html.trim().length === 0) {
    return [];
  }

  const results: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();

  const anchorRegex =
    /<a\b([^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
  const matches: Array<{
    attrs: string;
    innerHtml: string;
    index: number;
    endIndex: number;
  }> = [];

  for (let m = anchorRegex.exec(html); m !== null; m = anchorRegex.exec(html)) {
    matches.push({
      attrs: m[1] ?? "",
      innerHtml: m[2] ?? "",
      index: m.index,
      endIndex: m.index + m[0].length,
    });
  }

  for (let i = 0; i < matches.length && results.length < limit; i++) {
    const current = matches[i]!;
    const nextStart = matches[i + 1]?.index ?? html.length;

    // Skip sponsored/ad blocks if the enclosing result container has class result--ad
    const prefixStart = Math.max(0, current.index - 600);
    const precedingContext = html.slice(prefixStart, current.index);
    const containerMatches = Array.from(
      precedingContext.matchAll(
        /<div\b[^>]*\bclass="([^"]*\bresult\b[^"]*)"/gi,
      ),
    );
    const lastContainerClasses =
      containerMatches[containerMatches.length - 1]?.[1] ?? "";
    if (/\bresult--ad\b/i.test(lastContainerClasses)) {
      continue;
    }

    const hrefMatch = /\bhref=(?:"([^"]*)"|'([^']*)')/i.exec(current.attrs);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? "";
    const url = unwrapDuckDuckGoUrl(rawHref);
    if (!url || seenUrls.has(url)) {
      continue;
    }

    const title = stripTagsAndDecode(current.innerHtml);
    if (title.length === 0) {
      continue;
    }

    const blockHtml = html.slice(current.endIndex, nextStart);
    const snippetMatch =
      /<(?:a|div|span)\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(
        blockHtml,
      );
    const snippet = snippetMatch?.[1]
      ? stripTagsAndDecode(snippetMatch[1])
      : "";

    seenUrls.add(url);
    results.push({ title, url, snippet });
  }

  return results;
}

export async function searchDuckDuckGo(
  query: string,
  options: DuckDuckGoSearchOptions = {},
): Promise<WebSearchResultItem[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const searchUrl = `${DUCKDUCKGO_HTML_ENDPOINT}?q=${encodeURIComponent(trimmed)}`;

  const response = await safeFetch(searchUrl, {
    method: "GET",
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    fetchFn: options.fetchFn,
    lookupFn: options.lookupFn,
    headers: {
      Accept: "text/html, application/xhtml+xml;q=0.9, */*;q=0.1",
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent":
        "Mozilla/5.0 (compatible; vesper-agent/0.1; +https://github.com/slopworks-org/vesper-agent)",
    },
  });

  if (response.status >= 400) {
    throw new Error(`DuckDuckGo search failed with HTTP ${response.status}.`);
  }

  return parseDuckDuckGoHtml(response.body, maxResults);
}

export function createWebSearchTool(options: WebSearchToolOptions): Tool {
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  if (options.provider === "openrouter") {
    return serverTool({
      type: "openrouter:web_search",
      parameters: {
        engine: "auto",
        maxResults,
        maxCharacters: Math.min(
          2000,
          Math.max(300, Math.floor(maxOutputChars / Math.max(1, maxResults))),
        ),
      },
    });
  }

  return tool({
    name: "web_search",
    description:
      "Search the public web for up-to-date information and return matching page titles, URLs, and snippets.",
    inputSchema: z.object({
      query: z.string().trim().min(1).max(300),
    }),
    execute: async ({ query }, ctx) => {
      try {
        const items = await searchDuckDuckGo(query, {
          maxResults,
          timeoutMs: options.timeoutMs,
          signal: ctx?.signal,
          fetchFn: options.fetchFn,
          lookupFn: options.lookupFn,
        });

        if (items.length === 0) {
          return truncateToolOutput(
            `No search results found for "${query}".`,
            maxOutputChars,
          );
        }

        const formatted = items
          .map((item, idx) => {
            const lines = [`${idx + 1}. ${item.title}`, `   URL: ${item.url}`];
            if (item.snippet.length > 0) {
              lines.push(`   ${item.snippet}`);
            }
            return lines.join("\n");
          })
          .join("\n\n");

        return truncateToolOutput(formatted, maxOutputChars);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return truncateToolOutput(
          `Error performing web search: ${message}`,
          maxOutputChars,
        );
      }
    },
  });
}
