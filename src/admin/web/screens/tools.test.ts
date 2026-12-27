import { describe, expect, test } from "bun:test";
import type { RuntimeSettings } from "../../settings-store.ts";
import type { AdminMcpServer, AdminReminder } from "../../types.ts";
import type { ScreenContext } from "./context-types.ts";
import { renderHomeScreen } from "./home.ts";
import {
  createMockScreenContext,
  findSectionByHeader,
  findToggleInput,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";
import { renderToolsScreen, resetToolsScreenState } from "./tools.ts";

installMockDom(resetToolsScreenState);

function makeServer(
  overrides: Partial<AdminMcpServer> & { id: string; name: string },
): AdminMcpServer {
  return {
    url: "https://mcp.example/v1",
    authHeaderName: null,
    hasAuthHeader: false,
    authHeaderMasked: null,
    enabled: true,
    timeoutMs: 15_000,
    toolAccessMode: "all",
    toolList: [],
    discoveredTools: [],
    activeToolCount: 0,
    lastStatus: "unknown",
    lastError: null,
    lastCheckedAt: null,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_000_000,
    ...overrides,
  };
}

function makeReminder(
  overrides: Partial<AdminReminder> & { id: number; message: string },
): AdminReminder {
  return {
    threadKey: "-1001",
    chatId: -1001,
    topicId: null,
    createdByName: "Maya",
    dueAt: Date.now() + 7_200_000,
    createdAt: Date.now() - 60_000,
    ...overrides,
  };
}

function createHarness(options?: {
  settings?: Partial<RuntimeSettings>;
  dataOverrides?: Partial<ScreenContext["data"]>;
  renderMode?: "tools" | "home";
}) {
  const cancelCalls: number[] = [];
  const loadRemindersCalls: Array<boolean | undefined> = [];
  let root: MockElement | undefined;

  const renderFn = () =>
    options?.renderMode === "home"
      ? (renderHomeScreen(ctx) as unknown as MockElement)
      : (renderToolsScreen(ctx) as unknown as MockElement);

  const { ctx, navigations, toasts, updates } = createMockScreenContext({
    settings: options?.settings,
    data: {
      mcpServers: [],
      mcpServersLoaded: true,
      reminders: [],
      ...options?.dataOverrides,
    },
    onRerender: () => {
      root = renderFn();
    },
    overrides: {
      loadReminders: async (force) => {
        loadRemindersCalls.push(force);
      },
      cancelReminder: async (id) => {
        cancelCalls.push(id);
        return true;
      },
    },
  });

  root = renderFn();
  return {
    ctx,
    get root() {
      return root!;
    },
    navigations,
    toasts,
    updateCalls: updates,
    cancelCalls,
    loadRemindersCalls,
  };
}

function getToolsNavRow(root: MockElement): MockElement {
  const agentSection = findSectionByHeader(root, "Agent")!;
  return agentSection
    .querySelectorAll("button")
    .find(
      (btn) =>
        btn.querySelector(".tg-row-label")?.textContent === "Tools & MCP",
    )!;
}

describe("Home screen Tools & MCP row", () => {
  test("shows Off, MCP error, built-in + MCP, built-in only, and None active states", () => {
    const offH = createHarness({
      renderMode: "home",
      settings: { toolsEnabled: false },
    });
    const offRow = getToolsNavRow(offH.root);
    expect(offRow.querySelector(".tg-row-value")?.textContent).toBe("Off");
    offRow.click();
    expect(offH.navigations).toEqual([{ name: "tools" }]);

    const errH = createHarness({
      renderMode: "home",
      dataOverrides: {
        mcpServers: [
          makeServer({
            id: "s1",
            name: "Linear",
            enabled: true,
            lastStatus: "error",
            lastError: "Timeout",
          }),
        ],
      },
    });
    expect(
      getToolsNavRow(errH.root).querySelector(".tg-row-value")?.textContent,
    ).toBe("MCP error");

    const comboH = createHarness({
      renderMode: "home",
      dataOverrides: {
        mcpServers: [
          makeServer({
            id: "s1",
            name: "GitHub",
            enabled: true,
            lastStatus: "ok",
            activeToolCount: 2,
          }),
        ],
      },
    });
    expect(
      getToolsNavRow(comboH.root).querySelector(".tg-row-value")?.textContent,
    ).toBe("3 built-in · 1 MCP");

    const builtinOnlyH = createHarness({
      renderMode: "home",
      settings: { toolRemindersEnabled: false },
    });
    expect(
      getToolsNavRow(builtinOnlyH.root).querySelector(".tg-row-value")
        ?.textContent,
    ).toBe("2 built-in");

    const noneH = createHarness({
      renderMode: "home",
      settings: {
        toolWebSearchEnabled: false,
        toolUrlFetchEnabled: false,
        toolRemindersEnabled: false,
      },
    });
    expect(
      getToolsNavRow(noneH.root).querySelector(".tg-row-value")?.textContent,
    ).toBe("None active");
  });
});

describe("renderToolsScreen", () => {
  test("hides all detail sections when toolsEnabled is false", () => {
    const h = createHarness({ settings: { toolsEnabled: false } });
    expect(findSectionByHeader(h.root, "Tool Use")).toBeDefined();
    expect(findSectionByHeader(h.root, "Execution Limits")).toBeUndefined();
    expect(findSectionByHeader(h.root, "Built-in Tools")).toBeUndefined();
    expect(findSectionByHeader(h.root, "MCP Servers")).toBeUndefined();

    // Toggling on reveals all sections
    const toggle = findToggleInput(
      findSectionByHeader(h.root, "Tool Use")!,
      "Enable Tool Use",
    );
    toggle.checked = true;
    toggle.dispatch("change");
    expect(h.ctx.data.draft.toolsEnabled).toBe(true);
    expect(findSectionByHeader(h.root, "Execution Limits")).toBeDefined();
    expect(findSectionByHeader(h.root, "Built-in Tools")).toBeDefined();
    expect(findSectionByHeader(h.root, "MCP Servers")).toBeDefined();
  });

  test("renders OpenRouter Web Search and URL Fetch UI without Search Provider picker and manages URL Fetch domain lists", () => {
    const h = createHarness();
    const builtin = findSectionByHeader(h.root, "Built-in Tools")!;
    const providerRow = builtin
      .querySelectorAll("button")
      .find(
        (btn) =>
          btn.querySelector(".tg-row-label")?.textContent === "Search Provider",
      );
    expect(providerRow).toBeUndefined();

    const subtitles = builtin
      .querySelectorAll(".tg-row-subtitle")
      .map((el) => el.textContent);
    expect(subtitles).toContain(
      "Search the web via OpenRouter for current information",
    );
    expect(subtitles).toContain("Fetch web pages and PDFs via OpenRouter");

    // Allowed Domains: footer copy, reject invalid, normalize valid, reject duplicate, remove
    let allowedSection = findSectionByHeader(h.root, "Allowed Domains")!;
    expect(
      allowedSection.querySelector(".tg-section-footer")?.textContent,
    ).toBe("Leave empty to allow all public domains via OpenRouter web fetch.");
    let allowedInput = allowedSection.querySelector(".tg-inline-input")!;
    allowedInput.value = "localhost";
    allowedInput.dispatch("input");
    allowedSection.querySelector(".tg-primary-btn-sm")!.click();

    allowedSection = findSectionByHeader(h.root, "Allowed Domains")!;
    expect(
      allowedSection.querySelector(".tg-section-footer--error")?.textContent,
    ).toContain("valid hostname");

    allowedInput = allowedSection.querySelector(".tg-inline-input")!;
    allowedInput.value = "  Docs.GitHub.COM ";
    allowedInput.dispatch("input");
    allowedSection.querySelector(".tg-primary-btn-sm")!.click();
    expect(h.ctx.data.draft.toolUrlFetchAllowedDomains).toEqual([
      "docs.github.com",
    ]);

    // Duplicate toast
    allowedSection = findSectionByHeader(h.root, "Allowed Domains (1)")!;
    allowedInput = allowedSection.querySelector(".tg-inline-input")!;
    allowedInput.value = "docs.github.com";
    allowedInput.dispatch("input");
    allowedSection.querySelector(".tg-primary-btn-sm")!.click();
    expect(h.toasts).toContain("Domain already in allowlist");

    // Remove item
    allowedSection = findSectionByHeader(h.root, "Allowed Domains (1)")!;
    const removeBtn = allowedSection.querySelector(
      '[aria-label="Remove docs.github.com"]',
    )!;
    removeBtn.click();
    expect(h.ctx.data.draft.toolUrlFetchAllowedDomains).toEqual([]);
  });

  test("renders MCP servers with statuses, navigates on tap/+ Add, and cancels pending reminders", () => {
    const h = createHarness({
      dataOverrides: {
        mcpServers: [
          makeServer({
            id: "gh-1",
            name: "GitHub Docs",
            url: "https://mcp.github.example/v1",
            enabled: true,
            lastStatus: "ok",
            activeToolCount: 2,
          }),
          makeServer({
            id: "lin-1",
            name: "Linear",
            url: "https://mcp.linear.example/mcp",
            enabled: true,
            lastStatus: "error",
            lastError: "Connection timed out",
          }),
          makeServer({
            id: "paused-1",
            name: "Staging",
            enabled: false,
            lastStatus: "ok",
          }),
        ],
        reminders: [
          makeReminder({
            id: 42,
            message: "Check Q3 deploy metrics",
            createdByName: "Maya",
          }),
        ],
      },
    });

    const mcpSection = findSectionByHeader(h.root, "MCP Servers (3)")!;
    const addBtn = mcpSection.querySelector(".tg-text-btn")!;
    expect(addBtn.textContent).toBe("+ Add");
    addBtn.click();
    expect(h.navigations).toEqual([{ name: "mcp-server", serverId: "new" }]);

    const serverButtons = mcpSection
      .querySelectorAll("button")
      .filter((btn) => btn.classList.contains("tg-row--interactive"));
    expect(serverButtons).toHaveLength(3);
    expect(serverButtons[0]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Active",
    );
    expect(serverButtons[1]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Error",
    );
    expect(serverButtons[2]!.querySelector(".tg-row-value")?.textContent).toBe(
      "Paused",
    );

    serverButtons[0]!.click();
    expect(h.navigations.at(-1)).toEqual({
      name: "mcp-server",
      serverId: "gh-1",
    });

    const remSection = findSectionByHeader(h.root, "Pending Reminders (1)")!;
    const refreshBtn = remSection.querySelector(
      ".tg-section-header .tg-text-btn",
    );
    const headerButtons = remSection
      .querySelector(".tg-section-header")!
      .querySelectorAll("button");
    headerButtons[0]!.click();
    expect(h.loadRemindersCalls).toEqual([true]);
    expect(refreshBtn).toBeNull(); // header uses flat query in mock; verify direct header button worked

    const cancelBtn = remSection.querySelector(
      '[aria-label="Cancel reminder #42"]',
    )!;
    cancelBtn.click();
    expect(h.cancelCalls).toEqual([42]);
  });
});
