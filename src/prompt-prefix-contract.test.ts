import { describe, expect, test } from "bun:test";
import { BotError } from "grammy";
import type { BotFullInfo, MessageEntity, Update } from "grammy/types";
import { RuntimeSettingsStore } from "./admin/settings-store.ts";
import {
  createAgent,
  DEFAULT_MODEL,
  type ModelCallRequest,
  type ModelClient,
} from "./agent.ts";
import {
  AudioTranscriptionError,
  type AudioTranscriber,
  type AudioTranscriptionRequest,
} from "./audio-transcriber.ts";
import { createBot, type CreateBotOptions } from "./bot.ts";
import { DEFAULT_KARMA_POLICY, KarmaStore } from "./karma-store.ts";
import { McpServerStore } from "./mcp-store.ts";
import {
  PromptPrefixGuard,
  PromptPrefixMutationError,
  serializeInputMessageForHash,
  serializeToolsForHash,
} from "./prompt-prefix-guard.ts";
import { ReminderStore } from "./reminder-store.ts";
import type { AudioDownloader } from "./telegram-audio.ts";
import type { ImageDownloader } from "./telegram-media.ts";
import {
  ChatThreadStore,
  type ChatThreadStoreOptions,
} from "./thread-store.ts";
import {
  createToolRegistry,
  type ToolsRuntimePolicy,
} from "./tools/registry.ts";

const BOT_INFO: BotFullInfo = {
  id: 1,
  is_bot: true,
  first_name: "Vesper",
  username: "vesper_agent_bot",
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

function assertStrictPrefixStability(
  requests: readonly ModelCallRequest[],
  options?: {
    expectExactTailPreserved?: ((prevIndex: number) => boolean) | undefined;
  },
): void {
  for (let i = 1; i < requests.length; i += 1) {
    const prev = requests[i - 1]!;
    const next = requests[i]!;
    if (prev.promptCacheKey !== next.promptCacheKey) {
      continue;
    }

    expect(next.instructions).toBe(prev.instructions);
    expect(serializeToolsForHash(next.tools)).toBe(
      serializeToolsForHash(prev.tools),
    );

    const requiredLen = Math.max(0, prev.input.length - 1);
    expect(next.input.length).toBeGreaterThanOrEqual(requiredLen);
    for (let msgIdx = 0; msgIdx < requiredLen; msgIdx += 1) {
      expect(serializeInputMessageForHash(next.input[msgIdx]!)).toBe(
        serializeInputMessageForHash(prev.input[msgIdx]!),
      );
    }

    if (options?.expectExactTailPreserved?.(i - 1) && prev.input.length > 0) {
      const tailIndex = prev.input.length - 1;
      expect(next.input.length).toBeGreaterThan(tailIndex);
      expect(serializeInputMessageForHash(next.input[tailIndex]!)).toBe(
        serializeInputMessageForHash(prev.input[tailIndex]!),
      );
    }
  }
}

interface ContractHarnessOptions {
  storeOptions?: ChatThreadStoreOptions | undefined;
  botOptions?: Partial<CreateBotOptions> | undefined;
  enableTools?: boolean | undefined;
  nowMs?: (() => number) | undefined;
  replyText?:
    ((request: ModelCallRequest, turnIndex: number) => string) | undefined;
  summaryText?: ((request: ModelCallRequest) => string) | undefined;
}

function setupContractHarness(options: ContractHarnessOptions = {}) {
  const store = new ChatThreadStore(":memory:", options.storeOptions);
  const settingsStore = new RuntimeSettingsStore(store.getDatabase(), {
    model: DEFAULT_MODEL,
    toolsEnabled: options.enableTools ?? false,
  });
  const reminderStore = new ReminderStore(store.getDatabase());
  const mcpStore = new McpServerStore(store.getDatabase());
  const karmaStore = new KarmaStore(store.getDatabase());
  const prefixGuard = new PromptPrefixGuard({ mode: "throw" });

  const toPolicy = (): ToolsRuntimePolicy => {
    const live = settingsStore.get();
    return {
      toolsEnabled: live.toolsEnabled,
      toolsMaxSteps: live.toolsMaxSteps,
      toolsTimeoutMs: live.toolsTimeoutMs,
      toolsMaxOutputChars: live.toolsMaxOutputChars,
      toolWebSearchEnabled: live.toolWebSearchEnabled,
      toolWebSearchMaxResults: live.toolWebSearchMaxResults,
      toolUrlFetchEnabled: live.toolUrlFetchEnabled,
      toolUrlFetchAllowedDomains: live.toolUrlFetchAllowedDomains,
      toolUrlFetchBlockedDomains: live.toolUrlFetchBlockedDomains,
      toolRemindersEnabled: live.toolRemindersEnabled,
      toolRemindersMaxPerChat: live.toolRemindersMaxPerChat,
    };
  };

  const toolRegistry = options.enableTools
    ? createToolRegistry({
        getPolicy: toPolicy,
        reminderStore,
        mcpStore,
        nowMs: options.nowMs,
      })
    : undefined;

  const replyRequests: ModelCallRequest[] = [];
  const summaryRequests: ModelCallRequest[] = [];
  let replyTurn = 0;

  const client: ModelClient = {
    callModel: (request) => {
      if (request.promptCacheKey.startsWith("tg:compact:")) {
        summaryRequests.push(request);
        const text =
          options.summaryText?.(request) ?? "- Compacted conversation summary";
        return { getText: async () => text };
      }
      replyTurn += 1;
      replyRequests.push(request);
      const text =
        options.replyText?.(request, replyTurn) ?? `Reply ${replyTurn}`;
      return { getText: async () => text };
    },
  };

  const agent = createAgent(
    {
      apiKey: "test-key",
      model: DEFAULT_MODEL,
      toolRegistry,
      prefixGuard,
      getSettings: () => {
        const live = settingsStore.get();
        return {
          model: live.model,
          customInstructions: live.customInstructions,
        };
      },
    },
    client,
  );

  const bot = createBot(
    "test-token",
    agent,
    store,
    { botInfo: BOT_INFO },
    {
      settingsStore,
      prefixGuard,
      ...options.botOptions,
    },
  );

  let nextSentMessageId = 900;
  bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as Record<string, unknown>;
    if (method === "sendChatAction") {
      return { ok: true, result: true } as never;
    }
    if (method === "sendRichMessage" || method === "sendMessage") {
      const msgId = nextSentMessageId++;
      return {
        ok: true,
        result: {
          message_id: msgId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(p.chat_id ?? -1001), type: "supergroup" },
          text: String(p.text ?? p.markdown ?? ""),
        },
      } as never;
    }
    return { ok: true, result: true } as never;
  });

  return {
    bot,
    store,
    settingsStore,
    reminderStore,
    mcpStore,
    karmaStore,
    prefixGuard,
    replyRequests,
    summaryRequests,
  };
}

function makeTextUpdate(params: {
  updateId: number;
  messageId: number;
  text: string;
  date?: number;
  chatId?: number;
  from?: { id: number; first_name: string };
  mentionBot?: boolean;
  entities?: MessageEntity[];
  replyToMessage?: Omit<
    NonNullable<NonNullable<Update["message"]>["reply_to_message"]>,
    "reply_to_message"
  >;
}): Update {
  const entities =
    params.entities ??
    (params.mentionBot
      ? [
          {
            type: "mention" as const,
            offset: params.text.indexOf("@vesper_agent_bot"),
            length: "@vesper_agent_bot".length,
          },
        ]
      : undefined);

  return {
    update_id: params.updateId,
    message: {
      message_id: params.messageId,
      date: params.date ?? 1_750_000_000 + params.updateId,
      chat: {
        id: params.chatId ?? -1001,
        type: "supergroup",
        title: "Contract Group",
      },
      from: {
        id: params.from?.id ?? 101,
        is_bot: false,
        first_name: params.from?.first_name ?? "Alice",
      },
      text: params.text,
      ...(entities ? { entities } : {}),
      ...(params.replyToMessage
        ? {
            reply_to_message: params.replyToMessage as NonNullable<
              NonNullable<Update["message"]>["reply_to_message"]
            >,
          }
        : {}),
    },
  };
}

function makePhotoUpdate(params: {
  updateId: number;
  messageId: number;
  fileId: string;
  fileUniqueId: string;
  caption?: string;
  date?: number;
  from?: { id: number; first_name: string };
  mentionBot?: boolean;
  edited?: boolean;
  editDate?: number;
}): Update {
  const captionEntities =
    params.mentionBot && params.caption
      ? [
          {
            type: "mention" as const,
            offset: params.caption.indexOf("@vesper_agent_bot"),
            length: "@vesper_agent_bot".length,
          },
        ]
      : undefined;

  const baseMsg = {
    message_id: params.messageId,
    date: params.date ?? 1_750_000_000 + params.updateId,
    chat: {
      id: -1001,
      type: "supergroup" as const,
      title: "Contract Group",
    },
    from: {
      id: params.from?.id ?? 101,
      is_bot: false,
      first_name: params.from?.first_name ?? "Alice",
    },
    photo: [
      {
        file_id: params.fileId,
        file_unique_id: params.fileUniqueId,
        width: 400,
        height: 300,
      },
    ],
    ...(params.caption !== undefined ? { caption: params.caption } : {}),
    ...(captionEntities ? { caption_entities: captionEntities } : {}),
  };

  return params.edited
    ? {
        update_id: params.updateId,
        edited_message: {
          ...baseMsg,
          edit_date: params.editDate ?? 1_750_000_000 + params.updateId + 5,
        },
      }
    : { update_id: params.updateId, message: baseMsg };
}

function makeVoiceUpdate(params: {
  updateId: number;
  messageId: number;
  fileId: string;
  fileUniqueId: string;
  duration: number;
  date?: number;
  from?: { id: number; first_name: string };
  caption?: string;
  mentionBot?: boolean;
  edited?: boolean;
  editDate?: number;
}): Update {
  const captionEntities =
    params.mentionBot && params.caption
      ? [
          {
            type: "mention" as const,
            offset: params.caption.indexOf("@vesper_agent_bot"),
            length: "@vesper_agent_bot".length,
          },
        ]
      : undefined;

  const baseMsg = {
    message_id: params.messageId,
    date: params.date ?? 1_750_000_000 + params.updateId,
    chat: {
      id: -1001,
      type: "supergroup" as const,
      title: "Contract Group",
    },
    from: {
      id: params.from?.id ?? 101,
      is_bot: false,
      first_name: params.from?.first_name ?? "Alice",
    },
    voice: {
      file_id: params.fileId,
      file_unique_id: params.fileUniqueId,
      duration: params.duration,
      mime_type: "audio/ogg",
      file_size: 4096,
    },
    ...(params.caption !== undefined ? { caption: params.caption } : {}),
    ...(captionEntities ? { caption_entities: captionEntities } : {}),
  };

  return params.edited
    ? {
        update_id: params.updateId,
        edited_message: {
          ...baseMsg,
          edit_date: params.editDate ?? 1_750_000_000 + params.updateId + 5,
        },
      }
    : { update_id: params.updateId, message: baseMsg };
}

const stubDownloadImage: ImageDownloader = async (attachment) => ({
  ok: true,
  dataUrl: `data:image/jpeg;base64,${attachment.fileUniqueId}`,
  mimeType: "image/jpeg",
  byteLength: 100,
});

const stubDownloadAudio: AudioDownloader = async (voice) => ({
  ok: true,
  bytes: new Uint8Array([1, 2, 3]),
  format: "ogg",
  mimeType: "audio/ogg",
  fileName: `${voice.fileUniqueId}.ogg`,
  byteLength: 3,
});

describe("end-to-end prompt prefix stability contract", () => {
  test("1. preserves strict append-only prefix across passive chat and triggered replies, and resets cleanly on /clear and compaction", async () => {
    const harness = setupContractHarness({
      storeOptions: {
        maxContextChars: 420,
        retainContextChars: 140,
        maxSummaryChars: 120,
      },
    });

    try {
      // Epoch 1: 3 consecutive turns with interleaved passive chat
      await harness.bot.handleUpdate(
        makeTextUpdate({ updateId: 1, messageId: 1, text: "Passive 1" }),
      );
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 2,
          messageId: 2,
          text: "@vesper_agent_bot turn 1",
          mentionBot: true,
        }),
      );

      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 3,
          messageId: 3,
          from: { id: 102, first_name: "Bob" },
          text: "Passive 2",
        }),
      );
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 4,
          messageId: 4,
          text: "@vesper_agent_bot turn 2",
          mentionBot: true,
        }),
      );

      await harness.bot.handleUpdate(
        makeTextUpdate({ updateId: 5, messageId: 5, text: "Passive 3" }),
      );
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 6,
          messageId: 6,
          text: "@vesper_agent_bot turn 3",
          mentionBot: true,
        }),
      );

      expect(harness.replyRequests).toHaveLength(3);
      expect(
        harness.replyRequests.every((r) => r.promptCacheKey === "tg:-1001:e1"),
      ).toBe(true);

      // Legitimate epoch reset #1: clearThread
      const cleared = harness.store.clearThread("-1001");
      expect(cleared.cleared).toBe(true);
      expect(cleared.epoch).toBe(2);

      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 8,
          messageId: 8,
          text: "@vesper_agent_bot fresh after clear",
          mentionBot: true,
        }),
      );
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 9,
          messageId: 9,
          text: "@vesper_agent_bot second after clear",
          mentionBot: true,
        }),
      );

      expect(harness.replyRequests[3]?.promptCacheKey).toBe("tg:-1001:e2");
      expect(harness.replyRequests[4]?.promptCacheKey).toBe("tg:-1001:e2");

      // Legitimate epoch reset #2: emergency sync compaction (>200% of maxContextChars)
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 10,
          messageId: 10,
          text: `Long passive context ${"x".repeat(860)}`,
        }),
      );
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 11,
          messageId: 11,
          text: "@vesper_agent_bot trigger compaction",
          mentionBot: true,
        }),
      );
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 12,
          messageId: 12,
          text: "@vesper_agent_bot turn after compaction",
          mentionBot: true,
        }),
      );

      expect(harness.summaryRequests.length).toBeGreaterThanOrEqual(1);
      expect(harness.replyRequests[5]?.promptCacheKey).toBe("tg:-1001:e3");
      expect(harness.replyRequests[6]?.promptCacheKey).toBe("tg:-1001:e3");

      assertStrictPrefixStability(harness.replyRequests, {
        expectExactTailPreserved: () => true,
      });
    } finally {
      harness.store.close();
    }
  });

  test("2. preserves prefix under image cap pressure, reply-pinning an older omitted photo, and transient download recovery", async () => {
    let failPTransientOnce = true;
    const downloadImage: ImageDownloader = async (attachment) => {
      if (attachment.fileUniqueId === "u-trans" && failPTransientOnce) {
        failPTransientOnce = false;
        return { ok: false, kind: "transient", reason: "temporary timeout" };
      }
      return {
        ok: true,
        dataUrl: `data:image/jpeg;base64,${attachment.fileUniqueId}`,
        mimeType: "image/jpeg",
        byteLength: 100,
      };
    };

    const harness = setupContractHarness({
      botOptions: {
        downloadImage,
      },
    });
    harness.settingsStore.update({ maxImagesPerRequest: 2 });

    try {
      // Turn 1 (maxImagesPerRequest=2, prefix-first selection after pinned trigger):
      // - u-keep (pinned trigger) consumes slot 1
      // - u-trans (first passive) fails transiently -> [image unavailable: ...]
      // - u-mid (second passive) succeeds and consumes slot 2
      // - u-omitted (third passive) hits cap -> [image omitted]
      await harness.bot.handleUpdate(
        makePhotoUpdate({
          updateId: 1,
          messageId: 10,
          fileId: "f-trans",
          fileUniqueId: "u-trans",
          caption: "Flaky photo",
        }),
      );
      await harness.bot.handleUpdate(
        makePhotoUpdate({
          updateId: 2,
          messageId: 11,
          fileId: "f-mid",
          fileUniqueId: "u-mid",
          caption: "Middle photo",
        }),
      );
      await harness.bot.handleUpdate(
        makePhotoUpdate({
          updateId: 3,
          messageId: 12,
          fileId: "f-omitted",
          fileUniqueId: "u-omitted",
          caption: "Omitted photo",
        }),
      );
      await harness.bot.handleUpdate(
        makePhotoUpdate({
          updateId: 4,
          messageId: 13,
          fileId: "f-keep",
          fileUniqueId: "u-keep",
          caption: "@vesper_agent_bot check photos",
          mentionBot: true,
        }),
      );

      // Turn 2: reply-pin omitted u-omitted -> u-omitted appears at Turn 2 tail while Turn 1 input[0] stays identical
      // (u-trans also stays unavailable in Turn 1 even though downloader now succeeds!)
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 5,
          messageId: 14,
          text: "@vesper_agent_bot what was in that omitted photo?",
          mentionBot: true,
          replyToMessage: {
            message_id: 12,
            date: 1_750_000_003,
            chat: { id: -1001, type: "supergroup", title: "Contract Group" },
            from: { id: 101, is_bot: false, first_name: "Alice" },
            photo: [
              {
                file_id: "f-omitted",
                file_unique_id: "u-omitted",
                width: 400,
                height: 300,
              },
            ],
            caption: "Omitted photo",
          },
        }),
      );

      // Turn 3: follow-up turn verifies both Turn 1 and Turn 2 remain byte-for-byte identical
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 6,
          messageId: 15,
          text: "@vesper_agent_bot thanks, one more question",
          mentionBot: true,
        }),
      );

      expect(harness.replyRequests).toHaveLength(3);
      assertStrictPrefixStability(harness.replyRequests, {
        expectExactTailPreserved: () => true,
      });

      const turn1Str = JSON.stringify(harness.replyRequests[0]!.input[0]);
      const turn2TailStr = JSON.stringify(harness.replyRequests[1]!.input[2]);
      expect(turn1Str).not.toContain("data:image/jpeg;base64,u-omitted");
      expect(turn1Str).not.toContain("data:image/jpeg;base64,u-trans");
      expect(turn1Str).toContain("[image unavailable: temporary timeout]");
      expect(turn1Str).toContain("[image omitted]");
      expect(turn1Str).toContain("data:image/jpeg;base64,u-mid");
      expect(turn1Str).toContain("data:image/jpeg;base64,u-keep");
      expect(turn2TailStr).toContain("data:image/jpeg;base64,u-omitted");
    } finally {
      harness.store.close();
    }
  });

  test("3. preserves prior turns on post-turn text, caption, media replacement, media removal, and voice replacement edits, and drops superseded media after compaction", async () => {
    const audioTranscriber: AudioTranscriber = {
      transcribe: async (req: AudioTranscriptionRequest) => ({
        text: `transcript:${req.fileName}`,
      }),
    };

    const harness = setupContractHarness({
      storeOptions: {
        maxContextChars: 1200,
        retainContextChars: 400,
        maxSummaryChars: 200,
      },
      botOptions: {
        downloadImage: stubDownloadImage,
        downloadAudio: stubDownloadAudio,
        audioTranscriber,
        maxImagesPerRequest: 6,
      },
    });

    try {
      const baseDate = 1_750_000_000;

      // Turn 1: original photo (msg 20), voice (msg 21), and text trigger (msg 22)
      await harness.bot.handleUpdate(
        makePhotoUpdate({
          updateId: 1,
          messageId: 20,
          fileId: "p-v1",
          fileUniqueId: "up-v1",
          caption: "Photo v1",
          date: baseDate + 1,
        }),
      );
      await harness.bot.handleUpdate(
        makeVoiceUpdate({
          updateId: 2,
          messageId: 21,
          fileId: "v-1",
          fileUniqueId: "uv-1",
          duration: 8,
          date: baseDate + 2,
        }),
      );
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 3,
          messageId: 22,
          text: "@vesper_agent_bot initial check",
          mentionBot: true,
          date: baseDate + 3,
        }),
      );

      // Post-Turn-1 edits: text edit, caption-only edit, media replacement (p-v1 -> p-v2), voice replacement (v1 -> v2)
      await harness.bot.handleUpdate({
        update_id: 4,
        edited_message: {
          message_id: 22,
          date: baseDate + 3,
          edit_date: baseDate + 10,
          chat: { id: -1001, type: "supergroup", title: "Contract Group" },
          from: { id: 101, is_bot: false, first_name: "Alice" },
          text: "@vesper_agent_bot initial check (clarified)",
        },
      });
      await harness.bot.handleUpdate(
        makePhotoUpdate({
          updateId: 5,
          messageId: 20,
          fileId: "p-v1-ref",
          fileUniqueId: "up-v1",
          caption: "Photo v1 caption edited",
          date: baseDate + 1,
          edited: true,
          editDate: baseDate + 11,
        }),
      );
      await harness.bot.handleUpdate(
        makePhotoUpdate({
          updateId: 6,
          messageId: 20,
          fileId: "p-v2",
          fileUniqueId: "up-v2",
          caption: "Photo v2 replaced",
          date: baseDate + 1,
          edited: true,
          editDate: baseDate + 12,
        }),
      );
      await harness.bot.handleUpdate(
        makeVoiceUpdate({
          updateId: 7,
          messageId: 21,
          fileId: "v-2",
          fileUniqueId: "uv-2",
          duration: 11,
          date: baseDate + 2,
          edited: true,
          editDate: baseDate + 13,
        }),
      );

      // Turn 2
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 8,
          messageId: 23,
          text: "@vesper_agent_bot review edits",
          mentionBot: true,
          date: baseDate + 20,
        }),
      );

      // Post-Turn-2 media removal edit on msg 20 (p-v2 -> text-only)
      await harness.bot.handleUpdate({
        update_id: 9,
        edited_message: {
          message_id: 20,
          date: baseDate + 1,
          edit_date: baseDate + 25,
          chat: { id: -1001, type: "supergroup", title: "Contract Group" },
          from: { id: 101, is_bot: false, first_name: "Alice" },
          text: "Photo removed, text only now",
        },
      });

      // Turn 3
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 10,
          messageId: 24,
          text: "@vesper_agent_bot confirm final state",
          mentionBot: true,
          date: baseDate + 30,
        }),
      );

      expect(harness.replyRequests).toHaveLength(3);
      assertStrictPrefixStability(harness.replyRequests, {
        expectExactTailPreserved: () => true,
      });

      const turn1Msg0 = JSON.stringify(harness.replyRequests[0]!.input[0]);
      const turn2Tail = JSON.stringify(harness.replyRequests[1]!.input[2]);
      const turn3Tail = JSON.stringify(harness.replyRequests[2]!.input[4]);
      expect(turn1Msg0).toContain("data:image/jpeg;base64,up-v1");
      expect(turn1Msg0).toContain("transcript:uv-1.ogg");
      expect(turn2Tail).toContain("data:image/jpeg;base64,up-v2");
      expect(turn2Tail).toContain("transcript:uv-2.ogg");
      expect(turn2Tail).toContain("initial check (clarified)");
      expect(turn3Tail).toContain("Photo removed, text only now");

      // After compaction bumps epoch to e2, old superseded media (up-v1, up-v2, uv-1) are no longer preserved
      const commit = harness.store.commitCompaction({
        threadKey: "-1001",
        expectedEpoch: 1,
        expectedStartSeq: 1,
        nextStartSeq: 1,
        supersedeIds: [],
        insertSummaries: [],
      });
      expect(commit.committed).toBe(true);
      expect(commit.epoch).toBe(2);

      const postCompactionSnapshot = harness.store.getPromptSnapshot("-1001");
      const postCompactionImages = postCompactionSnapshot.messages.flatMap(
        (m) =>
          (m.parts ?? [])
            .filter((p) => p.type === "image")
            .map((p) => p.attachment.fileUniqueId),
      );
      const postCompactionText = postCompactionSnapshot.messages
        .map((m) => m.content)
        .join("\n");
      expect(postCompactionImages).toEqual([]);
      expect(postCompactionText).not.toContain("transcript:uv-1.ogg");
      expect(postCompactionText).toContain("transcript:uv-2.ogg");
    } finally {
      harness.store.close();
    }
  });

  test("4a. preserves prefix when older skipped passive voice is lazily transcribed on reply in a later turn", async () => {
    const audioTranscriber: AudioTranscriber = {
      transcribe: async (req: AudioTranscriptionRequest) => ({
        text: `spoken:${req.fileName}`,
      }),
    };

    const harness = setupContractHarness({
      botOptions: {
        downloadAudio: stubDownloadAudio,
        audioTranscriber,
        maxAudioPerTrigger: 1,
      },
    });

    try {
      const baseDate = 1_750_000_000;

      // Turn 1: passive older voice (skipped because maxAudioPerTrigger=1 goes to P1 trigger voice)
      await harness.bot.handleUpdate(
        makeVoiceUpdate({
          updateId: 1,
          messageId: 30,
          fileId: "v-old",
          fileUniqueId: "uv-old",
          duration: 12,
          date: baseDate + 1,
        }),
      );
      await harness.bot.handleUpdate(
        makeVoiceUpdate({
          updateId: 2,
          messageId: 31,
          fileId: "v-trig",
          fileUniqueId: "uv-trig",
          duration: 7,
          date: baseDate + 2,
          from: { id: 102, first_name: "Bob" },
          caption: "@vesper_agent_bot listen to this",
          mentionBot: true,
        }),
      );

      // Turn 2: Carol replies to Alice's skipped older voice (msg 30) -> transcribed lazily and delivered at tail
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 3,
          messageId: 32,
          date: baseDate + 10,
          from: { id: 103, first_name: "Carol" },
          text: "@vesper_agent_bot summarize what Alice said",
          mentionBot: true,
          replyToMessage: {
            message_id: 30,
            date: baseDate + 1,
            chat: { id: -1001, type: "supergroup", title: "Contract Group" },
            from: { id: 101, is_bot: false, first_name: "Alice" },
            voice: {
              file_id: "v-old",
              file_unique_id: "uv-old",
              duration: 12,
              mime_type: "audio/ogg",
              file_size: 4096,
            },
          },
        }),
      );

      // Turn 3: follow-up turn
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 4,
          messageId: 33,
          date: baseDate + 20,
          text: "@vesper_agent_bot follow up",
          mentionBot: true,
        }),
      );

      expect(harness.replyRequests).toHaveLength(3);
      assertStrictPrefixStability(harness.replyRequests, {
        expectExactTailPreserved: () => true,
      });

      const turn1Text = String(harness.replyRequests[0]!.input[0]!.content);
      const turn2TailText = String(harness.replyRequests[1]!.input[2]!.content);
      expect(turn1Text).toContain("[voice 0:12]");
      expect(turn1Text).not.toContain("spoken:uv-old.ogg");
      expect(turn1Text).toContain("[voice 0:07]: spoken:uv-trig.ogg");
      expect(turn2TailText).toContain(
        "[replied voice 0:12]: spoken:uv-old.ogg",
      );
    } finally {
      harness.store.close();
    }
  });

  test("4b. preserves prefix when older voice fails transiently on Turn 1 and succeeds via passive retry on Turn 2", async () => {
    let failOnce = true;
    const audioTranscriber: AudioTranscriber = {
      transcribe: async (req: AudioTranscriptionRequest) => {
        if (req.fileName === "uv-flaky.ogg" && failOnce) {
          failOnce = false;
          throw new AudioTranscriptionError("503 unavailable", "transient");
        }
        return { text: "recovered voice note" };
      },
    };

    const harness = setupContractHarness({
      botOptions: {
        downloadAudio: stubDownloadAudio,
        audioTranscriber,
      },
    });

    try {
      const baseDate = 1_750_000_000;

      // Turn 1: voice fails transiently -> rendered as [voice 0:09 (transcription unavailable)]
      await harness.bot.handleUpdate(
        makeVoiceUpdate({
          updateId: 1,
          messageId: 40,
          fileId: "v-flaky",
          fileUniqueId: "uv-flaky",
          duration: 9,
          date: baseDate + 1,
          caption: "@vesper_agent_bot",
          mentionBot: true,
        }),
      );

      // Turn 2: Bob mentions bot -> P3 passive retry succeeds -> Turn 1 stays frozen, Turn 2 gets [earlier voice 0:09] at tail
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 2,
          messageId: 41,
          date: baseDate + 5,
          from: { id: 102, first_name: "Bob" },
          text: "@vesper_agent_bot any luck?",
          mentionBot: true,
        }),
      );

      // Turn 3: follow-up verifies Turn 1 and Turn 2 remain byte-for-byte identical
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 3,
          messageId: 42,
          date: baseDate + 10,
          text: "@vesper_agent_bot got it",
          mentionBot: true,
        }),
      );

      expect(harness.replyRequests).toHaveLength(3);
      assertStrictPrefixStability(harness.replyRequests, {
        expectExactTailPreserved: () => true,
      });

      const turn1Text = String(harness.replyRequests[0]!.input[0]!.content);
      const turn2TailText = String(harness.replyRequests[1]!.input[2]!.content);
      expect(turn1Text).toContain("[voice 0:09 (transcription unavailable)]");
      expect(turn1Text).not.toContain("recovered voice note");
      expect(turn2TailText).toContain(
        "[earlier voice 0:09]: recovered voice note",
      );
    } finally {
      harness.store.close();
    }
  });

  test("5. preserves prefix stability across warnOnce, coolTone, and normal karma tone turns with tail-only guidance", async () => {
    let nowMs = Date.UTC(2026, 4, 1, 12, 0, 0);
    const store = new ChatThreadStore(":memory:");
    const settingsStore = new RuntimeSettingsStore(store.getDatabase(), {
      model: DEFAULT_MODEL,
    });
    const karmaStore = new KarmaStore(store.getDatabase(), () => nowMs);
    const prefixGuard = new PromptPrefixGuard({ mode: "throw" });
    const replyRequests: ModelCallRequest[] = [];

    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        prefixGuard,
      },
      {
        callModel: (request) => {
          replyRequests.push(request);
          return {
            getText: async () => `Karma reply ${replyRequests.length}`,
          };
        },
      },
    );

    const bot = createBot(
      "test-token",
      agent,
      store,
      { botInfo: BOT_INFO },
      {
        settingsStore,
        karmaStore,
        karmaNowMs: () => nowMs,
        prefixGuard,
      },
    );
    let nextId = 950;
    bot.api.config.use(async (_prev, method, payload) => {
      const p = payload as Record<string, unknown>;
      if (method === "sendChatAction") {
        return { ok: true, result: true } as never;
      }
      return {
        ok: true,
        result: {
          message_id: nextId++,
          date: Math.floor(nowMs / 1000),
          chat: { id: Number(p.chat_id ?? -1001), type: "supergroup" },
          text: String(p.text ?? p.markdown ?? ""),
        },
      } as never;
    });

    try {
      // Seed Alice into warning zone (score 30: <= 35 warning threshold, > 15 cooldown threshold)
      karmaStore.adjustUser(
        {
          userId: 101,
          score: 30,
          senderName: "Alice",
          note: "Seed warning zone",
        },
        DEFAULT_KARMA_POLICY,
        nowMs,
      );

      // Turn 1: warnOnce guidance on tail
      await bot.handleUpdate(
        makeTextUpdate({
          updateId: 1,
          messageId: 50,
          text: "@vesper_agent_bot first hostile ping",
          mentionBot: true,
        }),
      );

      // Turn 2: coolTone guidance (already warned) on tail
      nowMs += 60_000;
      await bot.handleUpdate(
        makeTextUpdate({
          updateId: 2,
          messageId: 51,
          text: "@vesper_agent_bot second ping",
          mentionBot: true,
        }),
      );

      // Turn 3: recovered back to normal (no guidance)
      nowMs += 10 * 24 * 60 * 60 * 1_000;
      await bot.handleUpdate(
        makeTextUpdate({
          updateId: 3,
          messageId: 52,
          text: "@vesper_agent_bot calm follow-up",
          mentionBot: true,
        }),
      );

      // Turn 4: normal follow-up verifies Turn 2's stripped coolTone message (indices 2..3)
      // stays byte-for-byte identical inside messages[0..prevLen-2]
      nowMs += 60_000;
      await bot.handleUpdate(
        makeTextUpdate({
          updateId: 4,
          messageId: 53,
          text: "@vesper_agent_bot second calm follow-up",
          mentionBot: true,
        }),
      );

      expect(replyRequests).toHaveLength(4);
      assertStrictPrefixStability(replyRequests, {
        expectExactTailPreserved: (prevIndex) => prevIndex === 2,
      });

      const req1 = replyRequests[0]!;
      const req2 = replyRequests[1]!;
      const req3 = replyRequests[2]!;
      const req4 = replyRequests[3]!;

      // Turn 1 tail has warnOnce guidance
      expect(String(req1.input[0]!.content)).toContain(
        "if this hostile attitude continues",
      );
      // Turn 2: prior Turn 1 message has NO guidance, tail has coolTone guidance
      expect(String(req2.input[0]!.content)).not.toContain(
        "[Internal guidance",
      );
      expect(String(req2.input[2]!.content)).toContain(
        "cool, reserved, matter-of-fact tone without lecturing",
      );
      // Turn 3: prior messages have NO guidance, tail has NO guidance, and input[0..1] match Turn 2 byte-for-byte
      expect(String(req3.input[0]!.content)).not.toContain(
        "[Internal guidance",
      );
      expect(String(req3.input[2]!.content)).not.toContain(
        "[Internal guidance",
      );
      expect(String(req3.input[4]!.content)).not.toContain(
        "[Internal guidance",
      );
      // Turn 4: Turn 2's stripped coolTone turn (indices 2..3) and Turn 3's turn (indices 4..5) are frozen identically
      expect(String(req4.input[2]!.content)).not.toContain(
        "[Internal guidance",
      );
      expect(serializeInputMessageForHash(req4.input[2]!)).toBe(
        serializeInputMessageForHash(req3.input[2]!),
      );
      expect(serializeInputMessageForHash(req4.input[3]!)).toBe(
        serializeInputMessageForHash(req3.input[3]!),
      );
    } finally {
      store.close();
    }
  });

  test("6. keeps instructions and serialized tools byte-for-byte identical across turns with web search, URL fetch, reminders, and MCP servers despite clock advance and permuted configs/schemas", async () => {
    let clockMs = Date.UTC(2026, 4, 1, 10, 0, 0);
    const harness = setupContractHarness({
      enableTools: true,
      nowMs: () => clockMs,
    });

    try {
      harness.settingsStore.update({
        toolsEnabled: true,
        toolWebSearchEnabled: true,
        toolUrlFetchEnabled: true,
        toolUrlFetchAllowedDomains: ["docs.example.org", "api.example.com"],
        toolUrlFetchBlockedDomains: ["spam.test", "ads.test"],
        toolRemindersEnabled: true,
      });

      const serverB = harness.mcpStore.create({
        name: "Server B",
        url: "https://mcp-b.example.com/rpc",
        enabled: true,
      });
      const serverA = harness.mcpStore.create({
        name: "Server A",
        url: "https://mcp-a.example.com/rpc",
        enabled: true,
      });

      harness.mcpStore.recordDiscoveryResult(serverB.id, {
        ok: true,
        tools: [
          {
            name: "zeta",
            description: "Zeta tool",
            inputSchema: {
              type: "object",
              required: ["id"],
              properties: {
                z_field: { type: "number", minimum: 1 },
                a_field: { type: "string", minLength: 1 },
              },
            },
          },
          {
            name: "alpha",
            description: "Alpha tool",
            inputSchema: {
              type: "object",
              properties: { q: { type: "string" } },
            },
          },
        ],
      });
      harness.mcpStore.recordDiscoveryResult(serverA.id, {
        ok: true,
        tools: [
          {
            name: "search",
            description: "Search A",
            inputSchema: {
              type: "object",
              properties: {
                term: { type: "string" },
                limit: { type: "number" },
              },
            },
          },
        ],
      });

      // Turn 1
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 1,
          messageId: 60,
          text: "@vesper_agent_bot check tools turn 1",
          mentionBot: true,
        }),
      );

      // Advance clock, permute domain lists, reverse MCP tool arrays, and permute schema keys before Turn 2
      clockMs += 3 * 60 * 60 * 1_000 + 17_000;
      harness.settingsStore.update({
        toolUrlFetchAllowedDomains: ["API.EXAMPLE.COM", "docs.example.org"],
        toolUrlFetchBlockedDomains: ["ads.test", "SPAM.TEST"],
      });
      harness.mcpStore.recordDiscoveryResult(serverB.id, {
        ok: true,
        tools: [
          {
            name: "alpha",
            description: "Alpha tool",
            inputSchema: {
              properties: { q: { type: "string" } },
              type: "object",
            },
          },
          {
            name: "zeta",
            description: "Zeta tool",
            inputSchema: {
              properties: {
                a_field: { minLength: 1, type: "string" },
                z_field: { minimum: 1, type: "number" },
              },
              required: ["id"],
              type: "object",
            },
          },
        ],
      });
      harness.mcpStore.recordDiscoveryResult(serverA.id, {
        ok: true,
        tools: [
          {
            name: "search",
            description: "Search A",
            inputSchema: {
              properties: {
                limit: { type: "number" },
                term: { type: "string" },
              },
              type: "object",
            },
          },
        ],
      });

      // Turn 2
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 2,
          messageId: 61,
          text: "@vesper_agent_bot check tools turn 2",
          mentionBot: true,
        }),
      );

      // Advance clock another day before Turn 3
      clockMs += 24 * 60 * 60 * 1_000;
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 3,
          messageId: 62,
          text: "@vesper_agent_bot check tools turn 3",
          mentionBot: true,
        }),
      );

      expect(harness.replyRequests).toHaveLength(3);
      assertStrictPrefixStability(harness.replyRequests, {
        expectExactTailPreserved: () => true,
      });

      // Verify all tool families were actually present on every turn
      const serializedTools = serializeToolsForHash(
        harness.replyRequests[0]!.tools,
      );
      const searchToolName = `mcp__${serverA.id}__search`;
      const alphaToolName = `mcp__${serverB.id}__alpha`;
      const zetaToolName = `mcp__${serverB.id}__zeta`;
      expect(serializedTools).toContain("openrouter:web_search");
      expect(serializedTools).toContain("openrouter:web_fetch");
      expect(serializedTools).toContain("schedule_reminder");
      expect(serializedTools).toContain(searchToolName);
      expect(serializedTools).toContain(alphaToolName);
      expect(serializedTools).toContain(zetaToolName);
      // Server A precedes Server B, and alpha precedes zeta
      expect(serializedTools.indexOf(searchToolName)).toBeLessThan(
        serializedTools.indexOf(alphaToolName),
      );
      expect(serializedTools.indexOf(alphaToolName)).toBeLessThan(
        serializedTools.indexOf(zetaToolName),
      );
    } finally {
      harness.store.close();
    }
  });

  test("7. rolls back PromptPrefixGuard baseline when Telegram delivery fails before assistant persistence", async () => {
    const store = new ChatThreadStore(":memory:");
    const prefixGuard = new PromptPrefixGuard({ mode: "throw" });
    const replyRequests: ModelCallRequest[] = [];
    let failNextSend = false;

    const agent = createAgent(
      {
        apiKey: "test-key",
        model: DEFAULT_MODEL,
        prefixGuard,
      },
      {
        callModel: (request) => {
          replyRequests.push(request);
          return {
            getText: async () => `Reply ${replyRequests.length}`,
          };
        },
      },
    );

    const bot = createBot(
      "test-token",
      agent,
      store,
      { botInfo: BOT_INFO },
      { prefixGuard },
    );
    let nextId = 900;
    bot.api.config.use(async (_prev, method, payload) => {
      const p = payload as Record<string, unknown>;
      if (method === "sendChatAction") {
        return { ok: true, result: true } as never;
      }
      if (
        (method === "sendRichMessage" || method === "sendMessage") &&
        failNextSend
      ) {
        failNextSend = false;
        throw new Error("Telegram network failure");
      }
      return {
        ok: true,
        result: {
          message_id: nextId++,
          date: 1_750_000_000,
          chat: { id: Number(p.chat_id ?? -1001), type: "supergroup" },
          text: String(p.text ?? p.markdown ?? ""),
        },
      } as never;
    });

    try {
      // Turn 1 succeeds and commits prefix baseline
      await bot.handleUpdate(
        makeTextUpdate({
          updateId: 1,
          messageId: 70,
          text: "@vesper_agent_bot turn 1",
          mentionBot: true,
        }),
      );
      expect(prefixGuard.snapshotThread("-1001")?.messageHashes).toHaveLength(
        1,
      );

      // Turn 2: agent succeeds (commits guard) then Telegram send throws before assistant persistence
      failNextSend = true;
      await expect(
        bot.handleUpdate(
          makeTextUpdate({
            updateId: 2,
            messageId: 71,
            text: "@vesper_agent_bot turn 2 fails delivery",
            mentionBot: true,
          }),
        ),
      ).rejects.toThrow("Telegram network failure");

      // Rollback must restore Turn 1 baseline (length 1), not Turn 2 (length 3)
      expect(prefixGuard.snapshotThread("-1001")?.messageHashes).toHaveLength(
        1,
      );

      // Turn 3 succeeds cleanly without false-positive prefix mutation error
      await bot.handleUpdate(
        makeTextUpdate({
          updateId: 3,
          messageId: 72,
          text: "@vesper_agent_bot turn 3 recovers cleanly",
          mentionBot: true,
        }),
      );

      expect(replyRequests).toHaveLength(3);
      expect(prefixGuard.snapshotThread("-1001")?.messageHashes).toHaveLength(
        3,
      );
    } finally {
      store.close();
    }
  });

  test("8. fails fast through bot.handleUpdate when a mid-epoch prefix mutation occurs in strict mode without calling model or sending ERROR_MESSAGE", async () => {
    const harness = setupContractHarness();
    const sentMethods: string[] = [];
    harness.bot.api.config.use(async (prev, method, payload, signal) => {
      if (method === "sendRichMessage" || method === "sendMessage") {
        sentMethods.push(method);
      }
      return await prev(method, payload, signal);
    });

    try {
      // Turn 1 establishes the epoch-1 baseline
      await harness.bot.handleUpdate(
        makeTextUpdate({
          updateId: 1,
          messageId: 80,
          text: "@vesper_agent_bot turn 1",
          mentionBot: true,
        }),
      );
      expect(harness.replyRequests).toHaveLength(1);
      expect(sentMethods).toHaveLength(1);
      const baselineAfterTurn1 = harness.prefixGuard.snapshotThread("-1001");
      expect(baselineAfterTurn1?.messageHashes).toHaveLength(1);

      // Mutate instructions mid-epoch
      harness.settingsStore.update({
        customInstructions: "Speak like a pirate.",
      });

      // Turn 2 must fail fast with PromptPrefixMutationError (unwrapped or inside grammY BotError)
      let caughtError: unknown;
      try {
        await harness.bot.handleUpdate(
          makeTextUpdate({
            updateId: 2,
            messageId: 81,
            text: "@vesper_agent_bot turn 2 mutated",
            mentionBot: true,
          }),
        );
      } catch (error) {
        caughtError = error;
      }

      const mutationError =
        caughtError instanceof BotError ? caughtError.error : caughtError;
      expect(mutationError).toBeInstanceOf(PromptPrefixMutationError);
      expect(
        (mutationError as PromptPrefixMutationError).violations.map(
          (v) => v.section,
        ),
      ).toEqual(["instructions"]);

      // Zero OpenRouter calls for the mutated turn, no fallback ERROR_MESSAGE sent, baseline intact
      expect(harness.replyRequests).toHaveLength(1);
      expect(sentMethods).toHaveLength(1);
      expect(harness.prefixGuard.snapshotThread("-1001")).toEqual(
        baselineAfterTurn1,
      );
    } finally {
      harness.store.close();
    }
  });
});
