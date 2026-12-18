import type {
  AdminMcpServer,
  AdminMcpServerCreateInput,
  AdminMcpServerUpdateInput,
  AdminMcpToolAccessMode,
} from "../../types.ts";
import {
  createActionRow,
  createInputRow,
  createRadioRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import { formatRelativeTime } from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
const RESERVED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
]);
const MAX_TOOL_LIST_ITEMS = 100;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;

interface McpServerFormDraft {
  key: string;
  syncedUpdatedAt: number | null;
  savingUpdate: boolean;
  enabled: boolean;
  name: string;
  url: string;
  timeoutMs: string;
  authHeaderName: string;
  authHeaderValue: string;
  clearAuthHeader: boolean;
  toolAccessMode: AdminMcpToolAccessMode;
  toolList: string[];
  newToolDraft: string;
  newToolError: string | undefined;
  fieldErrors: Record<string, string>;
}

let formDraft: McpServerFormDraft | null = null;

export function resetMcpServerScreenState(): void {
  formDraft = null;
}

function createDraftFromServer(
  serverId: string,
  server: AdminMcpServer | undefined,
): McpServerFormDraft {
  if (!server) {
    return {
      key: serverId,
      syncedUpdatedAt: null,
      savingUpdate: false,
      enabled: true,
      name: "",
      url: "",
      timeoutMs: "15000",
      authHeaderName: "",
      authHeaderValue: "",
      clearAuthHeader: false,
      toolAccessMode: "all",
      toolList: [],
      newToolDraft: "",
      newToolError: undefined,
      fieldErrors: {},
    };
  }
  return {
    key: serverId,
    syncedUpdatedAt: server.updatedAt,
    savingUpdate: false,
    enabled: server.enabled,
    name: server.name,
    url: server.url,
    timeoutMs: String(server.timeoutMs),
    authHeaderName: server.authHeaderName ?? "",
    authHeaderValue: "",
    clearAuthHeader: false,
    toolAccessMode: server.toolAccessMode,
    toolList: [...server.toolList],
    newToolDraft: "",
    newToolError: undefined,
    fieldErrors: {},
  };
}

function firstError(
  errors: Record<string, string>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    if (errors[key]) {
      return errors[key];
    }
  }
  return undefined;
}

function validateFormDraft(draft: McpServerFormDraft): {
  timeoutMs: number | undefined;
  fieldErrors: Record<string, string>;
} {
  const fieldErrors: Record<string, string> = {};

  const trimmedName = draft.name.trim();
  if (trimmedName.length === 0 || trimmedName.length > 80) {
    fieldErrors.name = "Server name must be between 1 and 80 characters.";
  }

  const trimmedUrl = draft.url.trim();
  if (trimmedUrl.length === 0) {
    fieldErrors.url = "Endpoint URL is required.";
  } else {
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        fieldErrors.url = "Endpoint URL must use http:// or https://.";
      } else if (parsed.username !== "" || parsed.password !== "") {
        fieldErrors.url = "Endpoint URL must not contain embedded credentials.";
      }
    } catch {
      fieldErrors.url = "Enter a valid http:// or https:// URL.";
    }
  }

  const cleanedTimeout = draft.timeoutMs.replace(/[,\s]/g, "");
  const parsedTimeout = /^\d+$/.test(cleanedTimeout)
    ? Number(cleanedTimeout)
    : Number.NaN;
  if (
    !Number.isInteger(parsedTimeout) ||
    parsedTimeout < MIN_TIMEOUT_MS ||
    parsedTimeout > MAX_TIMEOUT_MS
  ) {
    fieldErrors.timeoutMs = `Timeout must be between ${MIN_TIMEOUT_MS.toLocaleString("en-US")} and ${MAX_TIMEOUT_MS.toLocaleString("en-US")} ms.`;
  }

  if (!draft.clearAuthHeader) {
    const headerName = draft.authHeaderName.trim();
    const headerValue = draft.authHeaderValue.trim();
    if (
      headerName.length > 0 &&
      (headerName.length > 128 || !HEADER_NAME_PATTERN.test(headerName))
    ) {
      fieldErrors.authHeaderName =
        "Header name may only contain letters, digits, and hyphens.";
    } else if (
      headerName.length > 0 &&
      RESERVED_HEADER_NAMES.has(headerName.toLowerCase())
    ) {
      fieldErrors.authHeaderName = `Header "${headerName}" is reserved and cannot be overridden.`;
    }
    if (headerValue.length > 0 && headerName.length === 0) {
      fieldErrors.authHeaderName =
        "Header name is required when a header value is set.";
    }
    if (/[\r\n]/.test(draft.authHeaderValue)) {
      fieldErrors.authHeaderValue =
        "Header value must not contain line breaks.";
    }
  }

  return {
    timeoutMs: Number.isInteger(parsedTimeout) ? parsedTimeout : undefined,
    fieldErrors,
  };
}

function isToolAllowedInForm(
  toolName: string,
  mode: AdminMcpToolAccessMode,
  toolList: readonly string[],
): boolean {
  if (mode === "all") {
    return true;
  }
  if (mode === "allowlist") {
    return toolList.includes(toolName);
  }
  return !toolList.includes(toolName);
}

export function renderMcpServerScreen(
  ctx: ScreenContext,
  serverId: string,
): HTMLElement {
  const container = el("div", "screen-inner");
  const isNew = serverId === "new";
  const server = isNew
    ? undefined
    : ctx.data.mcpServers?.find((item) => item.id === serverId);

  if (!isNew && !server) {
    if (!ctx.data.mcpServersLoaded && ctx.data.mcpServersLoading) {
      container.appendChild(el("div", "tg-subscreen-heading", "MCP Server"));
      const skelRows = [0, 1, 2].map(() => {
        const row = el("div", "tg-row");
        const bar = el("div", "tg-skeleton-bar");
        bar.style.width = "65%";
        bar.style.height = "16px";
        row.appendChild(bar);
        return row;
      });
      container.appendChild(
        createSection({ header: "Connection", rows: skelRows }),
      );
      return container;
    }

    container.appendChild(el("div", "tg-subscreen-heading", "MCP Server"));
    const empty = el("div", "tg-empty-inline");
    empty.appendChild(el("h3", "tg-state-title", "Server Not Found"));
    empty.appendChild(
      el(
        "p",
        "tg-state-desc",
        ctx.data.mcpServersError ??
          "This MCP server could not be found or has been removed.",
      ),
    );
    const backBtn = el("button", "tg-state-btn", "Back to Tools");
    backBtn.type = "button";
    backBtn.addEventListener("click", () => {
      ctx.navigate({ name: "tools" });
    });
    empty.appendChild(backBtn);
    container.appendChild(empty);
    return container;
  }

  if (
    !formDraft ||
    formDraft.key !== serverId ||
    (!isNew &&
      server &&
      (formDraft.syncedUpdatedAt === null ||
        (formDraft.savingUpdate &&
          server.updatedAt !== formDraft.syncedUpdatedAt)))
  ) {
    formDraft = createDraftFromServer(serverId, server);
  }
  const draft = formDraft;
  const busy = ctx.data.mcpBusy || ctx.data.mcpTestingId !== null;
  const isTestingThis = !isNew && server && ctx.data.mcpTestingId === server.id;

  container.appendChild(
    el(
      "div",
      "tg-subscreen-heading",
      isNew ? "Add MCP Server" : (server?.name ?? "MCP Server"),
    ),
  );

  // Section 1: Connection
  const connectionErrorKeys = ["name", "url", "timeoutMs", "_root"] as const;
  container.appendChild(
    createSection({
      header: "Connection",
      rows: [
        createToggleRow({
          label: "Enabled",
          checked: draft.enabled,
          onChange: (checked) => {
            draft.enabled = checked;
            ctx.rerender();
          },
        }),
        createInputRow({
          label: "Name",
          fieldKey: "mcp.name",
          value: draft.name,
          placeholder: "GitHub Docs",
          error: Boolean(draft.fieldErrors.name),
          disabled: busy,
          onInput: (value) => {
            draft.name = value;
            delete draft.fieldErrors.name;
          },
        }),
        createInputRow({
          label: "Endpoint URL",
          fieldKey: "mcp.url",
          value: draft.url,
          placeholder: "https://mcp.example.com/v1",
          inputType: "url",
          inputMode: "url",
          monospace: true,
          error: Boolean(draft.fieldErrors.url),
          disabled: busy,
          onInput: (value) => {
            draft.url = value;
            delete draft.fieldErrors.url;
          },
        }),
        createInputRow({
          label: "Timeout",
          fieldKey: "mcp.timeoutMs",
          value: draft.timeoutMs,
          unit: "ms",
          placeholder: "15000",
          inputMode: "numeric",
          error: Boolean(draft.fieldErrors.timeoutMs),
          disabled: busy,
          onInput: (value) => {
            draft.timeoutMs = value;
            delete draft.fieldErrors.timeoutMs;
          },
        }),
      ],
      errorFooter: firstError(draft.fieldErrors, connectionErrorKeys),
      footer: "Uses Streamable HTTP transport (JSON-RPC 2.0 over POST).",
    }),
  );

  // Section 2: Authentication (Optional)
  const authErrorKeys = ["authHeaderName", "authHeaderValue"] as const;
  const authRows: HTMLElement[] = [
    createInputRow({
      label: "Header Name",
      fieldKey: "mcp.authHeaderName",
      value: draft.authHeaderName,
      placeholder: "Authorization",
      monospace: true,
      error: Boolean(draft.fieldErrors.authHeaderName),
      disabled: busy,
      onInput: (value) => {
        draft.authHeaderName = value;
        delete draft.fieldErrors.authHeaderName;
      },
    }),
    createInputRow({
      label: "Header Value",
      fieldKey: "mcp.authHeaderValue",
      value: draft.authHeaderValue,
      placeholder:
        !isNew && server?.hasAuthHeader && !draft.clearAuthHeader
          ? `Saved (${server.authHeaderMasked ?? "••••"})`
          : "Bearer …",
      inputType: "password",
      monospace: true,
      error: Boolean(draft.fieldErrors.authHeaderValue),
      disabled: busy,
      onInput: (value) => {
        draft.authHeaderValue = value;
        delete draft.fieldErrors.authHeaderValue;
        if (draft.clearAuthHeader && value.trim().length > 0) {
          draft.clearAuthHeader = false;
          ctx.rerender();
        }
      },
    }),
  ];

  if (!isNew && server?.hasAuthHeader && !draft.clearAuthHeader) {
    authRows.push(
      createActionRow({
        label: "Clear Saved Header",
        tone: "destructive",
        disabled: busy,
        onClick: () => {
          haptics.impactLight();
          draft.clearAuthHeader = true;
          draft.authHeaderName = "";
          draft.authHeaderValue = "";
          delete draft.fieldErrors.authHeaderName;
          delete draft.fieldErrors.authHeaderValue;
          ctx.rerender();
        },
      }),
    );
  }

  const authFooter = draft.clearAuthHeader
    ? "Saved authentication header will be cleared when you save."
    : !isNew && server?.hasAuthHeader
      ? "Secret values are never sent back to the browser. Leave value blank to keep the saved header."
      : "Optional HTTP header sent on MCP requests (e.g. Authorization: Bearer …).";

  container.appendChild(
    createSection({
      header: "Authentication (Optional)",
      rows: authRows,
      errorFooter: firstError(draft.fieldErrors, authErrorKeys),
      footer: authFooter,
    }),
  );

  // Section 3: Safety & Tool Access
  const accessModes: ReadonlyArray<{
    value: AdminMcpToolAccessMode;
    label: string;
    subtitle: string;
  }> = [
    {
      value: "all",
      label: "All Server Tools",
      subtitle: "Expose every discovered tool from this server",
    },
    {
      value: "allowlist",
      label: "Allowlist Only",
      subtitle: "Only expose tools explicitly selected below",
    },
    {
      value: "blocklist",
      label: "Blocklist",
      subtitle: "Expose all tools except those listed below",
    },
  ];

  container.appendChild(
    createSection({
      header: "Safety & Tool Access",
      rows: accessModes.map((item) =>
        createRadioRow({
          label: item.label,
          subtitle: item.subtitle,
          selected: draft.toolAccessMode === item.value,
          onSelect: () => {
            if (draft.toolAccessMode !== item.value) {
              draft.toolAccessMode = item.value;
              draft.newToolError = undefined;
              ctx.rerender();
            }
          },
        }),
      ),
      errorFooter: draft.fieldErrors.toolAccessMode,
    }),
  );

  // Tool Filter List (when allowlist or blocklist)
  if (draft.toolAccessMode !== "all") {
    const isAllowlist = draft.toolAccessMode === "allowlist";
    const discoveredNames = new Set(
      (server?.discoveredTools ?? []).map((tool) => tool.name),
    );
    const filterRows: HTMLElement[] = [];

    if (server && server.discoveredTools.length > 0) {
      for (const tool of server.discoveredTools) {
        filterRows.push(
          createToggleRow({
            label: tool.name,
            subtitle: tool.description,
            checked: draft.toolList.includes(tool.name),
            onChange: (checked) => {
              if (checked) {
                if (!draft.toolList.includes(tool.name)) {
                  draft.toolList = [...draft.toolList, tool.name];
                }
              } else {
                draft.toolList = draft.toolList.filter(
                  (name) => name !== tool.name,
                );
              }
              ctx.rerender();
            },
          }),
        );
      }
    }

    for (const manualTool of draft.toolList) {
      if (discoveredNames.has(manualTool)) {
        continue;
      }
      const row = el("div", "tg-row tg-list-item-row");
      const main = el("div", "tg-row-main");
      main.appendChild(
        el("span", "tg-row-label tg-row-label--mono", manualTool),
      );
      row.appendChild(main);

      const removeBtn = el(
        "button",
        "tg-text-btn tg-text-btn--destructive",
        "Remove",
      );
      removeBtn.type = "button";
      removeBtn.setAttribute("aria-label", `Remove ${manualTool}`);
      removeBtn.addEventListener("click", () => {
        haptics.impactLight();
        draft.toolList = draft.toolList.filter((name) => name !== manualTool);
        ctx.rerender();
      });
      row.appendChild(removeBtn);
      filterRows.push(row);
    }

    const addToolRow = el("div", "tg-row tg-add-row");
    const toolInput = el(
      "input",
      `tg-inline-input tg-inline-input--left tg-inline-input--mono${
        draft.newToolError ? " tg-inline-input--error" : ""
      }`,
    );
    toolInput.type = "text";
    toolInput.placeholder = "tool_name";
    toolInput.value = draft.newToolDraft;
    toolInput.disabled = busy;
    toolInput.autocapitalize = "off";
    toolInput.autocomplete = "off";
    toolInput.spellcheck = false;
    toolInput.setAttribute(
      "aria-label",
      isAllowlist ? "Add allowed tool name" : "Add blocked tool name",
    );

    const addToolBtn = el("button", "tg-primary-btn-sm", "Add");
    addToolBtn.type = "button";
    addToolBtn.disabled = busy;

    const handleAddTool = (): void => {
      const trimmed = toolInput.value.trim();
      if (trimmed.length === 0) {
        draft.newToolError = "Enter a tool name.";
        haptics.error();
        ctx.rerender();
        return;
      }
      if (draft.toolList.includes(trimmed)) {
        draft.newToolDraft = "";
        draft.newToolError = undefined;
        ctx.rerender();
        ctx.showToast("Tool already in list");
        return;
      }
      if (draft.toolList.length >= MAX_TOOL_LIST_ITEMS) {
        draft.newToolError = `At most ${MAX_TOOL_LIST_ITEMS} tools are supported.`;
        haptics.error();
        ctx.rerender();
        return;
      }
      draft.toolList = [...draft.toolList, trimmed];
      draft.newToolDraft = "";
      draft.newToolError = undefined;
      haptics.selection();
      ctx.rerender();
    };

    toolInput.addEventListener("input", () => {
      draft.newToolDraft = toolInput.value;
      if (draft.newToolError) {
        draft.newToolError = undefined;
      }
    });
    toolInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleAddTool();
      }
    });
    addToolBtn.addEventListener("click", handleAddTool);
    addToolRow.append(toolInput, addToolBtn);
    filterRows.push(addToolRow);

    container.appendChild(
      createSection({
        header: isAllowlist
          ? `Allowed Tools (${draft.toolList.length})`
          : `Blocked Tools (${draft.toolList.length})`,
        rows: filterRows,
        errorFooter: draft.newToolError ?? draft.fieldErrors.toolList,
        footer: isAllowlist
          ? "Only matching tool names will be exposed to the model."
          : "Matching tool names will be hidden from the model.",
      }),
    );
  }

  // Section 4: Actions
  const handleSave = async (): Promise<void> => {
    const validated = validateFormDraft(draft);
    if (Object.keys(validated.fieldErrors).length > 0) {
      draft.fieldErrors = validated.fieldErrors;
      haptics.error();
      ctx.rerender();
      return;
    }

    draft.fieldErrors = {};

    if (isNew) {
      const headerName = draft.authHeaderName.trim();
      const headerValue = draft.authHeaderValue.trim();
      const payload: AdminMcpServerCreateInput = {
        name: draft.name.trim(),
        url: draft.url.trim(),
        enabled: draft.enabled,
        timeoutMs: validated.timeoutMs,
        toolAccessMode: draft.toolAccessMode,
        toolList: [...draft.toolList],
        ...(headerName.length > 0 ? { authHeaderName: headerName } : {}),
        ...(headerValue.length > 0 ? { authHeaderValue: headerValue } : {}),
      };

      const result = await ctx.createMcpServer(payload);
      if (formDraft !== draft) {
        return;
      }
      if (!result.ok) {
        draft.fieldErrors = result.fieldErrors ?? { _root: result.error };
        ctx.rerender();
        return;
      }
      formDraft = createDraftFromServer(result.server.id, result.server);
      return;
    }

    if (!server) {
      return;
    }

    const patch: AdminMcpServerUpdateInput = {
      name: draft.name.trim(),
      url: draft.url.trim(),
      enabled: draft.enabled,
      timeoutMs: validated.timeoutMs,
      toolAccessMode: draft.toolAccessMode,
      toolList: [...draft.toolList],
    };

    if (draft.clearAuthHeader) {
      patch.authHeaderName = null;
      patch.authHeaderValue = null;
    } else {
      const headerName = draft.authHeaderName.trim();
      const headerValue = draft.authHeaderValue.trim();
      if (headerValue.length > 0) {
        patch.authHeaderName = headerName;
        patch.authHeaderValue = headerValue;
      } else if (headerName !== (server.authHeaderName ?? "")) {
        patch.authHeaderName = headerName.length > 0 ? headerName : null;
      }
    }

    draft.savingUpdate = true;
    const result = await ctx.updateMcpServer(server.id, patch);
    if (formDraft !== draft) {
      return;
    }
    draft.savingUpdate = false;
    if (!result.ok) {
      draft.fieldErrors = result.fieldErrors ?? { _root: result.error };
      ctx.rerender();
      return;
    }
    formDraft = createDraftFromServer(result.server.id, result.server);
    ctx.rerender();
  };

  const actionRows: HTMLElement[] = [
    createActionRow({
      label: ctx.data.mcpBusy
        ? "Saving…"
        : isNew
          ? "Add Server"
          : "Save Server",
      tone: "accent",
      disabled: busy,
      onClick: () => {
        haptics.impactLight();
        void handleSave();
      },
    }),
  ];

  let actionFooter: string | undefined;
  let actionErrorFooter: string | undefined;

  if (!isNew && server) {
    actionRows.push(
      createActionRow({
        label: isTestingThis ? "Testing…" : "Test & Sync Tools",
        tone: "accent",
        disabled: busy,
        onClick: () => {
          haptics.impactLight();
          void ctx.testMcpServer(server.id);
        },
      }),
    );

    if (server.lastStatus === "error" && server.lastError) {
      const checkedSuffix =
        server.lastCheckedAt !== null
          ? ` (${formatRelativeTime(server.lastCheckedAt)})`
          : "";
      actionErrorFooter = `Last check failed${checkedSuffix}: ${server.lastError}`;
    } else if (server.lastStatus === "ok") {
      const checkedSuffix =
        server.lastCheckedAt !== null
          ? ` · ${formatRelativeTime(server.lastCheckedAt)}`
          : "";
      const totalTools = server.discoveredTools.length;
      const toolWord = totalTools === 1 ? "tool" : "tools";
      actionFooter = `Connected · ${totalTools} ${toolWord} discovered (${server.activeToolCount} active)${checkedSuffix}`;
    } else {
      actionFooter =
        "Not tested yet. Run Test & Sync Tools to verify connectivity and cache tools.";
    }
  }

  container.appendChild(
    createSection({
      header: "Actions",
      rows: actionRows,
      errorFooter: actionErrorFooter,
      footer: actionFooter,
    }),
  );

  // Section 5: Discovered Tools (read-only list for existing server)
  if (!isNew && server && server.discoveredTools.length > 0) {
    const toolRows = server.discoveredTools.map((tool) => {
      const item = el("div", "tg-event-item");
      const headerRow = el("div", "tg-mcp-tool-header");
      headerRow.appendChild(
        el("span", "tg-row-label tg-row-label--mono", tool.name),
      );
      if (draft.toolAccessMode !== "all") {
        const allowed = isToolAllowedInForm(
          tool.name,
          draft.toolAccessMode,
          draft.toolList,
        );
        headerRow.appendChild(
          el(
            "span",
            `tg-pill ${allowed ? "tg-pill--ok" : "tg-pill--muted"}`,
            allowed ? "Active" : "Filtered",
          ),
        );
      }
      item.appendChild(headerRow);
      if (tool.description) {
        item.appendChild(el("span", "tg-row-subtitle", tool.description));
      }
      return item;
    });

    container.appendChild(
      createSection({
        header: `Discovered Tools (${server.discoveredTools.length})`,
        rows: toolRows,
      }),
    );
  }

  // Section 6: Danger Zone
  if (!isNew && server) {
    container.appendChild(
      createSection({
        header: "Danger Zone",
        rows: [
          createActionRow({
            label: "Remove Server…",
            tone: "destructive",
            disabled: busy,
            onClick: () => {
              void ctx.deleteMcpServer(server.id);
            },
          }),
        ],
      }),
    );
  }

  return container;
}
