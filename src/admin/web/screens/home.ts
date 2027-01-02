import {
  createActionRow,
  createNavRow,
  createSection,
  createToggleRow,
  el,
  type ValueTone,
} from "../components.ts";
import {
  computeToolsSummary,
  formatCompactNumber,
  formatReasoningEffortLabel,
  formatServiceTierLabel,
  formatShortModelName,
} from "../state.ts";
import type { ScreenContext } from "./context-types.ts";

function getBotInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  }
  return name.trim().slice(0, 2).toUpperCase() || "VA";
}

export function renderHomeScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const {
    status,
    draft,
    threads,
    overriddenKeys,
    karmaSummary,
    proactiveSummary,
  } = ctx.data;

  // Compact native Telegram Settings profile header
  const header = el("header", "tg-profile-header");
  const displayName = status.bot.firstName ?? "Vesper Agent";
  header.appendChild(el("div", "tg-avatar", getBotInitials(displayName)));
  header.appendChild(el("h1", "tg-profile-title", displayName));

  const subtitle = el("p", "tg-profile-subtitle");
  if (status.bot.username) {
    subtitle.appendChild(document.createTextNode(`@${status.bot.username} · `));
  }
  subtitle.appendChild(
    el(
      "span",
      `tg-status-dot${draft.repliesEnabled ? "" : " tg-status-dot--paused"}`,
    ),
  );
  subtitle.appendChild(
    document.createTextNode(draft.repliesEnabled ? "Active" : "Replies Paused"),
  );
  header.appendChild(subtitle);
  container.appendChild(header);

  // Section 1: Agent
  const modelMetaParts: string[] = [];
  if (draft.modelProvider) {
    modelMetaParts.push(
      draft.modelReasoningEffort === null && draft.modelServiceTier === "auto"
        ? `Provider: ${draft.modelProvider}`
        : draft.modelProvider,
    );
  }
  if (draft.modelReasoningEffort !== null) {
    modelMetaParts.push(
      draft.modelReasoningEffort === "none"
        ? "Reasoning off"
        : `${formatReasoningEffortLabel(draft.modelReasoningEffort)} effort`,
    );
  }
  if (draft.modelServiceTier !== "auto") {
    modelMetaParts.push(formatServiceTierLabel(draft.modelServiceTier));
  }

  const toolsSummary = computeToolsSummary(
    draft,
    ctx.data.toolsSummary,
    ctx.data.mcpServersLoaded ? ctx.data.mcpServers : null,
    ctx.data.reminders,
  );
  const toolsValue = !draft.toolsEnabled
    ? "Off"
    : toolsSummary.mcpErrorCount > 0
      ? "MCP error"
      : toolsSummary.activeMcpServerCount > 0
        ? `${toolsSummary.activeBuiltinCount} built-in · ${toolsSummary.activeMcpServerCount} MCP`
        : toolsSummary.activeBuiltinCount > 0
          ? `${toolsSummary.activeBuiltinCount} built-in`
          : "None active";
  const toolsTone: ValueTone = !draft.toolsEnabled
    ? "warn"
    : toolsSummary.mcpErrorCount > 0
      ? "destructive"
      : toolsSummary.activeMcpServerCount > 0 ||
          toolsSummary.activeBuiltinCount > 0
        ? "ok"
        : "warn";

  const proactiveValue =
    draft.proactiveMode === "off"
      ? "Off"
      : !proactiveSummary.configured
        ? "No Sidecar"
        : proactiveSummary.errorCount > 0 &&
            proactiveSummary.triggeredCount === 0
          ? "Error"
          : draft.proactiveMode === "live"
            ? proactiveSummary.actedCount > 0
              ? `Live · ${proactiveSummary.actedCount}`
              : "Live"
            : proactiveSummary.triggeredCount > 0
              ? `Shadow · ${proactiveSummary.triggeredCount}`
              : "Shadow";
  const proactiveTone: ValueTone =
    draft.proactiveMode === "off"
      ? "default"
      : !proactiveSummary.configured
        ? "warn"
        : proactiveSummary.errorCount > 0 &&
            proactiveSummary.triggeredCount === 0
          ? "destructive"
          : draft.proactiveMode === "live"
            ? "ok"
            : "accent";

  const aliasCount = draft.triggerAliases.length;
  const aliasesValue =
    aliasCount === 0
      ? "Off"
      : `${aliasCount} ${aliasCount === 1 ? "alias" : "aliases"}`;

  container.appendChild(
    createSection({
      header: "Agent",
      rows: [
        createNavRow({
          icon: { name: "spark", tone: "blue" },
          label: "AI & Model",
          subtitle:
            modelMetaParts.length > 0 ? modelMetaParts.join(" · ") : undefined,
          value: formatShortModelName(draft.model),
          onClick: () => ctx.navigate({ name: "model" }),
        }),
        createNavRow({
          icon: { name: "prompt", tone: "purple" },
          label: "Custom Instructions",
          value: draft.customInstructions.trim() ? "Custom" : "Default",
          onClick: () => ctx.navigate({ name: "prompt" }),
        }),
        createNavRow({
          icon: { name: "tools", tone: "teal" },
          label: "Tools & MCP",
          value: toolsValue,
          valueTone: toolsTone,
          onClick: () => ctx.navigate({ name: "tools" }),
        }),
        createNavRow({
          icon: { name: "at", tone: "orange" },
          label: "Trigger Aliases",
          value: aliasesValue,
          onClick: () => ctx.navigate({ name: "aliases" }),
        }),
        createNavRow({
          icon: { name: "proactive", tone: "indigo" },
          label: "Proactive Mode",
          value: proactiveValue,
          valueTone: proactiveTone,
          onClick: () => ctx.navigate({ name: "proactive" }),
        }),
        createToggleRow({
          icon: { name: "power", tone: "green" },
          label: "Bot Replies",
          checked: draft.repliesEnabled,
          onChange: (checked) => {
            ctx.updateDraft("repliesEnabled", checked, { rerender: true });
          },
        }),
      ],
      footer: "When paused, group messages are still stored without replying.",
    }),
  );

  // Section 2: Context & Media
  const mediaValue =
    draft.imagesEnabled && draft.audioEnabled
      ? "Img · Voice"
      : draft.imagesEnabled
        ? "Images"
        : draft.audioEnabled
          ? "Voice"
          : "Off";
  const mediaTone: ValueTone =
    !draft.imagesEnabled && !draft.audioEnabled ? "warn" : "default";

  container.appendChild(
    createSection({
      header: "Context & Media",
      rows: [
        createNavRow({
          icon: { name: "layers", tone: "indigo" },
          label: "Context & Memory",
          value: formatCompactNumber(draft.maxContextChars),
          onClick: () => ctx.navigate({ name: "context" }),
        }),
        createNavRow({
          icon: { name: "image", tone: "green" },
          label: "Media & Vision",
          value: mediaValue,
          valueTone: mediaTone,
          onClick: () => ctx.navigate({ name: "media" }),
        }),
      ],
    }),
  );

  // Section 3: Access & System
  const privacyWarning = status.bot.canReadAllGroupMessages === false;
  const guestWarning = Boolean(status.bot.guestSettingsWarning);
  const chatCount = draft.allowedChatIds.length;
  const userCount = draft.allowedUserIds.length;
  const allowedLabel =
    chatCount === 0 && userCount === 0
      ? "All Chats & Users"
      : chatCount > 0 && userCount > 0
        ? `${chatCount} grp · ${userCount} usr`
        : chatCount > 0
          ? `${chatCount} ${chatCount === 1 ? "group" : "groups"}`
          : `${userCount} ${userCount === 1 ? "user" : "users"}`;

  const restrictedCount =
    karmaSummary.cooldownCount + karmaSummary.warningCount;
  const karmaValue = !draft.karmaEnabled
    ? "Off"
    : karmaSummary.blockedCount > 0
      ? `${karmaSummary.blockedCount} blocked`
      : restrictedCount > 0
        ? `${restrictedCount} restricted`
        : "Active";
  const karmaTone: ValueTone = !draft.karmaEnabled
    ? "warn"
    : karmaSummary.blockedCount > 0
      ? "destructive"
      : restrictedCount > 0
        ? "warn"
        : "ok";

  container.appendChild(
    createSection({
      header: "Access & System",
      rows: [
        createNavRow({
          icon: { name: "shield", tone: "teal" },
          label: "Access Control",
          value: allowedLabel,
          onClick: () => ctx.navigate({ name: "access" }),
        }),
        createNavRow({
          icon: { name: "scale", tone: "orange" },
          label: "Karma & Moderation",
          value: karmaValue,
          valueTone: karmaTone,
          onClick: () => ctx.navigate({ name: "karma" }),
        }),
        createNavRow({
          icon: { name: "chats", tone: "orange" },
          label: "Threads & Storage",
          value: String(threads.length),
          onClick: () => ctx.navigate({ name: "threads" }),
        }),
        createNavRow({
          icon: { name: "pulse", tone: "gray" },
          label: "Group & Diagnostics",
          value: privacyWarning
            ? "Privacy Mode"
            : guestWarning
              ? "Guest Warning"
              : "OK",
          valueTone: privacyWarning || guestWarning ? "warn" : "ok",
          onClick: () => ctx.navigate({ name: "diagnostics" }),
        }),
      ],
    }),
  );

  // Section 4: Reset
  if (overriddenKeys.length > 0) {
    container.appendChild(
      createSection({
        rows: [
          createActionRow({
            label: `Reset ${overriddenKeys.length} Custom ${overriddenKeys.length === 1 ? "Setting" : "Settings"}…`,
            tone: "destructive",
            onClick: () => {
              void ctx.resetAllSettings();
            },
          }),
        ],
      }),
    );
  }

  container.appendChild(
    el(
      "footer",
      "tg-page-footer",
      `Vesper Agent v${status.appVersion} · Owner #${status.ownerId}`,
    ),
  );

  return container;
}
