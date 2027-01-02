import { describe, expect, test } from "bun:test";
import type { AdminThreadDetail, AdminThreadSummary } from "../../types.ts";
import {
  createMockScreenContext,
  findByClass,
  findSectionByHeader,
  installMockDom,
  type MockElement,
} from "./test-helpers.ts";
import {
  renderThreadDetailScreen,
  renderThreadsScreen,
  setThreadBusyAction,
  setThreadDetailLoading,
} from "./threads.ts";

installMockDom(() => {
  setThreadBusyAction(null);
  setThreadDetailLoading(null);
});

function makeThreadSummary(
  overrides: Partial<AdminThreadSummary> & { threadKey: string },
): AdminThreadSummary {
  return {
    chatId: -1001,
    topicId: null,
    isGuest: false,
    guestScope: null,
    chatTitle: "Core Engineering",
    epoch: 1,
    startSeq: 1,
    updatedAt: Date.now(),
    totalEvents: 4,
    activeEvents: 4,
    activeChars: 200,
    maxContextChars: 120_000,
    contextUsagePercent: 1,
    activeImages: 0,
    hasArchive: false,
    activeEpisodeCount: 0,
    isAllowed: true,
    ...overrides,
  };
}

describe("renderThreadsScreen & renderThreadDetailScreen", () => {
  test("renders Guest DM and Guest Group pills distinctly from regular group threads", () => {
    const { ctx } = createMockScreenContext({
      data: {
        threads: [
          makeThreadSummary({
            threadKey: "-1001",
            chatId: -1001,
            chatTitle: "Core Engineering",
          }),
          makeThreadSummary({
            threadKey: "guest:dm:101:202",
            chatId: 0,
            isGuest: true,
            guestScope: "dm",
            chatTitle: "Alice & Bob",
            isAllowed: true,
          }),
          makeThreadSummary({
            threadKey: "guest:group:-100555:7",
            chatId: -100555,
            topicId: 7,
            isGuest: true,
            guestScope: "group",
            chatTitle: "External Partners",
            isAllowed: false,
          }),
        ],
      },
    });

    const root = renderThreadsScreen(ctx) as unknown as MockElement;
    const pills = findByClass(root, "tg-pill").map((p) => p.textContent);
    expect(pills).toEqual(["Guest DM", "Guest Group", "#7", "Disabled"]);
  });

  test("renders guest thread detail with Thread Type, Guest Mode status, compacted memory, and actions", () => {
    const detail: AdminThreadDetail = {
      ...makeThreadSummary({
        threadKey: "guest:dm:101:202",
        chatId: 0,
        isGuest: true,
        guestScope: "dm",
        chatTitle: "Alice & Bob",
        isAllowed: true,
        activeEpisodeCount: 1,
      }),
      activeArchive: null,
      activeEpisodes: [
        {
          id: 1,
          tier: 1,
          seqFrom: 1,
          seqTo: 2,
          content: "• Alice asked about WAL mode.",
          createdEpoch: 2,
        },
      ],
      recentEvents: [
        {
          seq: 3,
          kind: "message",
          role: "user",
          senderName: "Bob",
          content: "Bob: @vesper_agent_bot follow-up",
          attachmentCount: 0,
          createdAt: Date.now(),
        },
      ],
    };

    const { ctx } = createMockScreenContext({
      data: {
        threads: [detail],
        threadDetails: new Map([[detail.threadKey, detail]]),
      },
    });

    const root = renderThreadDetailScreen(
      ctx,
      detail.threadKey,
    ) as unknown as MockElement;
    const overview = findSectionByHeader(root, "Overview")!;
    expect(overview.textContent).toContain("Thread Type");
    expect(overview.textContent).toContain("Guest DM");
    expect(overview.textContent).toContain("Guest Mode Active");
    expect(findSectionByHeader(root, "Compacted Memory")).toBeDefined();
  });
});
