import { describe, expect, test } from "bun:test";
import { isRegularExecuteTool, isServerTool } from "@openrouter/agent";
import type { DnsLookupFn, FetchLike } from "./safe-fetch.ts";
import {
  createWebSearchTool,
  parseDuckDuckGoHtml,
  searchDuckDuckGo,
} from "./web-search.ts";

const publicLookup: DnsLookupFn = async () => [
  { address: "52.142.124.215", family: 4 },
];

const SAMPLE_DDG_HTML = `
<html>
  <body>
    <div class="result result--ad results_links">
      <h2 class="result__title">
        <a class="result__a" href="https://ads.example.com/buy">Sponsored Ad</a>
      </h2>
      <a class="result__snippet">Buy stuff</a>
    </div>
    <div class="result results_links">
      <h2 class="result__title">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2Fdocs&amp;rut=abc">Bun &amp; <b>Docs</b></a>
      </h2>
      <a class="result__snippet">Fast all-in-one <b>JavaScript</b> runtime &amp; toolkit.</a>
    </div>
    <div class="result results_links">
      <h2 class="result__title">
        <a class="result__a" href="https://example.org/guide">Example Guide</a>
      </h2>
      <div class="result__snippet">Step-by-step &#39;guide&#39; to testing.</div>
    </div>
    <div class="result results_links">
      <h2 class="result__title">
        <a class="result__a" href="https://example.org/third">Third Result</a>
      </h2>
      <a class="result__snippet">Should be excluded when maxResults is 2.</a>
    </div>
  </body>
</html>
`;

describe("parseDuckDuckGoHtml", () => {
  test("extracts non-ad results, unwraps uddg redirect URLs, decodes entities, and honors maxResults", () => {
    const items = parseDuckDuckGoHtml(SAMPLE_DDG_HTML, 2);
    expect(items).toEqual([
      {
        title: "Bun & Docs",
        url: "https://bun.sh/docs",
        snippet: "Fast all-in-one JavaScript runtime & toolkit.",
      },
      {
        title: "Example Guide",
        url: "https://example.org/guide",
        snippet: "Step-by-step 'guide' to testing.",
      },
    ]);
  });
});

describe("searchDuckDuckGo", () => {
  test("queries DuckDuckGo HTML endpoint and parses results", async () => {
    let requestedUrl = "";
    const fetchFn: FetchLike = async (input) => {
      requestedUrl = String(input);
      return new Response(SAMPLE_DDG_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    };

    const results = await searchDuckDuckGo("bun runtime", {
      maxResults: 3,
      fetchFn,
      lookupFn: publicLookup,
    });

    expect(requestedUrl).toBe(
      "https://html.duckduckgo.com/html/?q=bun%20runtime",
    );
    expect(results).toHaveLength(3);
    expect(results[0]?.url).toBe("https://bun.sh/docs");
  });
});

describe("createWebSearchTool", () => {
  test("returns OpenRouter server tool when provider is openrouter", () => {
    const tool = createWebSearchTool({
      provider: "openrouter",
      maxResults: 6,
      maxOutputChars: 6_000,
    });

    expect(isServerTool(tool)).toBe(true);
    if (!isServerTool(tool)) {
      throw new Error("Expected server tool");
    }
    expect(tool.config).toEqual({
      type: "openrouter:web_search",
      parameters: {
        engine: "auto",
        maxResults: 6,
        maxCharacters: 1_000,
      },
    });
  });

  test("returns DuckDuckGo client tool that formats and caps search results", async () => {
    const tool = createWebSearchTool({
      provider: "duckduckgo",
      maxResults: 2,
      maxOutputChars: 140,
      fetchFn: async () =>
        new Response(SAMPLE_DDG_HTML, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      lookupFn: publicLookup,
    });

    expect(isRegularExecuteTool(tool)).toBe(true);
    if (!isRegularExecuteTool(tool)) {
      throw new Error("Expected regular execute tool");
    }
    expect(tool.function.name).toBe("web_search");

    const output = (await tool.function.execute({ query: "bun" })) as string;
    expect(output.length).toBeLessThanOrEqual(140);
    expect(output).toContain("1. Bun & Docs");
    expect(output).toContain("URL: https://bun.sh/docs");
  });
});
