import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  type CreateMcpServerInput,
  McpServerStore,
  McpValidationError,
  maskSecret,
} from "./mcp-store.ts";

const BASE_NOW = 1_750_000_000_000;
const EXAMPLE_URL = "https://example.com/mcp";

function withStore(
  fn: (store: McpServerStore, tick: (ms?: number) => number) => void,
): void {
  let now = BASE_NOW;
  const db = new Database(":memory:");
  try {
    fn(new McpServerStore(db, () => now), (ms = 0) => (now += ms));
  } finally {
    db.close();
  }
}

describe("maskSecret", () => {
  test("masks secret strings safely without leaking short values", () => {
    expect(maskSecret(null)).toBeNull();
    expect(maskSecret("")).toBeNull();
    expect(maskSecret("short")).toBe("••••");
    expect(maskSecret("Bearer super-secret-1234")).toBe("••••1234");
  });
});

describe("McpServerStore", () => {
  test("creates, lists, updates (preserving/clearing secrets), records discovery, and summarizes servers", () => {
    withStore((store, tick) => {
      const created = store.create({
        name: "Linear MCP",
        url: "https://mcp.linear.app/sse",
        authHeaderName: "Authorization",
        authHeaderValue: "Bearer secret-token-9876",
        timeoutMs: 10_000,
        toolAccessMode: "allowlist",
        toolList: [" list_issues ", "create_issue", "list_issues", ""],
      });

      expect(created.id).toMatch(/^linear-mcp-[0-9a-f]{6}$/);
      expect(created).toMatchObject({
        name: "Linear MCP",
        enabled: true,
        authHeaderName: "Authorization",
        authHeaderValue: "Bearer secret-token-9876",
        toolList: ["list_issues", "create_issue"],
        lastStatus: "unknown",
        cachedTools: [],
      });

      // Update without authHeaderValue preserves existing secret
      tick(1_000);
      expect(
        store.update(created.id, { name: "Linear Prod", timeoutMs: 20_000 }),
      ).toMatchObject({
        name: "Linear Prod",
        timeoutMs: 20_000,
        authHeaderValue: "Bearer secret-token-9876",
      });

      // Clearing authHeaderValue with empty string or null clears it
      tick(1_000);
      expect(
        store.update(created.id, { authHeaderValue: "" })?.authHeaderValue,
      ).toBeNull();
      expect(
        store.update(created.id, { authHeaderValue: "Bearer new-secret" })
          ?.authHeaderValue,
      ).toBe("Bearer new-secret");
      expect(
        store.update(created.id, { authHeaderValue: null })?.authHeaderValue,
      ).toBeNull();

      // Record successful discovery
      tick(5_000);
      const discovered = store.recordDiscoveryResult(created.id, {
        ok: true,
        tools: [
          {
            name: "list_issues",
            description: "List Linear issues",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      });
      expect(discovered).toMatchObject({
        lastStatus: "ok",
        lastError: null,
        lastCheckedAt: tick(),
      });
      expect(discovered?.cachedTools).toHaveLength(1);

      // Record failed discovery on a second server
      const second = store.create({
        name: "Broken Server",
        url: "https://broken.example.com/mcp",
        enabled: false,
      });
      store.recordDiscoveryResult(second.id, {
        ok: false,
        error: "Connection timed out",
      });

      expect(store.getSummary()).toEqual({
        totalCount: 2,
        enabledCount: 1,
        healthyCount: 1,
        errorCount: 1,
        cachedToolCount: 1,
      });
      expect(store.list()).toHaveLength(2);
      expect(store.delete(second.id)).toBe(true);
      expect(store.delete(second.id)).toBe(false);
      expect(store.getById(second.id)).toBeNull();
    });
  });

  test("validates input fields and throws McpValidationError", () => {
    withStore((store) => {
      const invalidCases: CreateMcpServerInput[] = [
        { name: "   ", url: EXAMPLE_URL },
        { name: "x".repeat(81), url: EXAMPLE_URL },
        { name: "Bad Proto", url: "ftp://example.com/mcp" },
        { name: "Creds", url: "https://user:pass@example.com/mcp" },
        { name: "Low Timeout", url: EXAMPLE_URL, timeoutMs: 500 },
        { name: "High Timeout", url: EXAMPLE_URL, timeoutMs: 120_000 },
        {
          name: "Bad Header",
          url: EXAMPLE_URL,
          authHeaderName: "Invalid Header!",
        },
        {
          name: "Missing Header Name",
          url: EXAMPLE_URL,
          authHeaderValue: "secret",
        },
        {
          name: "Too Many Tools",
          url: EXAMPLE_URL,
          toolList: Array.from({ length: 101 }, (_, i) => `tool_${i}`),
        },
        ...[
          "host",
          "Host",
          "Content-Length",
          "Transfer-Encoding",
          "Connection",
          "Content-Type",
          "Accept",
          "Mcp-Session-Id",
          "MCP-Protocol-Version",
        ].map((authHeaderName) => ({
          name: "Reserved Header",
          url: EXAMPLE_URL,
          authHeaderName,
          authHeaderValue: "secret",
        })),
      ];
      for (const input of invalidCases) {
        expect(() => store.create(input)).toThrow(McpValidationError);
      }

      const valid = store.create({ name: "Valid Server", url: EXAMPLE_URL });
      expect(() =>
        store.update(valid.id, {
          authHeaderName: "content-type",
          authHeaderValue: "text/plain",
        }),
      ).toThrow(McpValidationError);
    });
  });

  test("resets cached discovery state when server URL changes, but preserves it on non-URL updates", () => {
    withStore((store, tick) => {
      const server = store.create({
        name: "Docs MCP",
        url: "https://mcp-a.example.com/rpc",
      });

      tick(1_000);
      store.recordDiscoveryResult(server.id, {
        ok: true,
        tools: [{ name: "search_docs", description: "Search docs" }],
      });

      // Updating name or passing the same URL preserves cached discovery
      tick(1_000);
      const sameUrl = store.update(server.id, {
        name: "Docs MCP Renamed",
        url: "https://mcp-a.example.com/rpc",
      });
      expect(sameUrl).toMatchObject({
        lastStatus: "ok",
        lastCheckedAt: BASE_NOW + 1_000,
      });
      expect(sameUrl?.cachedTools).toHaveLength(1);

      // Record an error state too so we verify lastError is cleared on URL change
      tick(1_000);
      store.recordDiscoveryResult(server.id, { ok: false, error: "HTTP 502" });

      // Changing the URL resets cached tools, status, error, and lastCheckedAt
      tick(1_000);
      expect(
        store.update(server.id, { url: "https://mcp-b.example.com/rpc" }),
      ).toMatchObject({
        url: "https://mcp-b.example.com/rpc",
        cachedTools: [],
        lastStatus: "unknown",
        lastError: null,
        lastCheckedAt: null,
      });
    });
  });

  test("getSummary cachedToolCount matches list() when cached_tools_json contains malformed entries", () => {
    const db = new Database(":memory:");
    try {
      const store = new McpServerStore(db, () => BASE_NOW);
      const server = store.create({ name: "Dirty Cache", url: EXAMPLE_URL });
      db.run("UPDATE mcp_servers SET cached_tools_json = ? WHERE id = ?", [
        JSON.stringify([
          { name: "valid_tool" },
          { name: 123 },
          { description: "missing name" },
          "not-an-object",
          null,
          { name: "second_valid", description: "ok" },
        ]),
        server.id,
      ]);

      const listed = store.list();
      expect(listed[0]?.cachedTools.map((t) => t.name)).toEqual([
        "valid_tool",
        "second_valid",
      ]);
      expect(store.getSummary().cachedToolCount).toBe(
        listed[0]!.cachedTools.length,
      );
    } finally {
      db.close();
    }
  });
});
