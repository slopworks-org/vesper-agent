import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { McpServerStore, McpValidationError, maskSecret } from "./mcp-store.ts";

const BASE_NOW = 1_750_000_000_000;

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
    let now = BASE_NOW;
    const db = new Database(":memory:");
    try {
      const store = new McpServerStore(db, () => now);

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
      expect(created.name).toBe("Linear MCP");
      expect(created.enabled).toBe(true);
      expect(created.authHeaderName).toBe("Authorization");
      expect(created.authHeaderValue).toBe("Bearer secret-token-9876");
      expect(created.toolList).toEqual(["list_issues", "create_issue"]);
      expect(created.lastStatus).toBe("unknown");
      expect(created.cachedTools).toEqual([]);

      // Update without authHeaderValue preserves existing secret
      now += 1_000;
      const updated1 = store.update(created.id, {
        name: "Linear Prod",
        timeoutMs: 20_000,
      });
      expect(updated1?.name).toBe("Linear Prod");
      expect(updated1?.timeoutMs).toBe(20_000);
      expect(updated1?.authHeaderValue).toBe("Bearer secret-token-9876");

      // Clearing authHeaderValue with empty string clears it
      now += 1_000;
      const updated2 = store.update(created.id, {
        authHeaderValue: "",
      });
      expect(updated2?.authHeaderValue).toBeNull();

      // Setting a new secret and then clearing authHeaderValue with null
      const updated3 = store.update(created.id, {
        authHeaderValue: "Bearer new-secret",
      });
      expect(updated3?.authHeaderValue).toBe("Bearer new-secret");
      const updated4 = store.update(created.id, {
        authHeaderValue: null,
      });
      expect(updated4?.authHeaderValue).toBeNull();

      // Record successful discovery
      now += 5_000;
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
      expect(discovered?.lastStatus).toBe("ok");
      expect(discovered?.lastError).toBeNull();
      expect(discovered?.lastCheckedAt).toBe(now);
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
    } finally {
      db.close();
    }
  });

  test("validates input fields and throws McpValidationError", () => {
    const db = new Database(":memory:");
    try {
      const store = new McpServerStore(db, () => BASE_NOW);

      expect(() =>
        store.create({ name: "   ", url: "https://example.com/mcp" }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({
          name: "x".repeat(81),
          url: "https://example.com/mcp",
        }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({ name: "Bad Proto", url: "ftp://example.com/mcp" }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({
          name: "Creds",
          url: "https://user:pass@example.com/mcp",
        }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({
          name: "Low Timeout",
          url: "https://example.com/mcp",
          timeoutMs: 500,
        }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({
          name: "High Timeout",
          url: "https://example.com/mcp",
          timeoutMs: 120_000,
        }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({
          name: "Bad Header",
          url: "https://example.com/mcp",
          authHeaderName: "Invalid Header!",
        }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({
          name: "Missing Header Name",
          url: "https://example.com/mcp",
          authHeaderValue: "secret",
        }),
      ).toThrow(McpValidationError);

      expect(() =>
        store.create({
          name: "Too Many Tools",
          url: "https://example.com/mcp",
          toolList: Array.from({ length: 101 }, (_, i) => `tool_${i}`),
        }),
      ).toThrow(McpValidationError);

      const reservedHeaders = [
        "host",
        "Host",
        "Content-Length",
        "Transfer-Encoding",
        "Connection",
        "Content-Type",
        "Accept",
        "Mcp-Session-Id",
        "MCP-Protocol-Version",
      ];
      for (const headerName of reservedHeaders) {
        expect(() =>
          store.create({
            name: "Reserved Header",
            url: "https://example.com/mcp",
            authHeaderName: headerName,
            authHeaderValue: "secret",
          }),
        ).toThrow(McpValidationError);
      }

      const validServer = store.create({
        name: "Valid Server",
        url: "https://example.com/mcp",
      });
      expect(() =>
        store.update(validServer.id, {
          authHeaderName: "content-type",
          authHeaderValue: "text/plain",
        }),
      ).toThrow(McpValidationError);
    } finally {
      db.close();
    }
  });

  test("resets cached discovery state when server URL changes, but preserves it on non-URL updates", () => {
    let now = BASE_NOW;
    const db = new Database(":memory:");
    try {
      const store = new McpServerStore(db, () => now);
      const server = store.create({
        name: "Docs MCP",
        url: "https://mcp-a.example.com/rpc",
      });

      now += 1_000;
      store.recordDiscoveryResult(server.id, {
        ok: true,
        tools: [{ name: "search_docs", description: "Search docs" }],
      });

      // Updating name or passing the same URL preserves cached discovery
      now += 1_000;
      const sameUrl = store.update(server.id, {
        name: "Docs MCP Renamed",
        url: "https://mcp-a.example.com/rpc",
      });
      expect(sameUrl?.lastStatus).toBe("ok");
      expect(sameUrl?.lastCheckedAt).toBe(BASE_NOW + 1_000);
      expect(sameUrl?.cachedTools).toHaveLength(1);

      // Record an error state too so we verify lastError is cleared on URL change
      now += 1_000;
      store.recordDiscoveryResult(server.id, {
        ok: false,
        error: "HTTP 502",
      });

      // Changing the URL resets cached tools, status, error, and lastCheckedAt
      now += 1_000;
      const moved = store.update(server.id, {
        url: "https://mcp-b.example.com/rpc",
      });
      expect(moved?.url).toBe("https://mcp-b.example.com/rpc");
      expect(moved?.cachedTools).toEqual([]);
      expect(moved?.lastStatus).toBe("unknown");
      expect(moved?.lastError).toBeNull();
      expect(moved?.lastCheckedAt).toBeNull();
    } finally {
      db.close();
    }
  });
});
