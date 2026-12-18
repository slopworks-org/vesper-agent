import { describe, expect, test } from "bun:test";
import { isRegularExecuteTool } from "@openrouter/agent";
import type { DnsLookupFn } from "./safe-fetch.ts";
import {
  createUrlFetchTool,
  extractReadableText,
  truncateToolOutput,
} from "./web-fetch.ts";

const publicLookup: DnsLookupFn = async () => [
  { address: "93.184.216.34", family: 4 },
];

describe("truncateToolOutput", () => {
  test("returns text unchanged when within limit and strictly caps when exceeding limit", () => {
    expect(truncateToolOutput("short", 10)).toBe("short");
    expect(truncateToolOutput("short", 0)).toBe("");

    const capped = truncateToolOutput("a".repeat(200), 50);
    expect(capped.length).toBeLessThanOrEqual(50);
    expect(capped.endsWith("[truncated]")).toBe(true);

    const tiny = truncateToolOutput("abcdef", 4);
    expect(tiny).toBe("abcd");
  });
});

describe("extractReadableText", () => {
  test("strips non-content HTML tags, extracts title, preserves block breaks, and decodes entities", () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Hello &amp; Welcome &#8212; Docs</title>
          <style>body { color: red; }</style>
          <script>window.secret = "hidden";</script>
        </head>
        <body>
          <!-- ignored comment -->
          <noscript>Enable JS</noscript>
          <svg><path d="M0 0" /></svg>
          <template><p>Template text</p></template>
          <h1>Heading &lt;1&gt;</h1>
          <p>First &quot;paragraph&quot; with&#39;s &nbsp; spacing &amp; &#x1F600;.</p>
          <ul><li>Item A</li><li>Item B</li></ul>
          <div>Line 1<br/>Line 2</div>
        </body>
      </html>`;

    const extracted = extractReadableText(html, "text/html; charset=utf-8");
    expect(extracted.title).toBe("Hello & Welcome — Docs");
    expect(extracted.text).not.toContain("hidden");
    expect(extracted.text).not.toContain("color: red");
    expect(extracted.text).not.toContain("Enable JS");
    expect(extracted.text).not.toContain("Template text");
    expect(extracted.text).toContain("Heading <1>");
    expect(extracted.text).toContain('First "paragraph" with\'s spacing & 😀.');
    expect(extracted.text).toContain("Item A\nItem B");
    expect(extracted.text).toContain("Line 1\nLine 2");
  });

  test("pretty-prints JSON documents and preserves plain text", () => {
    const json = extractReadableText('{"a":1,"b":[2,3]}', "application/json");
    expect(json.text).toBe('{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}');

    const vendorJson = extractReadableText(
      '{"ok":true}',
      "application/problem+json",
    );
    expect(vendorJson.text).toBe('{\n  "ok": true\n}');

    const plain = extractReadableText("hello\r\n\r\n\r\nworld", "text/plain");
    expect(plain.text).toBe("hello\n\nworld");
  });
});

describe("createUrlFetchTool", () => {
  test("fetches HTML page, formats title/body, and caps output length", async () => {
    const tool = createUrlFetchTool({
      maxOutputChars: 120,
      fetchFn: async () =>
        new Response(
          `<html><head><title>Example Page</title></head><body><p>${"hello ".repeat(40)}</p></body></html>`,
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
      lookupFn: publicLookup,
    });
    expect(isRegularExecuteTool(tool)).toBe(true);
    if (!isRegularExecuteTool(tool)) {
      throw new Error("Expected regular execute tool");
    }

    expect(tool.function.name).toBe("fetch_url");
    const output = (await tool.function.execute({
      url: "https://example.com/article",
    })) as string;

    expect(output.length).toBeLessThanOrEqual(120);
    expect(output).toContain("URL: https://example.com/article");
    expect(output).toContain("Title: Example Page");
    expect(output.endsWith("[truncated]")).toBe(true);
  });

  test("rejects binary content types cleanly", async () => {
    const tool = createUrlFetchTool({
      fetchFn: async () =>
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      lookupFn: publicLookup,
    });
    if (!isRegularExecuteTool(tool)) {
      throw new Error("Expected regular execute tool");
    }

    const output = (await tool.function.execute({
      url: "https://example.com/logo.png",
    })) as string;
    expect(output).toContain("Unsupported content type");
    expect(output).toContain("image/png");
  });

  test("enforces domain policy and SSRF protection cleanly", async () => {
    const tool = createUrlFetchTool({
      allowedDomains: ["docs.example.com"],
      fetchFn: async () => new Response("ok"),
      lookupFn: publicLookup,
    });
    if (!isRegularExecuteTool(tool)) {
      throw new Error("Expected regular execute tool");
    }

    const blockedDomain = (await tool.function.execute({
      url: "https://other.example.net/",
    })) as string;
    expect(blockedDomain).toContain("Error fetching URL:");
    expect(blockedDomain).toContain("not in the allowed domains");

    const ssrfTool = createUrlFetchTool({
      fetchFn: async () => new Response("secret"),
    });
    if (!isRegularExecuteTool(ssrfTool)) {
      throw new Error("Expected regular execute tool");
    }
    const ssrfResult = (await ssrfTool.function.execute({
      url: "http://127.0.0.1:8080/admin",
    })) as string;
    expect(ssrfResult).toContain("Error fetching URL:");
    expect(ssrfResult).toContain("private or reserved IP");
  });
});
