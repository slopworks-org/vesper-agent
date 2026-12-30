import { describe, expect, test } from "bun:test";
import {
  buildHydratedProactiveWindowMessages,
  createHttpProactiveTriggerClient,
  DEFAULT_PROACTIVE_PREDICT_TIMEOUT_MS,
  getProactivePreFilterSkipReason,
  HttpProactiveTriggerClient,
  mergeTextWithVoiceTranscript,
  type ProactiveActiveAction,
  type ProactiveProbabilities,
  type ProactiveThresholds,
  ProactiveWindowBuffer,
  type ProactiveWindowMessage,
  selectProactiveAction,
} from "./proactive-trigger.ts";
import type { StoredProactiveWindowEvent } from "./thread-store.ts";

const SIDECAR_URL = "http://sidecar.local:8090";

function makeMsg(
  overrides: Partial<ProactiveWindowMessage> & { msgId: number },
): ProactiveWindowMessage {
  return {
    ts: 1_700_000_000 + overrides.msgId,
    senderId: "101",
    text: `msg-${overrides.msgId}`,
    isBot: false,
    replyToId: null,
    replyToText: null,
    media: null,
    stickerEmoji: null,
    forwarded: false,
    ...overrides,
  };
}

function makeProbs(
  react: number,
  reply_world: number,
  reply_memory: number,
  reply_social: number,
): ProactiveProbabilities {
  return { react, reply_world, reply_memory, reply_social };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("selectProactiveAction", () => {
  const allEnabled: Record<ProactiveActiveAction, boolean> = {
    react: true,
    reply_world: true,
    reply_memory: true,
    reply_social: true,
  };
  const defaultThresholds = makeProbs(0.4, 0.5, 0.4, 0.35);

  test("returns silent when all heads are below threshold", () => {
    expect(
      selectProactiveAction(
        makeProbs(0.39, 0.49, 0.39, 0.34),
        defaultThresholds,
        allEnabled,
      ),
    ).toBe("silent");
  });

  test("picks the enabled head with the largest non-negative margin", () => {
    expect(
      selectProactiveAction(
        makeProbs(0.55, 0.72, 0.45, 0.52),
        defaultThresholds,
        allEnabled,
      ),
    ).toBe("reply_world");
  });

  test("skips disabled heads and falls back to next qualifying head or silent", () => {
    const probs = makeProbs(0.42, 0.85, 0.2, 0.6);
    expect(
      selectProactiveAction(probs, defaultThresholds, {
        ...allEnabled,
        reply_world: false,
        reply_social: false,
      }),
    ).toBe("react");
    expect(
      selectProactiveAction(probs, defaultThresholds, {
        react: false,
        reply_world: false,
        reply_memory: true,
        reply_social: false,
      }),
    ).toBe("silent");
  });

  test("breaks ties in order: react > reply_world > reply_memory > reply_social", () => {
    const thresholds = makeProbs(0.5, 0.5, 0.5, 0.5);
    const tied = makeProbs(0.6, 0.6, 0.6, 0.6);
    expect(selectProactiveAction(tied, thresholds, allEnabled)).toBe("react");
    expect(
      selectProactiveAction(tied, thresholds, { ...allEnabled, react: false }),
    ).toBe("reply_world");
    expect(
      selectProactiveAction(tied, thresholds, {
        ...allEnabled,
        react: false,
        reply_world: false,
      }),
    ).toBe("reply_memory");
    expect(
      selectProactiveAction(tied, thresholds, {
        ...allEnabled,
        react: false,
        reply_world: false,
        reply_memory: false,
      }),
    ).toBe("reply_social");
  });

  test("treats exact zero margin (prob === threshold) as qualifying", () => {
    expect(
      selectProactiveAction(
        makeProbs(0.1, 0.1, 0.1, 0.35),
        defaultThresholds,
        allEnabled,
      ),
    ).toBe("reply_social");
  });
});

describe("getProactivePreFilterSkipReason", () => {
  test("returns bot_sender for bot messages", () => {
    expect(
      getProactivePreFilterSkipReason(
        makeMsg({ msgId: 1, isBot: true, text: "hello" }),
      ),
    ).toBe("bot_sender");
  });

  test("returns slash_command for slash commands", () => {
    for (const text of ["/help", "  /start_123@bot foo"]) {
      expect(getProactivePreFilterSkipReason(makeMsg({ msgId: 1, text }))).toBe(
        "slash_command",
      );
    }
  });

  test("returns no_text for empty or whitespace-only text", () => {
    for (const text of ["", "   \n\t "]) {
      expect(getProactivePreFilterSkipReason(makeMsg({ msgId: 1, text }))).toBe(
        "no_text",
      );
    }
  });

  test("returns other_user_mention for messages starting with @username", () => {
    for (const text of [
      "@alice куда идем?",
      "  @russia_putin_victory_1337, доту когда",
      "@seaz96",
    ]) {
      expect(getProactivePreFilterSkipReason(makeMsg({ msgId: 1, text }))).toBe(
        "other_user_mention",
      );
    }
  });

  test("returns null for normal human messages including mid-sentence mentions, emails, and non-command slashes", () => {
    for (const text of [
      "Anyone up for coffee?",
      "/ shrugs",
      "Check out the post in @durov channel",
      "contact alice@example.com for access",
      "@ab too short to be a username",
    ]) {
      expect(
        getProactivePreFilterSkipReason(makeMsg({ msgId: 1, text })),
      ).toBeNull();
    }
  });
});

describe("ProactiveWindowBuffer", () => {
  test("keeps bounded chronological window, deduplicates by msgId, and returns defensive copies", () => {
    const buffer = new ProactiveWindowBuffer({ maxMessagesPerThread: 3 });

    buffer.push("-1001", makeMsg({ msgId: 1, text: "first" }));
    buffer.push("-1001", makeMsg({ msgId: 2, text: "second" }));
    buffer.push("-1001", makeMsg({ msgId: 2, text: "second-updated" }));
    buffer.push("-1001", makeMsg({ msgId: 3, text: "third" }));
    buffer.push("-1001", makeMsg({ msgId: 4, text: "fourth" }));

    const win = buffer.getWindow("-1001");
    expect(win.map((m) => [m.msgId, m.text])).toEqual([
      [2, "second-updated"],
      [3, "third"],
      [4, "fourth"],
    ]);

    // Defensive copy check
    win[0]!.text = "mutated";
    win.push(makeMsg({ msgId: 99, text: "extra" }));
    expect(buffer.getWindow("-1001").map((m) => [m.msgId, m.text])).toEqual([
      [2, "second-updated"],
      [3, "third"],
      [4, "fourth"],
    ]);
  });

  test("updates message text in place without altering order", () => {
    const buffer = new ProactiveWindowBuffer({ maxMessagesPerThread: 5 });
    buffer.push("-1001", makeMsg({ msgId: 10, text: "old" }));
    buffer.push("-1001", makeMsg({ msgId: 11, text: "next" }));

    buffer.updateMessageText("-1001", 10, "edited");
    buffer.updateMessageText("-1001", 999, "missing");
    buffer.updateMessageText("-9999", 10, "missing-thread");

    expect(buffer.getWindow("-1001").map((m) => [m.msgId, m.text])).toEqual([
      [10, "edited"],
      [11, "next"],
    ]);
  });

  test("evicts least-recently-used threads when maxThreads is exceeded", () => {
    const buffer = new ProactiveWindowBuffer({
      maxMessagesPerThread: 5,
      maxThreads: 2,
    });

    buffer.push("t1", makeMsg({ msgId: 1, text: "a" }));
    buffer.push("t2", makeMsg({ msgId: 2, text: "b" }));
    // Touch t1 so t2 becomes LRU
    buffer.push("t1", makeMsg({ msgId: 3, text: "c" }));
    // Adding t3 evicts t2
    buffer.push("t3", makeMsg({ msgId: 4, text: "d" }));

    expect(buffer.getWindow("t2")).toEqual([]);
    expect(buffer.getWindow("t1").map((m) => m.msgId)).toEqual([1, 3]);
    expect(buffer.getWindow("t3").map((m) => m.msgId)).toEqual([4]);

    buffer.clearThread("t1");
    expect(buffer.getWindow("t1")).toEqual([]);
  });

  test("auto-clears buffered messages when epoch changes on push, updateMessageText, or getWindow", () => {
    const buffer = new ProactiveWindowBuffer({ maxMessagesPerThread: 5 });

    buffer.push("-1001", makeMsg({ msgId: 1, text: "before-clear-1" }), 0);
    buffer.push("-1001", makeMsg({ msgId: 2, text: "before-clear-2" }), 0);
    expect(buffer.getWindow("-1001", 0).map((m) => m.msgId)).toEqual([1, 2]);

    // Pushing under a new epoch clears pre-clear messages first
    buffer.push("-1001", makeMsg({ msgId: 3, text: "after-clear" }), 1);
    expect(buffer.getWindow("-1001", 1).map((m) => [m.msgId, m.text])).toEqual([
      [3, "after-clear"],
    ]);

    // Reading with a newer epoch auto-clears and returns []
    expect(buffer.getWindow("-1001", 2)).toEqual([]);
    // Old epoch messages are gone even if queried with the previous epoch
    expect(buffer.getWindow("-1001", 1)).toEqual([]);

    // Editing under a newer epoch auto-clears buffered messages
    buffer.push("-1002", makeMsg({ msgId: 10, text: "stale" }), 3);
    buffer.updateMessageText("-1002", 10, "edited-after-clear", 4);
    expect(buffer.getWindow("-1002", 4)).toEqual([]);
    expect(buffer.getWindow("-1002", 3)).toEqual([]);
  });

  test("hydrates cold threads once per epoch, bounds entries, and merges voice transcripts idempotently", () => {
    const buffer = new ProactiveWindowBuffer({
      maxMessagesPerThread: 3,
      maxThreads: 2,
    });

    expect(buffer.hasThread("-1001", 1)).toBe(false);
    buffer.hydrate(
      "-1001",
      [
        makeMsg({ msgId: 1, text: "m1" }),
        makeMsg({ msgId: 2, text: "m2" }),
        makeMsg({ msgId: 3, text: "", media: "voice_message" }),
        makeMsg({ msgId: 4, text: "caption", media: "voice_message" }),
      ],
      1,
    );
    expect(buffer.hasThread("-1001", 1)).toBe(true);
    expect(buffer.hasThread("-1001", 2)).toBe(false);
    // Bounded to latest 3 messages
    expect(buffer.getWindow("-1001", 1).map((m) => m.msgId)).toEqual([2, 3, 4]);

    // Second hydrate at same epoch is a no-op
    buffer.hydrate("-1001", [makeMsg({ msgId: 99, text: "ignored" })], 1);
    expect(buffer.getWindow("-1001", 1).map((m) => m.msgId)).toEqual([2, 3, 4]);

    // Merge voice transcripts into empty and captioned voice messages (idempotent)
    buffer.mergeVoiceTranscript("-1001", 3, "hello from voice", 1);
    buffer.mergeVoiceTranscript("-1001", 3, "hello from voice", 1);
    buffer.mergeVoiceTranscript("-1001", 4, "spoken details", 1);
    buffer.mergeVoiceTranscript("-1001", 4, "spoken details", 1);
    expect(buffer.getWindow("-1001", 1).map((m) => [m.msgId, m.text])).toEqual([
      [2, "m2"],
      [3, "hello from voice"],
      [4, "caption\nspoken details"],
    ]);

    // Hydrate at newer epoch replaces stale entries
    buffer.hydrate("-1001", [makeMsg({ msgId: 50, text: "post-compact" })], 2);
    expect(buffer.getWindow("-1001", 2).map((m) => m.msgId)).toEqual([50]);
  });

  test("drops stale thread on epoch mismatch in getWindow, updateMessageText, and mergeVoiceTranscript so re-hydration succeeds", () => {
    const buffer = new ProactiveWindowBuffer({ maxMessagesPerThread: 5 });

    // 1. getWindow on newer epoch deletes stale entry instead of marking new epoch as hydrated
    buffer.push("-1001", makeMsg({ msgId: 1, text: "old-epoch" }), 1);
    expect(buffer.getWindow("-1001", 2)).toEqual([]);
    expect(buffer.hasThread("-1001", 2)).toBe(false);
    buffer.hydrate(
      "-1001",
      [makeMsg({ msgId: 2, text: "retained-tail-after-compaction" })],
      2,
    );
    expect(buffer.hasThread("-1001", 2)).toBe(true);
    expect(buffer.getWindow("-1001", 2).map((m) => [m.msgId, m.text])).toEqual([
      [2, "retained-tail-after-compaction"],
    ]);

    // 2. updateMessageText on newer epoch deletes stale entry so hydration still runs
    buffer.push("-1002", makeMsg({ msgId: 10, text: "old" }), 1);
    buffer.updateMessageText("-1002", 10, "edited", 2);
    expect(buffer.hasThread("-1002", 2)).toBe(false);
    buffer.hydrate("-1002", [makeMsg({ msgId: 11, text: "hydrated-2" })], 2);
    expect(buffer.getWindow("-1002", 2).map((m) => [m.msgId, m.text])).toEqual([
      [11, "hydrated-2"],
    ]);

    // 3. mergeVoiceTranscript on newer epoch deletes stale entry so hydration still runs
    buffer.push("-1003", makeMsg({ msgId: 20, text: "" }), 1);
    buffer.mergeVoiceTranscript("-1003", 20, "late transcript", 2);
    expect(buffer.hasThread("-1003", 2)).toBe(false);
    buffer.hydrate("-1003", [makeMsg({ msgId: 21, text: "hydrated-3" })], 2);
    expect(buffer.getWindow("-1003", 2).map((m) => [m.msgId, m.text])).toEqual([
      [21, "hydrated-3"],
    ]);
  });
});

function makeStoredEvent(
  overrides: Partial<StoredProactiveWindowEvent> & { seq: number },
): StoredProactiveWindowEvent {
  return {
    kind: "message",
    role: "user",
    content: `Alice: msg-${overrides.seq}`,
    telegramMessageId: 100 + overrides.seq,
    replyToMessageId: null,
    senderId: 101,
    senderName: "Alice",
    createdAt: 1_700_000_000_000 + overrides.seq * 1000,
    primaryAttachmentKind: null,
    hasPrimaryVoice: false,
    primaryVoiceFileUniqueId: null,
    primaryVoiceTranscript: null,
    ...overrides,
  };
}

describe("buildHydratedProactiveWindowMessages", () => {
  test("reconstructs user and assistant messages, strips synthetic media cues, applies edits, and resolves cached voices", () => {
    const events: StoredProactiveWindowEvent[] = [
      // Orphan edit for an evicted message is ignored
      makeStoredEvent({
        seq: 1,
        kind: "edit",
        telegramMessageId: 50,
        content: "Alice (edited): too old",
      }),
      makeStoredEvent({
        seq: 2,
        telegramMessageId: 101,
        content: "Alice: initial draft",
      }),
      makeStoredEvent({
        seq: 3,
        kind: "edit",
        telegramMessageId: 101,
        content: "Alice (edited): revised draft",
      }),
      makeStoredEvent({
        seq: 4,
        telegramMessageId: 102,
        senderId: 202,
        senderName: "Bob",
        replyToMessageId: 101,
        content:
          'Bob (forwarded from Carol (hidden user), 2026-01-01; reply to Alice: "quoted \\"ok)\\""): [photo 1/2] [replied photo] Check [RFC] notes',
        primaryAttachmentKind: "photo",
      }),
      makeStoredEvent({
        seq: 5,
        kind: "assistant",
        role: "assistant",
        telegramMessageId: 900,
        replyToMessageId: 102,
        senderId: null,
        senderName: null,
        content: "Looks good!",
      }),
      makeStoredEvent({
        seq: 6,
        telegramMessageId: 103,
        senderId: 303,
        senderName: "Cara",
        content: "Cara:",
        hasPrimaryVoice: true,
        primaryVoiceFileUniqueId: "voice-u1",
        primaryVoiceTranscript: null,
      }),
      makeStoredEvent({
        seq: 7,
        telegramMessageId: 104,
        senderId: 303,
        senderName: "Cara",
        content: "Cara: [GIF]",
      }),
    ];

    const hydrated = buildHydratedProactiveWindowMessages(events, {
      botId: 999,
      maxMessages: 8,
      resolveCachedVoiceTranscript: (uid) =>
        uid === "voice-u1" ? "cached voice text" : null,
    });

    expect(hydrated).toEqual([
      makeMsg({ msgId: 101, ts: 1_700_000_002, text: "revised draft" }),
      makeMsg({
        msgId: 102,
        ts: 1_700_000_004,
        senderId: "202",
        text: "Check [RFC] notes",
        replyToId: 101,
        replyToText: 'quoted "ok)"',
        media: "photo",
        forwarded: true,
      }),
      makeMsg({
        msgId: 900,
        ts: 1_700_000_005,
        senderId: "999",
        text: "Looks good!",
        isBot: true,
        replyToId: 102,
      }),
      makeMsg({
        msgId: 103,
        ts: 1_700_000_006,
        senderId: "303",
        text: "cached voice text",
        media: "voice_message",
      }),
      makeMsg({
        msgId: 104,
        ts: 1_700_000_007,
        senderId: "303",
        text: "",
        media: "animation",
      }),
    ]);
    expect(mergeTextWithVoiceTranscript("  ", "spoken")).toBe("spoken");
    expect(mergeTextWithVoiceTranscript("note", "spoken")).toBe("note\nspoken");
    expect(mergeTextWithVoiceTranscript("note\nspoken", "spoken")).toBe(
      "note\nspoken",
    );
  });

  test("caps hydrated history to maxMessages most recent entries", () => {
    const events: StoredProactiveWindowEvent[] = Array.from(
      { length: 12 },
      (_, idx) =>
        makeStoredEvent({
          seq: idx + 1,
          telegramMessageId: idx + 1,
          content: `Alice: line ${idx + 1}`,
        }),
    );
    const hydrated = buildHydratedProactiveWindowMessages(events, {
      maxMessages: 8,
    });
    expect(hydrated.map((m) => m.msgId)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
  });

  test("preserves existing voice transcript when hydrating caption-only edits and replaces it on new voice", () => {
    const events: StoredProactiveWindowEvent[] = [
      makeStoredEvent({
        seq: 1,
        telegramMessageId: 201,
        senderId: 101,
        senderName: "Cara",
        content: "Cara: initial caption",
        hasPrimaryVoice: true,
        primaryVoiceFileUniqueId: "v-1",
        primaryVoiceTranscript: "spoken original",
      }),
      // Caption edit without replacing the underlying voice audio
      makeStoredEvent({
        seq: 2,
        kind: "edit",
        telegramMessageId: 201,
        senderId: 101,
        senderName: "Cara",
        content: "Cara (edited): updated caption",
        hasPrimaryVoice: false,
        primaryVoiceFileUniqueId: null,
        primaryVoiceTranscript: null,
      }),
      // Second caption edit clearing the caption completely
      makeStoredEvent({
        seq: 3,
        kind: "edit",
        telegramMessageId: 201,
        senderId: 101,
        senderName: "Cara",
        content: "Cara (edited):",
        hasPrimaryVoice: false,
        primaryVoiceFileUniqueId: null,
        primaryVoiceTranscript: null,
      }),
      // Separate voice message whose edit replaces the voice itself
      makeStoredEvent({
        seq: 4,
        telegramMessageId: 202,
        senderId: 102,
        senderName: "Dan",
        content: "Dan:",
        hasPrimaryVoice: true,
        primaryVoiceFileUniqueId: "v-old",
        primaryVoiceTranscript: "old audio",
      }),
      makeStoredEvent({
        seq: 5,
        kind: "edit",
        telegramMessageId: 202,
        senderId: 102,
        senderName: "Dan",
        content: "Dan (edited): new caption",
        hasPrimaryVoice: true,
        primaryVoiceFileUniqueId: "v-new",
        primaryVoiceTranscript: "new audio",
      }),
    ];

    const hydrated = buildHydratedProactiveWindowMessages(events);
    expect(hydrated.map((m) => [m.msgId, m.text, m.media])).toEqual([
      [201, "spoken original", "voice_message"],
      [202, "new caption\nnew audio", "voice_message"],
    ]);

    // Also check single caption edit preserves both updated caption and transcript
    const afterFirstEdit = buildHydratedProactiveWindowMessages(
      events.slice(0, 2),
    );
    expect(afterFirstEdit[0]).toMatchObject({
      msgId: 201,
      text: "updated caption\nspoken original",
      media: "voice_message",
    });
  });

  test("parses sender prefixes and annotations with smileys, unmatched parens/quotes, external replies, and preview cues", () => {
    const events: StoredProactiveWindowEvent[] = [
      // Sender name with smiley + reply target with smiley and quoted excerpt
      makeStoredEvent({
        seq: 1,
        telegramMessageId: 301,
        senderId: 1,
        senderName: "Alice :)",
        replyToMessageId: 200,
        content: 'Alice :) (reply to Bob :): "hey :)"): body with (parens): ok',
      }),
      // Sender name needing sanitizePromptLabel normalization + unmatched '(' in reply target name
      makeStoredEvent({
        seq: 2,
        telegramMessageId: 302,
        senderId: 2,
        senderName: "Alice [Admin]",
        replyToMessageId: 201,
        content:
          'Alice (Admin) (reply to Bob (dev: "check this"): [image (preview)] [replied image (preview)] caption text',
      }),
      // Unmatched '"' in reply target name (both with and without quote excerpt)
      makeStoredEvent({
        seq: 3,
        telegramMessageId: 303,
        senderId: 3,
        senderName: 'Cara "C',
        replyToMessageId: 202,
        content: 'Cara "C (reply to Bob "Boss: "quoted text"): hello',
      }),
      makeStoredEvent({
        seq: 4,
        telegramMessageId: 304,
        senderId: 3,
        senderName: 'Cara "C',
        replyToMessageId: 203,
        content: 'Cara "C (reply to Bob "Boss): no excerpt here',
      }),
      // Mixed reply to voice + external reply with quote must NOT leak external quote into replyToText
      makeStoredEvent({
        seq: 5,
        telegramMessageId: 305,
        senderId: 4,
        senderName: "Dan",
        replyToMessageId: 204,
        content:
          'Dan (reply to Eve :) [voice 0:12]; external reply to Frank, 2026-01-01: "external quote"): [external replied image (preview)] reply body',
      }),
      // Mixed reply with its own quote + external reply with quote keeps only local reply quote
      makeStoredEvent({
        seq: 6,
        telegramMessageId: 306,
        senderId: 4,
        senderName: "Dan",
        replyToMessageId: 205,
        content:
          'Dan (forwarded from Grace :), 2026-01-02; reply to Eve: "local quote"; external reply to Frank, 2026-01-01: "external quote"): final text',
      }),
      // Video note with transcript keeps video_message media label
      makeStoredEvent({
        seq: 7,
        telegramMessageId: 307,
        senderId: 5,
        senderName: "Eve",
        content: "Eve: [video note]",
        hasPrimaryVoice: true,
        primaryVoiceTranscript: "quick circle update",
      }),
      // Reply to video note parses as anchored annotation
      makeStoredEvent({
        seq: 8,
        telegramMessageId: 308,
        senderId: 6,
        senderName: "Frank",
        replyToMessageId: 307,
        content: "Frank (reply to Eve [video note 0:08]): got it",
      }),
    ];

    const hydrated = buildHydratedProactiveWindowMessages(events);
    expect(
      hydrated.map((m) => ({
        msgId: m.msgId,
        text: m.text,
        replyToText: m.replyToText,
        media: m.media,
        forwarded: m.forwarded,
      })),
    ).toEqual([
      {
        msgId: 301,
        text: "body with (parens): ok",
        replyToText: "hey :)",
        media: null,
        forwarded: false,
      },
      {
        msgId: 302,
        text: "caption text",
        replyToText: "check this",
        media: "file",
        forwarded: false,
      },
      {
        msgId: 303,
        text: "hello",
        replyToText: "quoted text",
        media: null,
        forwarded: false,
      },
      {
        msgId: 304,
        text: "no excerpt here",
        replyToText: null,
        media: null,
        forwarded: false,
      },
      {
        msgId: 305,
        text: "reply body",
        replyToText: null,
        media: null,
        forwarded: false,
      },
      {
        msgId: 306,
        text: "final text",
        replyToText: "local quote",
        media: null,
        forwarded: true,
      },
      {
        msgId: 307,
        text: "quick circle update",
        replyToText: null,
        media: "video_message",
        forwarded: false,
      },
      {
        msgId: 308,
        text: "got it",
        replyToText: null,
        media: null,
        forwarded: false,
      },
    ]);
  });
});

describe("HttpProactiveTriggerClient", () => {
  const thresholds: ProactiveThresholds = makeProbs(0.4, 0.5, 0.4, 0.35);

  test("posts messages and thresholds to /predict and parses camelCase and snake_case responses", async () => {
    const seenRequests: Array<{ url: string; method: string; body: unknown }> =
      [];
    const client = createHttpProactiveTriggerClient({
      baseUrl: `${SIDECAR_URL}/`,
      fetchFn: async (input, init) => {
        seenRequests.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return jsonResponse({
          action: "reply_social",
          probabilities: makeProbs(0.12, 0.05, 0.09, 0.64),
          skipped_reason: null,
          latency_ms: 18,
          model_variant: "tiny-v1",
        });
      },
    });

    const msg = makeMsg({ msgId: 7, text: "Good morning everyone!" });
    const result = await client.predict([msg], thresholds);

    expect(seenRequests).toEqual([
      {
        url: `${SIDECAR_URL}/predict`,
        method: "POST",
        body: { messages: [msg], thresholds },
      },
    ]);
    expect(result).toEqual({
      action: "reply_social",
      probabilities: makeProbs(0.12, 0.05, 0.09, 0.64),
      skippedReason: null,
      latencyMs: 18,
      variant: "tiny-v1",
    });
  });

  test("rejects non-2xx HTTP status, invalid JSON, and malformed predict payloads", async () => {
    const cases: Array<[() => Response, string]> = [
      [() => new Response("Service busy", { status: 503 }), "HTTP 503"],
      [() => new Response("not-json", { status: 200 }), "invalid JSON"],
      [
        () =>
          jsonResponse({
            action: "unknown_action",
            probabilities: makeProbs(0.1, 0.1, 0.1, 0.1),
          }),
        "unknown action",
      ],
      [
        () =>
          jsonResponse({
            action: "silent",
            probabilities: {
              react: "0.1",
              reply_world: 0.1,
              reply_memory: 0.1,
              reply_social: 0.1,
            },
          }),
        "probabilities.react",
      ],
    ];

    for (const [buildResponse, expectedError] of cases) {
      const client = new HttpProactiveTriggerClient({
        baseUrl: SIDECAR_URL,
        fetchFn: async () => buildResponse(),
      });
      await expect(
        client.predict([makeMsg({ msgId: 1 })], thresholds),
      ).rejects.toThrow(expectedError);
    }
  });

  test("enforces predict timeout via AbortSignal", async () => {
    const client = createHttpProactiveTriggerClient({
      baseUrl: SIDECAR_URL,
      predictTimeoutMs: 25,
      fetchFn: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("Aborted"));
          });
        }),
    });

    await expect(
      client.predict([makeMsg({ msgId: 1 })], thresholds),
    ).rejects.toThrow();
  });

  test("checkHealth reports healthy, unhealthy, HTTP error, and timeout/network failure without throwing", async () => {
    const okClient = createHttpProactiveTriggerClient({
      baseUrl: `${SIDECAR_URL}/`,
      fetchFn: async (input) => {
        expect(String(input)).toBe(`${SIDECAR_URL}/health`);
        return jsonResponse({ status: "ok", variant: "tiny" });
      },
    });
    const ok = await okClient.checkHealth();
    expect(ok).toMatchObject({
      configured: true,
      available: true,
      variant: "tiny",
      error: null,
    });
    expect(typeof ok.latencyMs).toBe("number");

    const unhealthyCases: Array<
      [() => Promise<Response>, { variant: string | null; error: string }]
    > = [
      [
        async () =>
          jsonResponse({ ok: false, variant: "tiny", error: "model loading" }),
        { variant: "tiny", error: "model loading" },
      ],
      [
        async () => new Response("err", { status: 502 }),
        { variant: null, error: "HTTP 502" },
      ],
      [
        async () => jsonResponse({ status: "loading", error: null }, 503),
        { variant: null, error: "HTTP 503: loading" },
      ],
      [
        async () => {
          throw new Error("Connection refused");
        },
        { variant: null, error: "Connection refused" },
      ],
    ];

    for (const [fetchFn, expected] of unhealthyCases) {
      const client = createHttpProactiveTriggerClient({
        baseUrl: SIDECAR_URL,
        fetchFn,
      });
      expect(await client.checkHealth()).toMatchObject({
        configured: true,
        available: false,
        ...expected,
      });
    }
  });

  test("checkHealth parses valid camelCase and snake_case defaultThresholds and omits invalid, partial, or unhealthy values", async () => {
    const valid = makeProbs(0.29, 0.455, 0.35, 0.45);

    const camelClient = createHttpProactiveTriggerClient({
      baseUrl: SIDECAR_URL,
      fetchFn: async () =>
        jsonResponse({
          status: "ok",
          variant: "rumodernbert-base",
          defaultThresholds: valid,
        }),
    });
    const camelRes = await camelClient.checkHealth();
    expect(camelRes.defaultThresholds).toEqual(valid);

    const snakeClient = createHttpProactiveTriggerClient({
      baseUrl: SIDECAR_URL,
      fetchFn: async () =>
        jsonResponse({
          status: "ok",
          model_variant: "rumodernbert-base",
          default_thresholds: makeProbs(0, 0.5, 0.25, 1),
        }),
    });
    const snakeRes = await snakeClient.checkHealth();
    expect(snakeRes.defaultThresholds).toEqual(makeProbs(0, 0.5, 0.25, 1));

    const omittedPayloads: unknown[] = [
      // Missing defaultThresholds (legacy sidecar)
      { status: "ok", variant: "tiny" },
      // Partial object
      {
        status: "ok",
        variant: "tiny",
        default_thresholds: { react: 0.3, reply_world: 0.5, reply_memory: 0.4 },
      },
      // Out-of-range (> 1)
      {
        status: "ok",
        variant: "tiny",
        defaultThresholds: makeProbs(1.01, 0.5, 0.4, 0.4),
      },
      // Out-of-range (< 0)
      {
        status: "ok",
        variant: "tiny",
        defaultThresholds: makeProbs(0.3, -0.01, 0.4, 0.4),
      },
      // Non-number value
      {
        status: "ok",
        variant: "tiny",
        defaultThresholds: {
          react: "0.3",
          reply_world: 0.5,
          reply_memory: 0.4,
          reply_social: 0.4,
        },
      },
      // Wrong container type
      {
        status: "ok",
        variant: "tiny",
        defaultThresholds: [0.3, 0.5, 0.4, 0.4],
      },
      // Unhealthy status with otherwise valid default_thresholds
      {
        ok: false,
        variant: "tiny",
        error: "model loading",
        default_thresholds: valid,
      },
    ];

    for (const payload of omittedPayloads) {
      const client = createHttpProactiveTriggerClient({
        baseUrl: SIDECAR_URL,
        fetchFn: async () => jsonResponse(payload),
      });
      const status = await client.checkHealth();
      expect("defaultThresholds" in status).toBe(false);
    }
  });

  test("uses a 10-second default predict timeout to handle CPU-bound sidecars", () => {
    expect(DEFAULT_PROACTIVE_PREDICT_TIMEOUT_MS).toBe(10_000);
  });
});
