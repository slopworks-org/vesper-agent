import {
  CHEVRON_SVG,
  createActionRow,
  createIconSvg,
  createInfoRow,
  createSection,
  createSkeletonRows,
  el,
} from "../components.ts";
import { formatCompactNumber, formatRelativeTime } from "../state.ts";
import { haptics } from "../tg.ts";
import type { ScreenContext } from "./context-types.ts";

let busyAction: "compact" | "clear" | null = null;
let loadingDetailKey: string | null = null;

export function renderThreadsScreen(ctx: ScreenContext): HTMLElement {
  const container = el("div", "screen-inner");
  const { threads } = ctx.data;

  container.appendChild(el("div", "tg-subscreen-heading", "Threads & Storage"));

  if (threads.length === 0) {
    const empty = el("div", "tg-empty-inline");
    empty.appendChild(createIconSvg("chats"));
    empty.appendChild(el("h3", "tg-state-title", "No Active Threads"));
    empty.appendChild(
      el(
        "p",
        "tg-state-desc",
        "Add the bot to a group and send a message to start.",
      ),
    );
    container.appendChild(empty);
    return container;
  }

  const rows: HTMLElement[] = threads.map((thread) => {
    const row = el("button", "tg-row tg-row--interactive");
    row.type = "button";

    const main = el("div", "tg-row-main");
    const titleLine = el("span", "tg-row-label");
    const fallbackTitle = thread.isGuest
      ? thread.guestScope === "dm"
        ? "Guest DM"
        : `Guest Group ${thread.chatId}`
      : `Chat ${thread.chatId}`;
    titleLine.appendChild(
      document.createTextNode(thread.chatTitle ?? fallbackTitle),
    );
    if (thread.isGuest) {
      titleLine.appendChild(
        el(
          "span",
          "tg-pill",
          thread.guestScope === "dm" ? "Guest DM" : "Guest Group",
        ),
      );
    }
    if (thread.topicId !== null) {
      titleLine.appendChild(el("span", "tg-pill", `#${thread.topicId}`));
    }
    if (!thread.isAllowed) {
      titleLine.appendChild(
        el(
          "span",
          "tg-pill tg-pill--warn",
          thread.isGuest ? "Disabled" : "Blocked",
        ),
      );
    }
    main.appendChild(titleLine);

    const summaryParts = [
      `e${thread.epoch}`,
      `${thread.activeEvents}/${thread.totalEvents} msgs`,
      `${thread.contextUsagePercent}%`,
    ];
    if (thread.activeImages > 0) {
      summaryParts.push(`${thread.activeImages} imgs`);
    }
    if (thread.hasArchive || thread.activeEpisodeCount > 0) {
      summaryParts.push(
        `${thread.activeEpisodeCount + (thread.hasArchive ? 1 : 0)} mem`,
      );
    }
    main.appendChild(el("span", "tg-row-subtitle", summaryParts.join(" · ")));
    row.appendChild(main);

    const trailing = el("div", "tg-row-trailing");
    trailing.appendChild(
      el("span", "tg-row-value", formatRelativeTime(thread.updatedAt)),
    );
    trailing.insertAdjacentHTML("beforeend", CHEVRON_SVG);
    row.appendChild(trailing);

    row.addEventListener("click", () => {
      haptics.impactLight();
      ctx.navigate({ name: "thread-detail", threadKey: thread.threadKey });
    });
    return row;
  });

  container.appendChild(
    createSection({
      header: `Active Threads (${threads.length})`,
      rows,
    }),
  );

  container.appendChild(
    createSection({
      rows: [
        createActionRow({
          label: "Refresh Threads",
          tone: "accent",
          onClick: () => {
            haptics.impactLight();
            void ctx.refreshThreads();
          },
        }),
      ],
    }),
  );

  return container;
}

export function setThreadDetailLoading(key: string | null): void {
  loadingDetailKey = key;
}

export function setThreadBusyAction(action: "compact" | "clear" | null): void {
  busyAction = action;
}

export function renderThreadDetailScreen(
  ctx: ScreenContext,
  threadKey: string,
): HTMLElement {
  const container = el("div", "screen-inner");
  const detail = ctx.data.threadDetails.get(threadKey);
  const summary = ctx.data.threads.find((t) => t.threadKey === threadKey);

  const heading =
    detail?.chatTitle ?? summary?.chatTitle ?? `Thread ${threadKey}`;
  container.appendChild(el("div", "tg-subscreen-heading", heading));

  if (!detail && loadingDetailKey === threadKey) {
    container.appendChild(
      createSection({ header: "Overview", rows: createSkeletonRows() }),
    );
    return container;
  }

  if (!detail) {
    const empty = el("div", "tg-empty-inline");
    empty.appendChild(el("h3", "tg-state-title", "Thread Unavailable"));
    empty.appendChild(
      el("p", "tg-state-desc", "Could not load details for this thread."),
    );
    container.appendChild(empty);
    return container;
  }

  // Overview
  const overviewRows: HTMLElement[] = [
    createInfoRow({
      label: "Thread Key",
      value: detail.threadKey,
      monospace: true,
      onCopy: () => {
        void navigator.clipboard
          ?.writeText(detail.threadKey)
          .then(() => ctx.showToast("Thread key copied"))
          .catch(() => {});
      },
    }),
    ...(detail.isGuest
      ? [
          createInfoRow({
            label: "Thread Type",
            value: detail.guestScope === "dm" ? "Guest DM" : "Guest Group",
          }),
        ]
      : []),
    createInfoRow({
      label: "Access Status",
      value: detail.isGuest
        ? detail.isAllowed
          ? "Guest Mode Active"
          : "Guest Mode Disabled"
        : detail.isAllowed
          ? "Allowed"
          : "Blocked by Allowlist",
      tone: detail.isAllowed ? "ok" : "warn",
    }),
    createInfoRow({
      label: "Prompt Cache Epoch",
      value: `e${detail.epoch}`,
      monospace: true,
    }),
    createInfoRow({
      label: "Active / Total Events",
      value: `${detail.activeEvents} / ${detail.totalEvents}`,
    }),
    createInfoRow({
      label: "Est. Prompt Size",
      value: `${formatCompactNumber(detail.activeChars)} / ${formatCompactNumber(detail.maxContextChars)} (${detail.contextUsagePercent}%)`,
      tone: detail.contextUsagePercent >= 85 ? "warn" : "default",
    }),
    createInfoRow({
      label: "Active Images",
      value: String(detail.activeImages),
    }),
    createInfoRow({
      label: "Last Activity",
      value: new Date(detail.updatedAt).toLocaleString(),
    }),
  ];

  container.appendChild(
    createSection({
      header: "Overview",
      rows: overviewRows,
      footer: "Tap Thread Key to copy.",
    }),
  );

  // Compacted Memory
  if (detail.activeArchive || detail.activeEpisodes.length > 0) {
    const memRows: HTMLElement[] = [];
    if (detail.activeArchive) {
      const archiveItem = el("div", "tg-event-item");
      const meta = el("div", "tg-event-meta");
      meta.append(
        el("span", "", "Long-Term Archive (Tier 2)"),
        el(
          "span",
          "",
          `seq ${detail.activeArchive.seqFrom}–${detail.activeArchive.seqTo}`,
        ),
      );
      archiveItem.append(
        meta,
        el("div", "tg-event-body", detail.activeArchive.content),
      );
      memRows.push(archiveItem);
    }

    for (const [index, episode] of detail.activeEpisodes.entries()) {
      const epItem = el("div", "tg-event-item");
      const meta = el("div", "tg-event-meta");
      meta.append(
        el("span", "", `Episode ${index + 1} (Tier 1)`),
        el("span", "", `seq ${episode.seqFrom}–${episode.seqTo}`),
      );
      epItem.append(meta, el("div", "tg-event-body", episode.content));
      memRows.push(epItem);
    }

    container.appendChild(
      createSection({
        header: "Compacted Memory",
        rows: memRows,
      }),
    );
  }

  // Recent Active Messages (last 10 preview)
  if (detail.recentEvents.length > 0) {
    const previewEvents = detail.recentEvents.slice(-10);
    const eventRows = previewEvents.map((ev) => {
      const item = el("div", "tg-event-item");
      const meta = el("div", "tg-event-meta");
      const leftLabel =
        ev.role === "assistant" ? "Assistant" : (ev.senderName ?? "User");
      const badge =
        ev.attachmentCount > 0 ? ` · ${ev.attachmentCount} img` : "";
      meta.append(
        el("span", "", `${leftLabel}${badge}`),
        el("span", "", `#${ev.seq}`),
      );
      const truncated =
        ev.content.length > 260 ? `${ev.content.slice(0, 260)}…` : ev.content;
      item.append(meta, el("div", "tg-event-body", truncated));
      return item;
    });

    container.appendChild(
      createSection({
        header: `Recent Active Messages (${previewEvents.length})`,
        rows: eventRows,
      }),
    );
  }

  // Actions
  container.appendChild(
    createSection({
      rows: [
        createActionRow({
          label:
            busyAction === "compact" ? "Compacting…" : "Compact Thread Now",
          tone: "accent",
          disabled: busyAction !== null,
          onClick: () => {
            void ctx.compactThread(threadKey);
          },
        }),
        createActionRow({
          label: busyAction === "clear" ? "Clearing…" : "Clear Thread Memory",
          tone: "destructive",
          disabled: busyAction !== null,
          onClick: () => {
            void ctx.clearThread(threadKey);
          },
        }),
      ],
      footer: "Clearing resets stored messages, summaries, and prompt cache.",
    }),
  );

  return container;
}
