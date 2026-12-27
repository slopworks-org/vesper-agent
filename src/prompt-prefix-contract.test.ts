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
import { createToolRegistry } from "./tools/registry.ts";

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

const GROUP_CHAT = {
  id: -1001,
  type: "supergroup" as const,
  title: "Contract Group",
};
const ALICE = { id: 101, first_name: "Alice" };
const BOB = { id: 102, first_name: "Bob" };
const CAROL = { id: 103, first_name: "Carol" };
const BASE_DATE = 1_750_000_000;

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

function mentionEntities(text: string): MessageEntity[] {
  return [
    {
      type: "mention",
      offset: text.indexOf("@vesper_agent_bot"),
      length: "@vesper_agent_bot".length,
    },
  ];
}

function baseSender(from = ALICE) {
  return { id: from.id, is_bot: false as const, first_name: from.first_name };
}

type ReplyToMsg = Omit<
  NonNullable<NonNullable<Update["message"]>["reply_to_message"]>,
  "reply_to_message"
>;

interface ContractHarnessOptions {
  storeOptions?: ChatThreadStoreOptions | undefined;
  botOptions?: Partial<CreateBotOptions> | undefined;
  enableTools?: boolean | undefined;
  enableKarma?: boolean | undefined;
  nowMs?: (() => number) | undefined;
  replyText?:
    ((request: ModelCallRequest, turnIndex: number) => string) | undefined;
  summaryText?: ((request: ModelCallRequest) => string) | undefined;
  onSend?:
    ((method: string, payload: Record<string, unknown>) => void) | undefined;
}

function setupContractHarness(options: ContractHarnessOptions = {}) {
  const store = new ChatThreadStore(":memory:", options.storeOptions);
  const settingsStore = new RuntimeSettingsStore(store.getDatabase(), {
    model: DEFAULT_MODEL,
    toolsEnabled: options.enableTools ?? false,
  });
  const reminderStore = new ReminderStore(store.getDatabase());
  const mcpStore = new McpServerStore(store.getDatabase());
  const karmaStore = new KarmaStore(store.getDatabase(), options.nowMs);
  const prefixGuard = new PromptPrefixGuard({ mode: "throw" });

  const toolRegistry = options.enableTools
    ? createToolRegistry({
        getPolicy: () => settingsStore.get(),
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
        const { model, customInstructions } = settingsStore.get();
        return { model, customInstructions };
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
      ...(options.enableKarma ? { karmaStore, karmaNowMs: options.nowMs } : {}),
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
      options.onSend?.(method, p);
      return {
        ok: true,
        result: {
          message_id: nextSentMessageId++,
          date: Math.floor((options.nowMs?.() ?? Date.now()) / 1000),
          chat: { id: Number(p.chat_id ?? -1001), type: "supergroup" },
          text: String(p.text ?? p.markdown ?? ""),
        },
      } as never;
    }
    return { ok: true, result: true } as never;
  });

  let nextUpdateId = 1;
  let nextMessageId = 1;

  const sendText = (
    text: string,
    opts?: {
      messageId?: number;
      date?: number;
      from?: { id: number; first_name: string };
      mentionBot?: boolean;
      replyToMessage?: ReplyToMsg;
    },
  ) => {
    const updateId = nextUpdateId++;
    const messageId = opts?.messageId ?? nextMessageId++;
    const entities = opts?.mentionBot ? mentionEntities(text) : undefined;
    return bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: messageId,
        date: opts?.date ?? BASE_DATE + updateId,
        chat: GROUP_CHAT,
        from: baseSender(opts?.from),
        text,
        ...(entities ? { entities } : {}),
        ...(opts?.replyToMessage
          ? {
              reply_to_message: opts.replyToMessage as NonNullable<
                NonNullable<Update["message"]>["reply_to_message"]
              >,
            }
          : {}),
      },
    });
  };

  const sendEditText = (
    messageId: number,
    text: string,
    opts?: {
      date?: number;
      editDate?: number;
      from?: { id: number; first_name: string };
    },
  ) => {
    const updateId = nextUpdateId++;
    return bot.handleUpdate({
      update_id: updateId,
      edited_message: {
        message_id: messageId,
        date: opts?.date ?? BASE_DATE + 1,
        edit_date: opts?.editDate ?? BASE_DATE + updateId + 5,
        chat: GROUP_CHAT,
        from: baseSender(opts?.from),
        text,
      },
    });
  };

  const sendMedia = (
    kind: "photo" | "voice",
    params: {
      messageId?: number;
      fileId: string;
      fileUniqueId: string;
      duration?: number;
      caption?: string;
      date?: number;
      from?: { id: number; first_name: string };
      mentionBot?: boolean;
      edited?: boolean;
      editDate?: number;
    },
  ) => {
    const updateId = nextUpdateId++;
    const messageId = params.messageId ?? nextMessageId++;
    const captionEntities =
      params.mentionBot && params.caption
        ? mentionEntities(params.caption)
        : undefined;
    const baseMsg = {
      message_id: messageId,
      date: params.date ?? BASE_DATE + updateId,
      chat: GROUP_CHAT,
      from: baseSender(params.from),
      ...(kind === "photo"
        ? {
            photo: [
              {
                file_id: params.fileId,
                file_unique_id: params.fileUniqueId,
                width: 400,
                height: 300,
              },
            ],
          }
        : {
            voice: {
              file_id: params.fileId,
              file_unique_id: params.fileUniqueId,
              duration: params.duration ?? 5,
              mime_type: "audio/ogg",
              file_size: 4096,
            },
          }),
      ...(params.caption !== undefined ? { caption: params.caption } : {}),
      ...(captionEntities ? { caption_entities: captionEntities } : {}),
    };

    return bot.handleUpdate(
      params.edited
        ? {
            update_id: updateId,
            edited_message: {
              ...baseMsg,
              edit_date: params.editDate ?? BASE_DATE + updateId + 5,
            },
          }
        : { update_id: updateId, message: baseMsg },
    );
  };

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
    sendText,
    sendMention: (
      body: string,
      opts?: Omit<Parameters<typeof sendText>[1], "mentionBot">,
    ) =>
      sendText(
        body.includes("@vesper_agent_bot") ? body : `@vesper_agent_bot ${body}`,
        { ...opts, mentionBot: true },
      ),
    sendEditText,
    sendPhoto: (params: Omit<Parameters<typeof sendMedia>[1], "duration">) =>
      sendMedia("photo", params),
    sendVoice: (
      params: Parameters<typeof sendMedia>[1] & { duration: number },
    ) => sendMedia("voice", params),
  };
}

async function withHarness(
  options: ContractHarnessOptions,
  fn: (h: ReturnType<typeof setupContractHarness>) => Promise<void>,
): Promise<void> {
  const h = setupContractHarness(options);
  try {
    await fn(h);
  } finally {
    h.store.close();
  }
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
    await withHarness(
      {
        storeOptions: {
          maxContextChars: 420,
          retainContextChars: 140,
          maxSummaryChars: 120,
        },
      },
      async (h) => {
        // Epoch 1: 3 consecutive turns with interleaved passive chat
        await h.sendText("Passive 1");
        await h.sendMention("turn 1");
        await h.sendText("Passive 2", { from: BOB });
        await h.sendMention("turn 2");
        await h.sendText("Passive 3");
        await h.sendMention("turn 3");

        expect(h.replyRequests).toHaveLength(3);
        expect(
          h.replyRequests.every((r) => r.promptCacheKey === "tg:-1001:e1"),
        ).toBe(true);

        // Legitimate epoch reset #1: clearThread
        const cleared = h.store.clearThread("-1001");
        expect(cleared.cleared).toBe(true);
        expect(cleared.epoch).toBe(2);

        await h.sendMention("fresh after clear");
        await h.sendMention("second after clear");
        expect(h.replyRequests[3]?.promptCacheKey).toBe("tg:-1001:e2");
        expect(h.replyRequests[4]?.promptCacheKey).toBe("tg:-1001:e2");

        // Legitimate epoch reset #2: emergency sync compaction (>200% of maxContextChars)
        await h.sendText(`Long passive context ${"x".repeat(860)}`);
        await h.sendMention("trigger compaction");
        await h.sendMention("turn after compaction");

        expect(h.summaryRequests.length).toBeGreaterThanOrEqual(1);
        expect(h.replyRequests[5]?.promptCacheKey).toBe("tg:-1001:e3");
        expect(h.replyRequests[6]?.promptCacheKey).toBe("tg:-1001:e3");

        assertStrictPrefixStability(h.replyRequests, {
          expectExactTailPreserved: () => true,
        });
      },
    );
  });

  test("2. preserves prefix under image cap pressure, reply-pinning an older omitted photo, and transient download recovery", async () => {
    let failPTransientOnce = true;
    const downloadImage: ImageDownloader = async (attachment) => {
      if (attachment.fileUniqueId === "u-trans" && failPTransientOnce) {
        failPTransientOnce = false;
        return { ok: false, kind: "transient", reason: "temporary timeout" };
      }
      return stubDownloadImage(attachment);
    };

    await withHarness({ botOptions: { downloadImage } }, async (h) => {
      h.settingsStore.update({ maxImagesPerRequest: 2 });

      // Turn 1: u-keep (trigger, slot 1), u-trans (transient fail), u-mid (slot 2), u-omitted (cap)
      await h.sendPhoto({
        messageId: 10,
        fileId: "f-trans",
        fileUniqueId: "u-trans",
        caption: "Flaky photo",
      });
      await h.sendPhoto({
        messageId: 11,
        fileId: "f-mid",
        fileUniqueId: "u-mid",
        caption: "Middle photo",
      });
      await h.sendPhoto({
        messageId: 12,
        fileId: "f-omitted",
        fileUniqueId: "u-omitted",
        caption: "Omitted photo",
      });
      await h.sendPhoto({
        messageId: 13,
        fileId: "f-keep",
        fileUniqueId: "u-keep",
        caption: "@vesper_agent_bot check photos",
        mentionBot: true,
      });

      // Turn 2: reply-pin omitted u-omitted -> delivered at tail while Turn 1 input[0] stays identical
      await h.sendMention("what was in that omitted photo?", {
        messageId: 14,
        replyToMessage: {
          message_id: 12,
          date: BASE_DATE + 3,
          chat: GROUP_CHAT,
          from: baseSender(ALICE),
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
      });

      // Turn 3: follow-up turn verifies both Turn 1 and Turn 2 remain byte-for-byte identical
      await h.sendMention("thanks, one more question", { messageId: 15 });

      expect(h.replyRequests).toHaveLength(3);
      assertStrictPrefixStability(h.replyRequests, {
        expectExactTailPreserved: () => true,
      });

      const turn1Str = JSON.stringify(h.replyRequests[0]!.input[0]);
      const turn2TailStr = JSON.stringify(h.replyRequests[1]!.input[2]);
      expect(turn1Str).not.toContain("data:image/jpeg;base64,u-omitted");
      expect(turn1Str).not.toContain("data:image/jpeg;base64,u-trans");
      expect(turn1Str).toContain("[image unavailable: temporary timeout]");
      expect(turn1Str).toContain("[image omitted]");
      expect(turn1Str).toContain("data:image/jpeg;base64,u-mid");
      expect(turn1Str).toContain("data:image/jpeg;base64,u-keep");
      expect(turn2TailStr).toContain("data:image/jpeg;base64,u-omitted");
    });
  });

  test("3. preserves prior turns on post-turn text, caption, media replacement, media removal, and voice replacement edits, and drops superseded media after compaction", async () => {
    const audioTranscriber: AudioTranscriber = {
      transcribe: async (req: AudioTranscriptionRequest) => ({
        text: `transcript:${req.fileName}`,
      }),
    };

    await withHarness(
      {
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
      },
      async (h) => {
        // Turn 1: original photo (msg 20), voice (msg 21), and text trigger (msg 22)
        await h.sendPhoto({
          messageId: 20,
          fileId: "p-v1",
          fileUniqueId: "up-v1",
          caption: "Photo v1",
          date: BASE_DATE + 1,
        });
        await h.sendVoice({
          messageId: 21,
          fileId: "v-1",
          fileUniqueId: "uv-1",
          duration: 8,
          date: BASE_DATE + 2,
        });
        await h.sendMention("initial check", {
          messageId: 22,
          date: BASE_DATE + 3,
        });

        // Post-Turn-1 edits: text, caption-only, media replacement, voice replacement
        await h.sendEditText(
          22,
          "@vesper_agent_bot initial check (clarified)",
          { date: BASE_DATE + 3, editDate: BASE_DATE + 10 },
        );
        await h.sendPhoto({
          messageId: 20,
          fileId: "p-v1-ref",
          fileUniqueId: "up-v1",
          caption: "Photo v1 caption edited",
          date: BASE_DATE + 1,
          edited: true,
          editDate: BASE_DATE + 11,
        });
        await h.sendPhoto({
          messageId: 20,
          fileId: "p-v2",
          fileUniqueId: "up-v2",
          caption: "Photo v2 replaced",
          date: BASE_DATE + 1,
          edited: true,
          editDate: BASE_DATE + 12,
        });
        await h.sendVoice({
          messageId: 21,
          fileId: "v-2",
          fileUniqueId: "uv-2",
          duration: 11,
          date: BASE_DATE + 2,
          edited: true,
          editDate: BASE_DATE + 13,
        });

        // Turn 2
        await h.sendMention("review edits", {
          messageId: 23,
          date: BASE_DATE + 20,
        });

        // Post-Turn-2 media removal edit on msg 20 (p-v2 -> text-only)
        await h.sendEditText(20, "Photo removed, text only now", {
          date: BASE_DATE + 1,
          editDate: BASE_DATE + 25,
        });

        // Turn 3
        await h.sendMention("confirm final state", {
          messageId: 24,
          date: BASE_DATE + 30,
        });

        expect(h.replyRequests).toHaveLength(3);
        assertStrictPrefixStability(h.replyRequests, {
          expectExactTailPreserved: () => true,
        });

        const turn1Msg0 = JSON.stringify(h.replyRequests[0]!.input[0]);
        const turn2Tail = JSON.stringify(h.replyRequests[1]!.input[2]);
        const turn3Tail = JSON.stringify(h.replyRequests[2]!.input[4]);
        expect(turn1Msg0).toContain("data:image/jpeg;base64,up-v1");
        expect(turn1Msg0).toContain("transcript:uv-1.ogg");
        expect(turn2Tail).toContain("data:image/jpeg;base64,up-v2");
        expect(turn2Tail).toContain("transcript:uv-2.ogg");
        expect(turn2Tail).toContain("initial check (clarified)");
        expect(turn3Tail).toContain("Photo removed, text only now");

        // After compaction bumps epoch to e2, old superseded media are no longer preserved
        const commit = h.store.commitCompaction({
          threadKey: "-1001",
          expectedEpoch: 1,
          expectedStartSeq: 1,
          nextStartSeq: 1,
          supersedeIds: [],
          insertSummaries: [],
        });
        expect(commit.committed).toBe(true);
        expect(commit.epoch).toBe(2);

        const postSnap = h.store.getPromptSnapshot("-1001");
        const postImages = postSnap.messages.flatMap((m) =>
          (m.parts ?? [])
            .filter((p) => p.type === "image")
            .map((p) => p.attachment.fileUniqueId),
        );
        const postText = postSnap.messages.map((m) => m.content).join("\n");
        expect(postImages).toEqual([]);
        expect(postText).not.toContain("transcript:uv-1.ogg");
        expect(postText).toContain("transcript:uv-2.ogg");
      },
    );
  });

  test("4a. preserves prefix when older skipped passive voice is lazily transcribed on reply in a later turn", async () => {
    const audioTranscriber: AudioTranscriber = {
      transcribe: async (req: AudioTranscriptionRequest) => ({
        text: `spoken:${req.fileName}`,
      }),
    };

    await withHarness(
      {
        botOptions: {
          downloadAudio: stubDownloadAudio,
          audioTranscriber,
          maxAudioPerTrigger: 1,
        },
      },
      async (h) => {
        // Turn 1: passive older voice skipped because maxAudioPerTrigger=1 goes to P1 trigger voice
        await h.sendVoice({
          messageId: 30,
          fileId: "v-old",
          fileUniqueId: "uv-old",
          duration: 12,
          date: BASE_DATE + 1,
        });
        await h.sendVoice({
          messageId: 31,
          fileId: "v-trig",
          fileUniqueId: "uv-trig",
          duration: 7,
          date: BASE_DATE + 2,
          from: BOB,
          caption: "@vesper_agent_bot listen to this",
          mentionBot: true,
        });

        // Turn 2: Carol replies to Alice's skipped older voice -> transcribed lazily and delivered at tail
        await h.sendMention("summarize what Alice said", {
          messageId: 32,
          date: BASE_DATE + 10,
          from: CAROL,
          replyToMessage: {
            message_id: 30,
            date: BASE_DATE + 1,
            chat: GROUP_CHAT,
            from: baseSender(ALICE),
            voice: {
              file_id: "v-old",
              file_unique_id: "uv-old",
              duration: 12,
              mime_type: "audio/ogg",
              file_size: 4096,
            },
          },
        });

        // Turn 3: follow-up turn
        await h.sendMention("follow up", {
          messageId: 33,
          date: BASE_DATE + 20,
        });

        expect(h.replyRequests).toHaveLength(3);
        assertStrictPrefixStability(h.replyRequests, {
          expectExactTailPreserved: () => true,
        });

        const turn1Text = String(h.replyRequests[0]!.input[0]!.content);
        const turn2TailText = String(h.replyRequests[1]!.input[2]!.content);
        expect(turn1Text).toContain("[voice 0:12]");
        expect(turn1Text).not.toContain("spoken:uv-old.ogg");
        expect(turn1Text).toContain("[voice 0:07]: spoken:uv-trig.ogg");
        expect(turn2TailText).toContain(
          "[replied voice 0:12]: spoken:uv-old.ogg",
        );
      },
    );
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

    await withHarness(
      { botOptions: { downloadAudio: stubDownloadAudio, audioTranscriber } },
      async (h) => {
        await h.sendVoice({
          messageId: 40,
          fileId: "v-flaky",
          fileUniqueId: "uv-flaky",
          duration: 9,
          date: BASE_DATE + 1,
          caption: "@vesper_agent_bot",
          mentionBot: true,
        });
        await h.sendMention("any luck?", {
          messageId: 41,
          date: BASE_DATE + 5,
          from: BOB,
        });
        await h.sendMention("got it", { messageId: 42, date: BASE_DATE + 10 });

        expect(h.replyRequests).toHaveLength(3);
        assertStrictPrefixStability(h.replyRequests, {
          expectExactTailPreserved: () => true,
        });

        const turn1Text = String(h.replyRequests[0]!.input[0]!.content);
        const turn2TailText = String(h.replyRequests[1]!.input[2]!.content);
        expect(turn1Text).toContain("[voice 0:09 (transcription unavailable)]");
        expect(turn1Text).not.toContain("recovered voice note");
        expect(turn2TailText).toContain(
          "[earlier voice 0:09]: recovered voice note",
        );
      },
    );
  });

  test("5. preserves prefix stability across warnOnce, coolTone, and normal karma tone turns with tail-only guidance", async () => {
    let nowMs = Date.UTC(2026, 4, 1, 12, 0, 0);

    await withHarness(
      {
        enableKarma: true,
        nowMs: () => nowMs,
        replyText: (_req, turn) => `Karma reply ${turn}`,
      },
      async (h) => {
        // Seed Alice into warning zone (score 30: <= 35 warning threshold, > 15 cooldown threshold)
        h.karmaStore.adjustUser(
          {
            userId: 101,
            score: 30,
            senderName: "Alice",
            note: "Seed warning zone",
          },
          DEFAULT_KARMA_POLICY,
          nowMs,
        );

        await h.sendMention("first hostile ping", { messageId: 50 });
        nowMs += 60_000;
        await h.sendMention("second ping", { messageId: 51 });
        nowMs += 10 * 24 * 60 * 60 * 1_000;
        await h.sendMention("calm follow-up", { messageId: 52 });
        nowMs += 60_000;
        await h.sendMention("second calm follow-up", { messageId: 53 });

        expect(h.replyRequests).toHaveLength(4);
        assertStrictPrefixStability(h.replyRequests, {
          expectExactTailPreserved: (prevIndex) => prevIndex === 2,
        });

        const [req1, req2, req3, req4] = h.replyRequests;
        expect(String(req1!.input[0]!.content)).toContain(
          "if this hostile attitude continues",
        );
        expect(String(req2!.input[0]!.content)).not.toContain(
          "[Internal guidance",
        );
        expect(String(req2!.input[2]!.content)).toContain(
          "cool, reserved, matter-of-fact tone without lecturing",
        );
        for (const idx of [0, 2, 4]) {
          expect(String(req3!.input[idx]!.content)).not.toContain(
            "[Internal guidance",
          );
        }
        expect(String(req4!.input[2]!.content)).not.toContain(
          "[Internal guidance",
        );
        expect(serializeInputMessageForHash(req4!.input[2]!)).toBe(
          serializeInputMessageForHash(req3!.input[2]!),
        );
        expect(serializeInputMessageForHash(req4!.input[3]!)).toBe(
          serializeInputMessageForHash(req3!.input[3]!),
        );
      },
    );
  });

  test("6. keeps instructions and serialized tools byte-for-byte identical across turns with web search, URL fetch, reminders, and MCP servers despite clock advance and permuted configs/schemas", async () => {
    let clockMs = Date.UTC(2026, 4, 1, 10, 0, 0);

    await withHarness(
      { enableTools: true, nowMs: () => clockMs },
      async (h) => {
        h.settingsStore.update({
          toolsEnabled: true,
          toolWebSearchEnabled: true,
          toolUrlFetchEnabled: true,
          toolUrlFetchAllowedDomains: ["docs.example.org", "api.example.com"],
          toolUrlFetchBlockedDomains: ["spam.test", "ads.test"],
          toolRemindersEnabled: true,
        });

        const serverB = h.mcpStore.create({
          name: "Server B",
          url: "https://mcp-b.example.com/rpc",
          enabled: true,
        });
        const serverA = h.mcpStore.create({
          name: "Server A",
          url: "https://mcp-a.example.com/rpc",
          enabled: true,
        });

        h.mcpStore.recordDiscoveryResult(serverB.id, {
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
        h.mcpStore.recordDiscoveryResult(serverA.id, {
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

        await h.sendMention("check tools turn 1", { messageId: 60 });

        // Advance clock, permute domain lists, reverse MCP tool arrays, and permute schema keys
        clockMs += 3 * 60 * 60 * 1_000 + 17_000;
        h.settingsStore.update({
          toolUrlFetchAllowedDomains: ["API.EXAMPLE.COM", "docs.example.org"],
          toolUrlFetchBlockedDomains: ["ads.test", "SPAM.TEST"],
        });
        h.mcpStore.recordDiscoveryResult(serverB.id, {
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
        h.mcpStore.recordDiscoveryResult(serverA.id, {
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

        await h.sendMention("check tools turn 2", { messageId: 61 });
        clockMs += 24 * 60 * 60 * 1_000;
        await h.sendMention("check tools turn 3", { messageId: 62 });

        expect(h.replyRequests).toHaveLength(3);
        assertStrictPrefixStability(h.replyRequests, {
          expectExactTailPreserved: () => true,
        });

        const serializedTools = serializeToolsForHash(
          h.replyRequests[0]!.tools,
        );
        const searchToolName = `mcp__${serverA.id}__search`;
        const alphaToolName = `mcp__${serverB.id}__alpha`;
        const zetaToolName = `mcp__${serverB.id}__zeta`;
        for (const name of [
          "openrouter:web_search",
          "openrouter:web_fetch",
          "schedule_reminder",
          searchToolName,
          alphaToolName,
          zetaToolName,
        ]) {
          expect(serializedTools).toContain(name);
        }
        expect(serializedTools.indexOf(searchToolName)).toBeLessThan(
          serializedTools.indexOf(alphaToolName),
        );
        expect(serializedTools.indexOf(alphaToolName)).toBeLessThan(
          serializedTools.indexOf(zetaToolName),
        );
      },
    );
  });

  test("7. rolls back PromptPrefixGuard baseline when Telegram delivery fails before assistant persistence", async () => {
    let failNextSend = false;

    await withHarness(
      {
        onSend: () => {
          if (failNextSend) {
            failNextSend = false;
            throw new Error("Telegram network failure");
          }
        },
      },
      async (h) => {
        await h.sendMention("turn 1", { messageId: 70 });
        expect(
          h.prefixGuard.snapshotThread("-1001")?.messageHashes,
        ).toHaveLength(1);

        failNextSend = true;
        await expect(
          h.sendMention("turn 2 fails delivery", { messageId: 71 }),
        ).rejects.toThrow("Telegram network failure");
        expect(
          h.prefixGuard.snapshotThread("-1001")?.messageHashes,
        ).toHaveLength(1);

        await h.sendMention("turn 3 recovers cleanly", { messageId: 72 });
        expect(h.replyRequests).toHaveLength(3);
        expect(
          h.prefixGuard.snapshotThread("-1001")?.messageHashes,
        ).toHaveLength(3);
      },
    );
  });

  test("8. fails fast through bot.handleUpdate when a mid-epoch prefix mutation occurs in strict mode without calling model or sending ERROR_MESSAGE", async () => {
    const sentMethods: string[] = [];

    await withHarness(
      { onSend: (method) => sentMethods.push(method) },
      async (h) => {
        await h.sendMention("turn 1", { messageId: 80 });
        expect(h.replyRequests).toHaveLength(1);
        expect(sentMethods).toHaveLength(1);
        const baselineAfterTurn1 = h.prefixGuard.snapshotThread("-1001");
        expect(baselineAfterTurn1?.messageHashes).toHaveLength(1);

        h.settingsStore.update({ customInstructions: "Speak like a pirate." });

        let caughtError: unknown;
        try {
          await h.sendMention("turn 2 mutated", { messageId: 81 });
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

        expect(h.replyRequests).toHaveLength(1);
        expect(sentMethods).toHaveLength(1);
        expect(h.prefixGuard.snapshotThread("-1001")).toEqual(
          baselineAfterTurn1,
        );
      },
    );
  });
});
