import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { isClientTool, isMcpTool, isServerTool } from "@openrouter/agent";
import { McpServerStore } from "../mcp-store.ts";
import { ReminderStore } from "../reminder-store.ts";
import {
  buildToolsSystemPromptSection,
  createToolRegistry,
  type ToolsRuntimePolicy,
} from "./registry.ts";
import type { DnsLookupFn, FetchLike } from "./safe-fetch.ts";

const publicLookup: DnsLookupFn = async () => [
  { address: "93.184.216.34", family: 4 },
];

const DEFAULT_POLICY: ToolsRuntimePolicy = {
  toolsEnabled: true,
  toolsMaxSteps: 6,
  toolsTimeoutMs: 15_000,
  toolsMaxOutputChars: 8_000,
  toolWebSearchEnabled: true,
  toolWebSearchMaxResults: 5,
  toolUrlFetchEnabled: true,
  toolUrlFetchAllowedDomains: [],
  toolUrlFetchBlockedDomains: [],
  toolRemindersEnabled: true,
  toolRemindersMaxPerChat: 20,
};

const CONTEXT = {
  threadKey: "-100:0",
  chatId: -100,
  topicId: null,
  messageId: 10,
  senderId: 42,
  senderName: "Alice",
  isOwner: false,
};

const mockRegistryFetch: FetchLike = async (input, init) => {
  const url = String(input);
  if (url.includes("broken.example.com")) {
    return new Response("Internal error", { status: 500 });
  }
  const body = JSON.parse(String(init?.body)) as {
    id?: number;
    method: string;
  };
  if (body.method === "initialize") {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (body.method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }
  if (body.method === "tools/list") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            { name: "search_notes", description: "Search notes" },
            { name: "dangerous_tool", description: "Should be blocked" },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  return new Response("Not found", { status: 404 });
};

describe("createToolRegistry", () => {
  test("returns empty tool set and null prompt section when toolsEnabled is false", async () => {
    const registry = createToolRegistry({
      getPolicy: () => ({ ...DEFAULT_POLICY, toolsEnabled: false }),
    });

    const resolved = await registry.resolveForReply(CONTEXT);
    expect(resolved.tools).toEqual([]);
    expect(resolved.builtinCount).toBe(0);
    expect(resolved.mcpToolCount).toBe(0);
    expect(resolved.mcpLazyDiscoveryTriggered).toBe(false);
    expect(resolved.mcpLazyDiscoveryCount).toBe(0);
    expect(resolved.mcpLazyDiscoveryMs).toBe(0);
    expect(buildToolsSystemPromptSection(resolved)).toBeNull();
  });

  test("resolves built-in tools and MCP tools deterministically with lazy discovery and graceful failure isolation", async () => {
    const db = new Database(":memory:");
    try {
      const reminderStore = new ReminderStore(db);
      const mcpStore = new McpServerStore(db);

      const goodServer = mcpStore.create({
        name: "Alpha MCP",
        url: "https://alpha.example.com/mcp",
        toolAccessMode: "blocklist",
        toolList: ["dangerous_tool"],
      });
      const brokenServer = mcpStore.create({
        name: "Beta Broken",
        url: "https://broken.example.com/mcp",
      });
      mcpStore.create({
        name: "Disabled Server",
        url: "https://disabled.example.com/mcp",
        enabled: false,
      });

      const registry = createToolRegistry({
        getPolicy: () => DEFAULT_POLICY,
        reminderStore,
        mcpStore,
        fetchFn: mockRegistryFetch,
        lookupFn: publicLookup,
      });

      const resolved = await registry.resolveForReply(CONTEXT);

      // Built-ins: 1 server web_search + 1 server web_fetch + 4 reminder tools = 6
      expect(resolved.builtinCount).toBe(6);
      // MCP: 1 allowed tool from Alpha (dangerous_tool blocked, broken server recorded error gracefully)
      expect(resolved.mcpToolCount).toBe(1);
      expect(resolved.tools).toHaveLength(7);
      expect(resolved.mcpLazyDiscoveryTriggered).toBe(true);
      expect(resolved.mcpLazyDiscoveryCount).toBe(2);
      expect(resolved.mcpLazyDiscoveryMs).toBeGreaterThanOrEqual(0);

      const webSearchTool = resolved.tools[0]!;
      expect(isServerTool(webSearchTool)).toBe(true);
      if (!isServerTool(webSearchTool)) {
        throw new Error("Expected web search server tool");
      }
      expect(webSearchTool.config).toEqual({
        type: "openrouter:web_search",
        parameters: {
          engine: "auto",
          maxResults: 5,
          maxCharacters: 1_600,
          maxUses: 6,
        },
      });

      const webFetchTool = resolved.tools[1]!;
      expect(isServerTool(webFetchTool)).toBe(true);
      if (!isServerTool(webFetchTool)) {
        throw new Error("Expected web fetch server tool");
      }
      expect(webFetchTool.config).toEqual({
        type: "openrouter:web_fetch",
        parameters: {
          engine: "auto",
          maxContentTokens: 2_000,
          maxUses: 6,
        },
      });

      const clientNames = resolved.tools
        .filter((t) => isClientTool(t))
        .map((t) => t.function.name);
      expect(clientNames).toEqual([
        "get_current_time",
        "schedule_reminder",
        "list_reminders",
        "cancel_reminder",
        `mcp__${goodServer.id}__search_notes`,
      ]);
      expect(isMcpTool(resolved.tools[6]!)).toBe(true);

      // Verify discovery statuses were persisted
      expect(mcpStore.getById(goodServer.id)?.lastStatus).toBe("ok");
      expect(mcpStore.getById(brokenServer.id)?.lastStatus).toBe("error");
      expect(mcpStore.getById(brokenServer.id)?.lastError).toContain("500");

      // Prompt section mentions all active capability categories deterministically
      const prompt = buildToolsSystemPromptSection(resolved);
      expect(prompt).not.toBeNull();
      expect(prompt).toContain("Web search:");
      expect(prompt).toContain("URL fetch:");
      expect(prompt).not.toContain("fetch_url");
      expect(prompt).toContain("Reminders:");
      expect(prompt).toContain("External MCP tools:");

      // testMcpServer refreshes status directly
      const tested = await registry.testMcpServer(goodServer.id);
      expect(tested?.lastStatus).toBe("ok");
      expect(tested?.cachedTools).toHaveLength(2);
      expect(await registry.testMcpServer("missing-id")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("omits disabled capability sections from buildToolsSystemPromptSection", async () => {
    const registry = createToolRegistry({
      getPolicy: () => ({
        ...DEFAULT_POLICY,
        toolWebSearchEnabled: false,
        toolUrlFetchAllowedDomains: ["docs.example.com"],
        toolUrlFetchBlockedDomains: ["private.example.com"],
        toolRemindersEnabled: false,
      }),
    });

    const resolved = await registry.resolveForReply(CONTEXT);
    expect(resolved.builtinCount).toBe(1);
    const webFetchTool = resolved.tools[0]!;
    expect(isServerTool(webFetchTool)).toBe(true);
    if (!isServerTool(webFetchTool)) {
      throw new Error("Expected web fetch server tool");
    }
    expect(webFetchTool.config).toEqual({
      type: "openrouter:web_fetch",
      parameters: {
        engine: "auto",
        maxContentTokens: 2_000,
        allowedDomains: ["docs.example.com"],
        blockedDomains: ["private.example.com"],
        maxUses: 6,
      },
    });
    const prompt = buildToolsSystemPromptSection(resolved);
    expect(prompt).toContain("URL fetch:");
    expect(prompt).not.toContain("fetch_url");
    expect(prompt).not.toContain("Web search:");
    expect(prompt).not.toContain("Reminders:");
    expect(prompt).not.toContain("External MCP tools:");
  });

  test("disables chat-scoped reminder tools on guest turns while keeping web search, web fetch, get_current_time, and MCP tools", async () => {
    const db = new Database(":memory:");
    try {
      const reminderStore = new ReminderStore(db);
      const mcpStore = new McpServerStore(db);
      const server = mcpStore.create({
        name: "Alpha MCP",
        url: "https://alpha.example.com/mcp",
      });
      mcpStore.recordDiscoveryResult(server.id, {
        ok: true,
        tools: [{ name: "lookup_docs", description: "Lookup docs" }],
      });

      const registry = createToolRegistry({
        getPolicy: () => DEFAULT_POLICY,
        reminderStore,
        mcpStore,
        fetchFn: mockRegistryFetch,
        lookupFn: publicLookup,
        nowMs: () => Date.UTC(2026, 5, 1, 12, 0, 0),
      });

      for (const guestCtx of [
        { ...CONTEXT, threadKey: "guest:dm:101:202", chatId: 0 },
        {
          ...CONTEXT,
          threadKey: "guest:group:-100555",
          chatId: -100555,
          isGuest: true,
        },
      ]) {
        const resolved = await registry.resolveForReply(guestCtx);
        expect(resolved.builtinCount).toBe(3); // web_search + web_fetch + get_current_time
        expect(resolved.mcpToolCount).toBe(1);
        expect(resolved.capabilities).toEqual({
          webSearch: true,
          urlFetch: true,
          reminders: false,
          mcp: true,
        });

        const serverTypes = resolved.tools
          .filter((t) => isServerTool(t))
          .map((t) => t.config.type);
        expect(serverTypes).toEqual([
          "openrouter:web_search",
          "openrouter:web_fetch",
        ]);

        const clientNames = resolved.tools
          .filter((t) => isClientTool(t))
          .map((t) => t.function.name);
        expect(clientNames).toEqual([
          "get_current_time",
          `mcp__${server.id}__lookup_docs`,
        ]);
        expect(clientNames).not.toContain("schedule_reminder");
        expect(clientNames).not.toContain("list_reminders");
        expect(clientNames).not.toContain("cancel_reminder");

        const prompt = buildToolsSystemPromptSection(resolved);
        expect(prompt).toContain("Web search:");
        expect(prompt).toContain("URL fetch:");
        expect(prompt).toContain("External MCP tools:");
        expect(prompt).not.toContain("Reminders:");
      }
    } finally {
      db.close();
    }
  });
});
