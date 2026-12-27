import { describe, expect, test } from "bun:test";
import type {
  AdminMcpServer,
  AdminMcpServerCreateInput,
  AdminMcpServerUpdateInput,
} from "../../types.ts";
import type { McpServerMutationResult } from "./context-types.ts";
import {
  renderMcpServerScreen,
  resetMcpServerScreenState,
} from "./mcp-server.ts";
import {
  createMockScreenContext,
  findActionButton,
  findInputByFieldKey,
  findSectionByHeader,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";

installMockDom(resetMcpServerScreenState);

function makeServer(overrides: Partial<AdminMcpServer> = {}): AdminMcpServer {
  return {
    id: "github-docs-a1b2c3",
    name: "GitHub Docs",
    url: "https://mcp.github.example/v1",
    authHeaderName: "Authorization",
    hasAuthHeader: true,
    authHeaderMasked: "••••abcd",
    enabled: true,
    timeoutMs: 15_000,
    toolAccessMode: "allowlist",
    toolList: ["search_docs"],
    discoveredTools: [
      { name: "search_docs", description: "Search docs" },
      { name: "list_issues", description: "List issues" },
    ],
    activeToolCount: 1,
    lastStatus: "ok",
    lastError: null,
    lastCheckedAt: Date.now() - 120_000,
    createdAt: Date.now() - 600_000,
    updatedAt: Date.now() - 120_000,
    ...overrides,
  };
}

function createHarness(options: {
  serverId: string;
  servers?: AdminMcpServer[];
  onCreate?: (
    input: AdminMcpServerCreateInput,
  ) => Promise<McpServerMutationResult>;
  onUpdate?: (
    id: string,
    patch: AdminMcpServerUpdateInput,
  ) => Promise<McpServerMutationResult>;
}) {
  const createCalls: AdminMcpServerCreateInput[] = [];
  const updateCalls: Array<{ id: string; patch: AdminMcpServerUpdateInput }> =
    [];
  const deleteCalls: string[] = [];
  const testCalls: string[] = [];
  let activeServerId = options.serverId;
  let rerenderCount = 0;
  let root: MockElement | undefined;

  const { ctx, navigations, toasts } = createMockScreenContext({
    data: {
      mcpServers: options.servers ?? [],
      mcpServersLoaded: true,
      reminders: [],
      toolsSummary: {
        enabled: true,
        activeBuiltinCount: 3,
        mcpServerCount: options.servers?.length ?? 0,
        activeMcpServerCount: options.servers?.length ?? 0,
        activeMcpToolCount: 0,
        mcpErrorCount: 0,
        pendingReminderCount: 0,
      },
    },
    onRerender: () => {
      rerenderCount += 1;
      root = renderMcpServerScreen(
        ctx,
        activeServerId,
      ) as unknown as MockElement;
    },
    overrides: {
      createMcpServer: async (input) => {
        createCalls.push(input);
        if (options.onCreate) {
          return options.onCreate(input);
        }
        return {
          ok: true,
          server: makeServer({
            id: "created-1",
            name: input.name,
            url: input.url,
            toolAccessMode: input.toolAccessMode ?? "all",
            toolList: input.toolList ?? [],
          }),
        };
      },
      updateMcpServer: async (id, patch) => {
        updateCalls.push({ id, patch });
        if (options.onUpdate) {
          return options.onUpdate(id, patch);
        }
        const existing =
          ctx.data.mcpServers?.find((s) => s.id === id) ?? makeServer({ id });
        return {
          ok: true,
          server: {
            ...existing,
            name: patch.name ?? existing.name,
            url: patch.url ?? existing.url,
            updatedAt: existing.updatedAt + 1_000,
          },
        };
      },
      deleteMcpServer: async (id) => {
        deleteCalls.push(id);
        return true;
      },
      testMcpServer: async (id) => {
        testCalls.push(id);
        return ctx.data.mcpServers?.find((s) => s.id === id) ?? null;
      },
    },
  });

  root = renderMcpServerScreen(ctx, options.serverId) as unknown as MockElement;
  return {
    ctx,
    get root() {
      return root!;
    },
    get rerenderCount() {
      return rerenderCount;
    },
    renderServer(nextServerId: string) {
      activeServerId = nextServerId;
      root = renderMcpServerScreen(
        ctx,
        activeServerId,
      ) as unknown as MockElement;
      return root;
    },
    createCalls,
    updateCalls,
    deleteCalls,
    testCalls,
    navigations,
    toasts,
  };
}

describe("renderMcpServerScreen", () => {
  test("validates and creates a new MCP server", async () => {
    const h = createHarness({ serverId: "new" });
    expect(h.root.querySelector(".tg-subscreen-heading")?.textContent).toBe(
      "Add MCP Server",
    );
    expect(findSectionByHeader(h.root, "Danger Zone")).toBeUndefined();

    // Clicking Add Server with empty fields surfaces validation error
    findActionButton(h.root, "Add Server").click();
    await Promise.resolve();
    expect(h.createCalls).toHaveLength(0);
    const connSection = findSectionByHeader(h.root, "Connection")!;
    expect(
      connSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toContain("Server name");

    // Fill valid fields and submit
    const nameInput = findInputByFieldKey(h.root, "mcp.name");
    nameInput.value = "Docs MCP";
    nameInput.dispatch("input");

    const urlInput = findInputByFieldKey(h.root, "mcp.url");
    urlInput.value = "https://mcp.docs.example/v1";
    urlInput.dispatch("input");

    const headerName = findInputByFieldKey(h.root, "mcp.authHeaderName");
    headerName.value = "X-API-Key";
    headerName.dispatch("input");

    const headerVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    headerVal.value = "secret-key-123";
    headerVal.dispatch("input");

    findActionButton(h.root, "Add Server").click();
    await Promise.resolve();

    expect(h.createCalls).toEqual([
      {
        name: "Docs MCP",
        url: "https://mcp.docs.example/v1",
        enabled: true,
        timeoutMs: 15_000,
        toolAccessMode: "all",
        toolList: [],
        authHeaderName: "X-API-Key",
        authHeaderValue: "secret-key-123",
      },
    ]);
  });

  test("edits existing server, preserves masked secret unless cleared, manages tool allowlist, tests, and deletes", async () => {
    const server = makeServer();
    const h = createHarness({
      serverId: server.id,
      servers: [server],
    });

    // Header value input is password type with masked placeholder and empty value
    const authValueInput = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    expect(authValueInput.type).toBe("password");
    expect(authValueInput.value).toBe("");
    expect(authValueInput.placeholder).toBe("Saved (••••abcd)");

    // Discovered tools section shows Active & Filtered pills
    const discoveredSection = findSectionByHeader(
      h.root,
      "Discovered Tools (2)",
    )!;
    expect(discoveredSection).toBeDefined();
    const pills = discoveredSection
      .querySelectorAll(".tg-pill")
      .map((p) => p.textContent);
    expect(pills).toEqual(["Active", "Filtered"]);

    // Add a manual tool to allowlist
    let allowedToolsSection = findSectionByHeader(h.root, "Allowed Tools (1)")!;
    const manualInput = allowedToolsSection.querySelector(".tg-inline-input")!;
    manualInput.value = "custom_tool";
    manualInput.dispatch("input");
    allowedToolsSection.querySelector(".tg-primary-btn-sm")!.click();

    allowedToolsSection = findSectionByHeader(h.root, "Allowed Tools (2)")!;
    expect(allowedToolsSection).toBeDefined();

    // Save without touching authHeaderValue -> omits authHeaderValue so secret is preserved
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0]!.patch.toolList).toEqual([
      "search_docs",
      "custom_tool",
    ]);
    expect("authHeaderValue" in h.updateCalls[0]!.patch).toBe(false);

    // Clear Saved Header sends authHeaderName: null, authHeaderValue: null on save
    findActionButton(h.root, "Clear Saved Header").click();
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(2);
    expect(h.updateCalls[1]!.patch.authHeaderName).toBeNull();
    expect(h.updateCalls[1]!.patch.authHeaderValue).toBeNull();

    // Test & Sync Tools triggers testMcpServer
    findActionButton(h.root, "Test & Sync Tools").click();
    expect(h.testCalls).toEqual([server.id]);

    // Remove Server triggers deleteMcpServer
    findActionButton(h.root, "Remove Server…").click();
    expect(h.deleteCalls).toEqual([server.id]);
  });

  test("displays last error when server connection failed", () => {
    const broken = makeServer({
      id: "linear-1",
      name: "Linear Workspace",
      lastStatus: "error",
      lastError: "Connection timed out after 10000ms",
      discoveredTools: [],
      activeToolCount: 0,
      hasAuthHeader: false,
      authHeaderName: null,
      authHeaderMasked: null,
      toolAccessMode: "all",
      toolList: [],
    });
    const h = createHarness({
      serverId: broken.id,
      servers: [broken],
    });
    const actionsSection = findSectionByHeader(h.root, "Actions")!;
    expect(
      actionsSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toContain("Connection timed out after 10000ms");
  });

  test("rejects reserved HTTP and MCP header names case-insensitively", async () => {
    const reservedHeaders = [
      "Content-Type",
      "Mcp-Session-Id",
      "HOST",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "Accept",
      "Mcp-Protocol-Version",
    ];

    for (const header of reservedHeaders) {
      resetMcpServerScreenState();
      const h = createHarness({ serverId: "new" });

      const nameInput = findInputByFieldKey(h.root, "mcp.name");
      nameInput.value = "Docs MCP";
      nameInput.dispatch("input");

      const urlInput = findInputByFieldKey(h.root, "mcp.url");
      urlInput.value = "https://mcp.docs.example/v1";
      urlInput.dispatch("input");

      const headerName = findInputByFieldKey(h.root, "mcp.authHeaderName");
      headerName.value = header;
      headerName.dispatch("input");

      const headerVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
      headerVal.value = "secret-value";
      headerVal.dispatch("input");

      findActionButton(h.root, "Add Server").click();
      await Promise.resolve();

      expect(h.createCalls).toHaveLength(0);
      const authSection = findSectionByHeader(
        h.root,
        "Authentication (Optional)",
      )!;
      expect(
        authSection.querySelector(".tg-section-footer--error")?.textContent,
      ).toContain("reserved");
    }
  });

  test("keeps Clear Saved Header consistent until a non-empty Header Value is entered", async () => {
    const server = makeServer();
    const h = createHarness({
      serverId: server.id,
      servers: [server],
    });

    // Click Clear Saved Header
    findActionButton(h.root, "Clear Saved Header").click();
    let authSection = findSectionByHeader(h.root, "Authentication (Optional)")!;
    expect(authSection.querySelector(".tg-section-footer")?.textContent).toBe(
      "Saved authentication header will be cleared when you save.",
    );

    // Typing into Header Name while Header Value is empty keeps clearAuthHeader true & footer consistent
    const rerendersBeforeName = h.rerenderCount;
    const headerName = findInputByFieldKey(h.root, "mcp.authHeaderName");
    headerName.value = "X-API-Key";
    headerName.dispatch("input");
    expect(h.rerenderCount).toBe(rerendersBeforeName);
    authSection = findSectionByHeader(h.root, "Authentication (Optional)")!;
    expect(authSection.querySelector(".tg-section-footer")?.textContent).toBe(
      "Saved authentication header will be cleared when you save.",
    );

    // Saving now still clears the saved header (matching the footer)
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0]!.patch.authHeaderName).toBeNull();
    expect(h.updateCalls[0]!.patch.authHeaderValue).toBeNull();

    // Now click Clear Saved Header again, type Header Name, whitespace Header Value, then non-empty value
    findActionButton(h.root, "Clear Saved Header").click();
    const nameInput2 = findInputByFieldKey(h.root, "mcp.authHeaderName");
    nameInput2.value = "X-API-Key";
    nameInput2.dispatch("input");

    const rerendersBeforeWhitespace = h.rerenderCount;
    const valInput = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    valInput.value = "   ";
    valInput.dispatch("input");
    expect(h.rerenderCount).toBe(rerendersBeforeWhitespace);

    // Entering a non-empty Header Value flips clearAuthHeader off and rerenders UI
    valInput.value = "new-secret-99";
    valInput.dispatch("input");
    expect(h.rerenderCount).toBe(rerendersBeforeWhitespace + 1);

    authSection = findSectionByHeader(h.root, "Authentication (Optional)")!;
    expect(
      authSection.querySelector(".tg-section-footer")?.textContent,
    ).not.toContain("will be cleared");
    expect(findInputByFieldKey(h.root, "mcp.authHeaderName").value).toBe(
      "X-API-Key",
    );
    expect(findInputByFieldKey(h.root, "mcp.authHeaderValue").value).toBe(
      "new-secret-99",
    );

    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    expect(h.updateCalls).toHaveLength(2);
    expect(h.updateCalls[1]!.patch.authHeaderName).toBe("X-API-Key");
    expect(h.updateCalls[1]!.patch.authHeaderValue).toBe("new-secret-99");
  });

  test("ignores stale in-flight save completion after navigating away or switching servers", async () => {
    const serverA = makeServer({
      id: "server-a",
      name: "Server A",
      updatedAt: 1_000,
    });
    const serverB = makeServer({
      id: "server-b",
      name: "Server B",
      updatedAt: 1_000,
    });

    let resolveUpdate!: (result: McpServerMutationResult) => void;
    const h = createHarness({
      serverId: serverA.id,
      servers: [serverA, serverB],
      onUpdate: () =>
        new Promise<McpServerMutationResult>((resolve) => {
          resolveUpdate = resolve;
        }),
    });

    // Start saving Server A
    findActionButton(h.root, "Save Server").click();
    expect(h.updateCalls).toHaveLength(1);

    // Simulate navigating away and switching to Server B while save is still in flight
    resetMcpServerScreenState();
    h.renderServer(serverB.id);
    const serverBNameInput = findInputByFieldKey(h.root, "mcp.name");
    serverBNameInput.value = "Server B Edited";
    serverBNameInput.dispatch("input");

    const rerendersBeforeResolve = h.rerenderCount;

    // Resolve stale in-flight save for Server A with an error
    resolveUpdate({ ok: false, error: "Stale error for Server A" });
    await Promise.resolve();
    await Promise.resolve();

    // Must NOT rerender or clobber Server B's draft or errors
    expect(h.rerenderCount).toBe(rerendersBeforeResolve);
    h.renderServer(serverB.id);
    expect(findInputByFieldKey(h.root, "mcp.name").value).toBe(
      "Server B Edited",
    );
    expect(
      findSectionByHeader(h.root, "Connection")!.querySelector(
        ".tg-section-footer--error",
      ),
    ).toBeNull();
  });

  test("ignores stale in-flight create completion after navigating away", async () => {
    const serverB = makeServer({
      id: "server-b",
      name: "Server B",
      updatedAt: 1_000,
    });

    let resolveCreate!: (result: McpServerMutationResult) => void;
    const h = createHarness({
      serverId: "new",
      servers: [serverB],
      onCreate: () =>
        new Promise<McpServerMutationResult>((resolve) => {
          resolveCreate = resolve;
        }),
    });

    const nameInput = findInputByFieldKey(h.root, "mcp.name");
    nameInput.value = "New Server";
    nameInput.dispatch("input");

    const urlInput = findInputByFieldKey(h.root, "mcp.url");
    urlInput.value = "https://mcp.new.example/v1";
    urlInput.dispatch("input");

    findActionButton(h.root, "Add Server").click();
    expect(h.createCalls).toHaveLength(1);

    // Navigate away to Server B while create is still in flight
    resetMcpServerScreenState();
    h.renderServer(serverB.id);
    const serverBNameInput = findInputByFieldKey(h.root, "mcp.name");
    serverBNameInput.value = "Server B Still Intact";
    serverBNameInput.dispatch("input");

    const rerendersBeforeResolve = h.rerenderCount;
    resolveCreate({ ok: true, server: makeServer({ id: "created-late" }) });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.rerenderCount).toBe(rerendersBeforeResolve);
    h.renderServer(serverB.id);
    expect(findInputByFieldKey(h.root, "mcp.name").value).toBe(
      "Server B Still Intact",
    );
  });

  test("syncs draft on updated server without plaintext flash or duplicate rerender", async () => {
    const server = makeServer({
      id: "server-sync",
      name: "Sync Server",
      updatedAt: 1_000,
    });

    const h = createHarness({
      serverId: server.id,
      servers: [server],
      onUpdate: async (id, patch) => {
        const updated: AdminMcpServer = {
          ...server,
          id,
          name: patch.name ?? server.name,
          authHeaderName: patch.authHeaderName ?? server.authHeaderName,
          hasAuthHeader: true,
          authHeaderMasked: "••••9999",
          updatedAt: 2_000,
        };
        h.ctx.data.mcpServers = [updated];
        // Simulates main.ts handleUpdateMcpServer's single scroll-preserving rerender
        h.ctx.rerender();
        return { ok: true, server: updated };
      },
    });

    const authVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    authVal.value = "plaintext-secret-9999";
    authVal.dispatch("input");

    const rerendersBeforeSave = h.rerenderCount;
    findActionButton(h.root, "Save Server").click();
    await Promise.resolve();
    await Promise.resolve();

    // Only the single rerender from updateMcpServer ran (no second handleSave rerender)
    expect(h.rerenderCount).toBe(rerendersBeforeSave + 1);
    const updatedAuthVal = findInputByFieldKey(h.root, "mcp.authHeaderValue");
    expect(updatedAuthVal.value).toBe("");
    expect(updatedAuthVal.placeholder).toBe("Saved (••••9999)");
  });
});
