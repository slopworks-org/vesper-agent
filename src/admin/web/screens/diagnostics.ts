import {
  createActionRow,
  createInfoRow,
  createSection,
  createToggleRow,
  el,
} from "../components.ts";
import { formatBytes, formatUptime } from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

let reapplying = false;

export function setReapplyingGroupSettings(value: boolean): void {
  reapplying = value;
}

export function renderDiagnosticsScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { status, draft, overriddenKeys } = ctx.data;
  const { bot, stats } = status;

  container.appendChild(
    el("div", "tg-subscreen-heading", "Group & Diagnostics"),
  );

  const canJoinLabel =
    bot.canJoinGroups === null
      ? "Unknown"
      : bot.canJoinGroups
        ? "Enabled"
        : "Disabled";
  const canReadLabel =
    bot.canReadAllGroupMessages === null
      ? "Unknown"
      : bot.canReadAllGroupMessages
        ? "Enabled"
        : "Privacy Mode Active";
  const guestQueriesLabel =
    bot.supportsGuestQueries === null
      ? "Unknown"
      : bot.supportsGuestQueries
        ? "Enabled"
        : "Disabled";

  container.appendChild(
    createSection({
      header: "Telegram Group Settings",
      rows: [
        createInfoRow({
          label: "Bot Username",
          value: bot.username ? `@${bot.username}` : "—",
          monospace: true,
        }),
        createInfoRow({
          label: "Can Join Groups",
          value: canJoinLabel,
          tone:
            bot.canJoinGroups === true
              ? "ok"
              : bot.canJoinGroups === false
                ? "destructive"
                : "default",
        }),
        createInfoRow({
          label: "Read All Group Messages",
          value: canReadLabel,
          tone:
            bot.canReadAllGroupMessages === true
              ? "ok"
              : bot.canReadAllGroupMessages === false
                ? "warn"
                : "default",
        }),
        createActionRow({
          label: reapplying
            ? "Applying Telegram Settings…"
            : "Re-apply Telegram Settings",
          tone: "accent",
          disabled: reapplying,
          onClick: () => {
            void ctx.reapplyGroupSettings();
          },
        }),
      ],
      footer:
        "Groups joined before disabling Privacy Mode need the bot re-added or made admin.",
    }),
  );

  container.appendChild(
    createSection({
      header: "Telegram Guest Mode",
      rows: [
        createToggleRow({
          label: "Guest Mode",
          subtitle: "Reply when mentioned in DMs or non-member chats",
          checked: draft.guestModeEnabled,
          onChange: (checked) => {
            ctx.updateDraft("guestModeEnabled", checked, { rerender: true });
          },
        }),
        createInfoRow({
          label: "Telegram Guest Queries",
          value: guestQueriesLabel,
          tone:
            bot.supportsGuestQueries === true
              ? draft.guestModeEnabled
                ? "ok"
                : "warn"
              : bot.supportsGuestQueries === false && draft.guestModeEnabled
                ? "warn"
                : "default",
        }),
      ],
      errorFooter: bot.guestSettingsWarning || undefined,
      footer:
        "Guest chats use isolated memory, global allowed users, and stateless tools. Enabling via Bot API requires a collectible Fragment username.",
    }),
  );

  container.appendChild(
    createSection({
      header: "Runtime",
      rows: [
        createInfoRow({
          label: "Owner Telegram ID",
          value: String(status.ownerId),
          monospace: true,
        }),
        createInfoRow({
          label: "Version",
          value: `v${status.appVersion}`,
          monospace: true,
        }),
        createInfoRow({
          label: "Bun Runtime",
          value: status.bunVersion,
          monospace: true,
        }),
        createInfoRow({
          label: "Uptime",
          value: formatUptime(status.uptimeSeconds),
        }),
        createInfoRow({
          label: "Database",
          value: formatBytes(status.dbSizeBytes),
        }),
        createInfoRow({
          label: "Stored Events",
          value: stats.eventCount.toLocaleString("en-US"),
        }),
        createInfoRow({
          label: "Stored Attachments",
          value: stats.attachmentCount.toLocaleString("en-US"),
        }),
        createInfoRow({
          label: "Active Summaries",
          value: stats.activeCompactionCount.toLocaleString("en-US"),
        }),
      ],
    }),
  );

  container.appendChild(
    createSection({
      rows: [
        createActionRow({
          label:
            overriddenKeys.length > 0
              ? `Reset All Settings to Defaults (${overriddenKeys.length})`
              : "Reset All Settings to Defaults",
          tone: "destructive",
          onClick: () => {
            void ctx.resetAllSettings();
          },
        }),
      ],
    }),
  );

  return container;
}
