import type { WebSearchProviderSetting } from "../../settings-store.ts";
import type { AdminMcpServer, AdminReminder } from "../../types.ts";
import {
  createInputRow,
  createNavRow,
  createRadioRow,
  createSection,
  createStepperRow,
  createToggleRow,
  el,
  openSheet,
  type ValueTone,
} from "../components.ts";
import { formatRelativeFutureTime, isValidDomainHostname } from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

const MAX_DOMAIN_LIST_ITEMS = 100;

type DomainListKey =
  "toolUrlFetchAllowedDomains" | "toolUrlFetchBlockedDomains";

interface DomainListDraftState {
  input: string;
  error: string | undefined;
}

const domainDrafts: Record<DomainListKey, DomainListDraftState> = {
  toolUrlFetchAllowedDomains: { input: "", error: undefined },
  toolUrlFetchBlockedDomains: { input: "", error: undefined },
};

export function resetToolsScreenState(): void {
  domainDrafts.toolUrlFetchAllowedDomains = { input: "", error: undefined };
  domainDrafts.toolUrlFetchBlockedDomains = { input: "", error: undefined };
}

function parseIntOrNaN(raw: string): number {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) {
    return Number.NaN;
  }
  return Number(cleaned);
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

function formatSearchProviderLabel(provider: WebSearchProviderSetting): string {
  return provider === "openrouter" ? "OpenRouter" : "DuckDuckGo";
}

function formatMcpServerStatus(server: AdminMcpServer): {
  value: string;
  tone: ValueTone;
} {
  if (!server.enabled) {
    return { value: "Paused", tone: "warn" };
  }
  if (server.lastStatus === "error") {
    return { value: "Error", tone: "destructive" };
  }
  if (server.lastStatus === "ok") {
    return { value: "Active", tone: "ok" };
  }
  return { value: "Not tested", tone: "default" };
}

function formatMcpServerSubtitle(server: AdminMcpServer): string {
  if (server.lastStatus === "error" && server.lastError) {
    const excerpt =
      server.lastError.length > 64
        ? `${server.lastError.slice(0, 61)}…`
        : server.lastError;
    return `${server.url} · ${excerpt}`;
  }
  const toolWord = server.activeToolCount === 1 ? "tool" : "tools";
  return `${server.url} · ${server.activeToolCount} ${toolWord}`;
}

function formatReminderSubtitle(
  reminder: AdminReminder,
  ctx: ScreenContext,
): string {
  const parts: string[] = [formatRelativeFutureTime(reminder.dueAt)];
  if (reminder.createdByName) {
    parts.push(`by ${reminder.createdByName}`);
  }
  const thread = ctx.data.threads.find(
    (item) => item.threadKey === reminder.threadKey,
  );
  if (thread?.chatTitle) {
    parts.push(
      reminder.topicId !== null
        ? `${thread.chatTitle} #${reminder.topicId}`
        : thread.chatTitle,
    );
  } else {
    parts.push(
      reminder.topicId !== null
        ? `Chat ${reminder.chatId} #${reminder.topicId}`
        : `Chat ${reminder.chatId}`,
    );
  }
  return parts.join(" · ");
}

function createDomainListSection(
  ctx: ScreenContext,
  options: {
    key: DomainListKey;
    header: string;
    placeholder: string;
    inputAriaLabel: string;
    duplicateToast: string;
    footer: string;
  },
): HTMLElement {
  const domains = ctx.data.draft[options.key];
  const localState = domainDrafts[options.key];
  const rows: HTMLElement[] = [];

  for (const domain of domains) {
    const row = el("div", "tg-row tg-list-item-row");
    const main = el("div", "tg-row-main");
    main.appendChild(el("span", "tg-row-label tg-row-label--mono", domain));
    row.appendChild(main);

    const removeBtn = el(
      "button",
      "tg-text-btn tg-text-btn--destructive",
      "Remove",
    );
    removeBtn.type = "button";
    removeBtn.setAttribute("aria-label", `Remove ${domain}`);
    removeBtn.addEventListener("click", () => {
      haptics.impactLight();
      const next = domains.filter((item) => item !== domain);
      ctx.updateDraft(options.key, next, { rerender: true });
    });
    row.appendChild(removeBtn);
    rows.push(row);
  }

  const addRow = el("div", "tg-row tg-add-row");
  const input = el(
    "input",
    `tg-inline-input tg-inline-input--left tg-inline-input--mono${
      localState.error ? " tg-inline-input--error" : ""
    }`,
  );
  input.type = "text";
  input.placeholder = options.placeholder;
  input.value = localState.input;
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", options.inputAriaLabel);

  const addBtn = el("button", "tg-primary-btn-sm", "Add");
  addBtn.type = "button";

  const handleAdd = (): void => {
    const normalized = input.value.trim().toLowerCase();
    if (!isValidDomainHostname(normalized)) {
      localState.error =
        "Enter a valid hostname like example.com or sub.example.com.";
      haptics.error();
      ctx.rerender();
      return;
    }
    if (domains.includes(normalized)) {
      localState.input = "";
      localState.error = undefined;
      ctx.rerender();
      ctx.showToast(options.duplicateToast);
      return;
    }
    if (domains.length >= MAX_DOMAIN_LIST_ITEMS) {
      localState.error = `At most ${MAX_DOMAIN_LIST_ITEMS} domains are supported.`;
      haptics.error();
      ctx.rerender();
      return;
    }
    localState.input = "";
    localState.error = undefined;
    haptics.selection();
    ctx.updateDraft(options.key, [...domains, normalized], { rerender: true });
  };

  input.addEventListener("input", () => {
    localState.input = input.value;
    if (localState.error) {
      localState.error = undefined;
    }
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      handleAdd();
    }
  });
  addBtn.addEventListener("click", handleAdd);
  addRow.append(input, addBtn);
  rows.push(addRow);

  let clearBtn: HTMLButtonElement | undefined;
  if (domains.length > 0) {
    clearBtn = el("button", "tg-text-btn tg-text-btn--destructive", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      haptics.impactLight();
      localState.error = undefined;
      ctx.updateDraft(options.key, [], { rerender: true });
    });
  }

  return createSection({
    header:
      domains.length > 0
        ? `${options.header} (${domains.length})`
        : options.header,
    headerAction: clearBtn,
    rows,
    errorKeys: [options.key],
    errorFooter: localState.error ?? ctx.errors[options.key],
    footer: options.footer,
  });
}

export function renderToolsScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const dialogHost = el("div");
  const {
    draft,
    mcpServers,
    mcpServersLoaded,
    mcpServersLoading,
    mcpServersError,
    reminders,
    remindersLoading,
    remindersError,
    reminderBusyId,
  } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "Tools & MCP"));

  // Section 1: Tool Use master toggle
  container.appendChild(
    createSection({
      header: "Tool Use",
      rows: [
        createToggleRow({
          label: "Enable Tool Use",
          subtitle: "Allow the agent to call built-in tools and MCP servers",
          checked: draft.toolsEnabled,
          onChange: (checked) => {
            ctx.updateDraft("toolsEnabled", checked, { rerender: true });
          },
        }),
      ],
      footer:
        "Tool calls run per reply and only the final answer is saved to thread history.",
    }),
  );

  if (!draft.toolsEnabled) {
    return container;
  }

  // Section 2: Execution Limits
  const limitErrorKeys = [
    "toolsMaxSteps",
    "toolsTimeoutMs",
    "toolsMaxOutputChars",
  ] as const;

  container.appendChild(
    createSection({
      header: "Execution Limits",
      rows: [
        createStepperRow({
          label: "Max Steps per Reply",
          value: draft.toolsMaxSteps,
          min: 1,
          max: 12,
          onChange: (next) => {
            ctx.updateDraft("toolsMaxSteps", next, { rerender: true });
          },
        }),
        createInputRow({
          label: "Tool Timeout",
          fieldKey: "toolsTimeoutMs",
          value: Number.isFinite(draft.toolsTimeoutMs)
            ? String(draft.toolsTimeoutMs)
            : "",
          unit: "ms",
          inputMode: "numeric",
          error: Boolean(ctx.errors.toolsTimeoutMs),
          onInput: (raw) => {
            ctx.updateDraft("toolsTimeoutMs", parseIntOrNaN(raw));
          },
          onBlur: ctx.flushSave,
        }),
        createInputRow({
          label: "Max Tool Output",
          fieldKey: "toolsMaxOutputChars",
          value: Number.isFinite(draft.toolsMaxOutputChars)
            ? String(draft.toolsMaxOutputChars)
            : "",
          unit: "chars",
          inputMode: "numeric",
          error: Boolean(ctx.errors.toolsMaxOutputChars),
          onInput: (raw) => {
            ctx.updateDraft("toolsMaxOutputChars", parseIntOrNaN(raw));
          },
          onBlur: ctx.flushSave,
        }),
      ],
      errorKeys: limitErrorKeys,
      errorFooter: firstError(ctx.errors, limitErrorKeys),
      footer:
        "Timeout: 3,000–60,000 ms. Output cap: 1,000–32,000 chars per tool result.",
    }),
  );

  // Section 3: Built-in Tools
  const builtinRows: HTMLElement[] = [
    createToggleRow({
      label: "Web Search",
      subtitle: "Search the web for current information",
      checked: draft.toolWebSearchEnabled,
      onChange: (checked) => {
        ctx.updateDraft("toolWebSearchEnabled", checked, { rerender: true });
      },
    }),
  ];

  if (draft.toolWebSearchEnabled) {
    const providerRow = createNavRow({
      label: "Search Provider",
      value: formatSearchProviderLabel(draft.toolWebSearchProvider),
      onClick: () => {
        openSheet(
          dialogHost,
          providerRow,
          "Search Provider",
          (sheet, dismiss) => {
            const list = el("div", "tg-section");
            const choices: ReadonlyArray<{
              value: WebSearchProviderSetting;
              label: string;
              subtitle: string;
            }> = [
              {
                value: "openrouter",
                label: "OpenRouter",
                subtitle: "Uses OpenRouter web search plugin",
              },
              {
                value: "duckduckgo",
                label: "DuckDuckGo",
                subtitle: "Public HTML search without extra API keys",
              },
            ];
            for (const choice of choices) {
              list.appendChild(
                createRadioRow({
                  label: choice.label,
                  subtitle: choice.subtitle,
                  selected: draft.toolWebSearchProvider === choice.value,
                  onSelect: () => {
                    dismiss();
                    if (draft.toolWebSearchProvider !== choice.value) {
                      ctx.updateDraft("toolWebSearchProvider", choice.value, {
                        rerender: true,
                      });
                    }
                  },
                }),
              );
            }
            sheet.appendChild(list);
          },
        );
      },
    });
    builtinRows.push(providerRow);
    builtinRows.push(
      createStepperRow({
        label: "Max Results",
        value: draft.toolWebSearchMaxResults,
        min: 1,
        max: 10,
        onChange: (next) => {
          ctx.updateDraft("toolWebSearchMaxResults", next, { rerender: true });
        },
      }),
    );
  }

  builtinRows.push(
    createToggleRow({
      label: "URL Fetch",
      subtitle: "Fetch and read public web pages",
      checked: draft.toolUrlFetchEnabled,
      onChange: (checked) => {
        ctx.updateDraft("toolUrlFetchEnabled", checked, { rerender: true });
      },
    }),
  );

  builtinRows.push(
    createToggleRow({
      label: "Reminders",
      subtitle: "Schedule and deliver reminders in chats",
      checked: draft.toolRemindersEnabled,
      onChange: (checked) => {
        ctx.updateDraft("toolRemindersEnabled", checked, { rerender: true });
        if (checked && ctx.data.reminders === null) {
          void ctx.loadReminders();
        }
      },
    }),
  );

  if (draft.toolRemindersEnabled) {
    builtinRows.push(
      createStepperRow({
        label: "Max Active per Chat",
        value: draft.toolRemindersMaxPerChat,
        min: 1,
        max: 100,
        onChange: (next) => {
          ctx.updateDraft("toolRemindersMaxPerChat", next, { rerender: true });
        },
      }),
    );
  }

  const builtinErrorKeys = [
    "toolWebSearchProvider",
    "toolWebSearchMaxResults",
    "toolRemindersMaxPerChat",
  ] as const;

  container.appendChild(
    createSection({
      header: "Built-in Tools",
      rows: builtinRows,
      errorKeys: builtinErrorKeys,
      errorFooter: firstError(ctx.errors, builtinErrorKeys),
    }),
  );

  // Domain Policy Sections (when URL Fetch is enabled)
  if (draft.toolUrlFetchEnabled) {
    container.appendChild(
      createDomainListSection(ctx, {
        key: "toolUrlFetchAllowedDomains",
        header: "Allowed Domains",
        placeholder: "example.com",
        inputAriaLabel: "Allowed domain",
        duplicateToast: "Domain already in allowlist",
        footer:
          "Leave empty to allow all public domains. Private and local network addresses are always blocked.",
      }),
    );
    container.appendChild(
      createDomainListSection(ctx, {
        key: "toolUrlFetchBlockedDomains",
        header: "Blocked Domains",
        placeholder: "ads.example.com",
        inputAriaLabel: "Blocked domain",
        duplicateToast: "Domain already in blocklist",
        footer:
          "Blocked domains and their subdomains are denied even when allowed above.",
      }),
    );
  }

  // Section 4: MCP Servers
  const addServerBtn = el("button", "tg-text-btn", "+ Add");
  addServerBtn.type = "button";
  addServerBtn.addEventListener("click", () => {
    haptics.impactLight();
    ctx.navigate({ name: "mcp-server", serverId: "new" });
  });

  const mcpRows: HTMLElement[] = [];
  if (mcpServersLoading && !mcpServersLoaded) {
    const loadingRow = el("div", "tg-row tg-row--empty");
    loadingRow.appendChild(
      el("span", "tg-row-subtitle", "Loading MCP servers…"),
    );
    mcpRows.push(loadingRow);
  } else if (mcpServersError && !mcpServersLoaded) {
    const errRow = el("div", "tg-row tg-row--empty");
    errRow.appendChild(el("span", "tg-row-subtitle", mcpServersError));
    mcpRows.push(errRow);
  } else if (!mcpServers || mcpServers.length === 0) {
    const emptyRow = el("div", "tg-row tg-row--empty");
    emptyRow.appendChild(
      el(
        "span",
        "tg-row-subtitle",
        "No MCP servers configured. Tap + Add to connect one.",
      ),
    );
    mcpRows.push(emptyRow);
  } else {
    for (const server of mcpServers) {
      const status = formatMcpServerStatus(server);
      mcpRows.push(
        createNavRow({
          label: server.name,
          subtitle: formatMcpServerSubtitle(server),
          value: status.value,
          valueTone: status.tone,
          onClick: () =>
            ctx.navigate({ name: "mcp-server", serverId: server.id }),
        }),
      );
    }
  }

  container.appendChild(
    createSection({
      header:
        mcpServersLoaded && mcpServers && mcpServers.length > 0
          ? `MCP Servers (${mcpServers.length})`
          : "MCP Servers",
      headerAction: addServerBtn,
      rows: mcpRows,
      footer:
        "Remote Streamable HTTP MCP servers expose extra tools to the agent.",
    }),
  );

  // Section 5: Pending Reminders
  if (
    draft.toolRemindersEnabled &&
    (remindersLoading ||
      remindersError !== null ||
      (reminders !== null && reminders.length > 0))
  ) {
    const refreshRemindersBtn = el(
      "button",
      "tg-text-btn",
      remindersLoading ? "Refreshing…" : "Refresh",
    );
    refreshRemindersBtn.type = "button";
    refreshRemindersBtn.disabled = remindersLoading;
    refreshRemindersBtn.addEventListener("click", () => {
      haptics.impactLight();
      void ctx.loadReminders(true);
    });

    const reminderRows: HTMLElement[] = [];
    if (remindersLoading && reminders === null) {
      const loadingRow = el("div", "tg-row tg-row--empty");
      loadingRow.appendChild(
        el("span", "tg-row-subtitle", "Loading pending reminders…"),
      );
      reminderRows.push(loadingRow);
    } else if (remindersError && reminders === null) {
      const errRow = el("div", "tg-row tg-row--empty");
      errRow.appendChild(el("span", "tg-row-subtitle", remindersError));
      reminderRows.push(errRow);
    } else if (reminders) {
      for (const reminder of reminders) {
        const row = el("div", "tg-row tg-reminder-row");
        const main = el("div", "tg-row-main");
        main.appendChild(el("span", "tg-row-label", reminder.message));
        main.appendChild(
          el("span", "tg-row-subtitle", formatReminderSubtitle(reminder, ctx)),
        );
        row.appendChild(main);

        const cancelBtn = el(
          "button",
          "tg-text-btn tg-text-btn--destructive",
          reminderBusyId === reminder.id ? "Cancelling…" : "Cancel",
        );
        cancelBtn.type = "button";
        cancelBtn.disabled = reminderBusyId !== null;
        cancelBtn.setAttribute("aria-label", `Cancel reminder #${reminder.id}`);
        cancelBtn.addEventListener("click", () => {
          haptics.impactLight();
          void ctx.cancelReminder(reminder.id);
        });
        row.appendChild(cancelBtn);
        reminderRows.push(row);
      }
    }

    container.appendChild(
      createSection({
        header:
          reminders && reminders.length > 0
            ? `Pending Reminders (${reminders.length})`
            : "Pending Reminders",
        headerAction: refreshRemindersBtn,
        rows: reminderRows,
      }),
    );
  }

  container.appendChild(dialogHost);
  return container;
}
