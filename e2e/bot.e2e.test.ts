import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import type { ChatThreadStore } from "../src/thread-store.ts";
import { loadE2eConfig } from "./env.ts";
import {
  type RunningLocalBot,
  startLocalBot,
  TelegramTestDriver,
} from "./telegram-driver.ts";

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  chunk.set(Buffer.from(type, "ascii"), 4);
  chunk.set(data, 8);
  view.setUint32(
    8 + data.length,
    crc32(chunk.subarray(4, 8 + data.length)),
    false,
  );
  return chunk;
}

function createFramedPng(
  width: number,
  height: number,
  bg: readonly [number, number, number],
  fg: readonly [number, number, number],
): Uint8Array {
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type

  const minX = Math.floor(width * 0.25);
  const maxX = Math.floor(width * 0.75);
  const minY = Math.floor(height * 0.25);
  const maxY = Math.floor(height * 0.75);

  const rowStride = 1 + width * 3;
  const raw = new Uint8Array(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // filter none
    const inY = y >= minY && y < maxY;
    for (let x = 0; x < width; x += 1) {
      const color = inY && x >= minX && x < maxX ? fg : bg;
      const px = rowStart + 1 + x * 3;
      raw[px] = color[0];
      raw[px + 1] = color[1];
      raw[px + 2] = color[2];
    }
  }

  const compressed = new Uint8Array(deflateSync(raw));
  const chunks = [
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", new Uint8Array(0)),
  ];
  const totalLength = chunks.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function waitForStoreContent(
  store: ChatThreadStore,
  threadKey: string,
  needle: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = store.getPromptSnapshot(threadKey);
    if (snapshot.messages.some((message) => message.content.includes(needle))) {
      return;
    }
    await Bun.sleep(200);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for store content "${needle}" in thread ${threadKey}.`,
  );
}

async function waitForEpoch(
  store: ChatThreadStore,
  threadKey: string,
  minEpoch: number,
  timeoutMs = 45_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = store.getPromptSnapshot(threadKey);
    if (snapshot.epoch >= minEpoch) {
      return snapshot;
    }
    await Bun.sleep(200);
  }
  const latest = store.getPromptSnapshot(threadKey);
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for epoch >= ${minEpoch} in thread ${threadKey} (current epoch=${latest.epoch}).`,
  );
}

async function sendPassiveBatch(
  driver: TelegramTestDriver,
  store: ChatThreadStore,
  chatId: number,
  messages: readonly string[],
  finalNeedle: string,
): Promise<void> {
  for (const [index, text] of messages.entries()) {
    if (index > 0) {
      await Bun.sleep(400);
    }
    await driver.sendPassive(text, { chatId });
  }
  await waitForStoreContent(store, String(chatId), finalNeedle);
}

function buildChatterMessage(marker: string, topic: string): string {
  return `Casual small talk (${marker}): ${topic} Nothing important was decided here, just passing time comparing desk lamps, rainy weather forecasts, afternoon tea flavors, keyboard acoustics, weekend hiking trails, coffee grinder settings, notebook paper weights, train schedules, chair ergonomics, monitor stands, desk plants, and lunch ideas around the office.`;
}

describe("Telegram + OpenRouter E2E", () => {
  let runningBot: RunningLocalBot | null = null;
  let driver: TelegramTestDriver | null = null;
  let groupChatId: number | undefined;
  let firstReplyId: number | undefined;

  beforeAll(async () => {
    const config = loadE2eConfig();
    runningBot = await startLocalBot(config, {
      storeOptions: {
        maxContextChars: 1_400,
        retainContextChars: 350,
        maxSummaryChars: 650,
        maxRecentSummaries: 2,
      },
    });

    expect(runningBot.botInfo.can_join_groups).toBe(true);
    expect(runningBot.botInfo.can_read_all_group_messages).toBe(true);

    driver = new TelegramTestDriver(config);
    await driver.connect(runningBot.username);

    const group = await driver.ensureTestGroup(config.telegramTestChatId);
    groupChatId = group.chatId;
    console.log(
      `Using E2E test group "${group.title}" (${group.chatId}, ${group.created ? "created" : "reused"}, settingsUpdated=${runningBot.settingsUpdated})`,
    );
  }, 30_000);

  afterAll(async () => {
    if (driver) {
      await driver.close();
    }
    if (runningBot) {
      await runningBot.stop();
    }
  }, 15_000);

  test("ignores private direct messages", async () => {
    if (!driver) {
      throw new Error("Driver not initialized.");
    }

    await driver.expectNoReply("Hello in DM", { waitMs: 4_000 });
  }, 15_000);

  test("stores passive group messages silently without replying", async () => {
    if (!driver || groupChatId === undefined) {
      throw new Error("Group E2E prerequisites are not initialized.");
    }

    await driver.expectNoReply(
      "Andrey says: remember the secret code word PINEAPPLE.",
      { chatId: groupChatId, waitMs: 4_000 },
    );
  }, 15_000);

  test("responds to @mention in group using earlier passive message context", async () => {
    if (!driver || !runningBot || groupChatId === undefined) {
      throw new Error("Group E2E prerequisites are not initialized.");
    }

    const mentionReply = await driver.sendAndWait(
      `@${runningBot.username} Boris asking: what secret code word did Andrey just share? Reply with only that word.`,
      { chatId: groupChatId, timeoutMs: 45_000 },
    );

    expect(mentionReply.sawTyping).toBe(true);
    expect(mentionReply.messages.length).toBeGreaterThanOrEqual(1);
    const firstText = mentionReply.messages.map((m) => m.text).join("\n");
    expect(firstText.toUpperCase()).toContain("PINEAPPLE");

    firstReplyId = mentionReply.messages[0]?.id;
    expect(firstReplyId).toBeDefined();
  }, 60_000);

  test("responds to direct reply to bot message with conversation context", async () => {
    if (!driver || groupChatId === undefined || firstReplyId === undefined) {
      throw new Error("Follow-up E2E prerequisites are not initialized.");
    }

    const followUp = await driver.sendAndWait(
      "Repeat that same secret code word in lowercase only.",
      {
        chatId: groupChatId,
        replyToMessageId: firstReplyId,
        timeoutMs: 45_000,
      },
    );

    expect(followUp.sawTyping).toBe(true);
    expect(followUp.messages.length).toBeGreaterThanOrEqual(1);
    const followUpText = followUp.messages.map((m) => m.text).join("\n");
    expect(followUpText.toLowerCase()).toContain("pineapple");
  }, 60_000);

  test("compacts older context into Tier 1 episodes and folds into Tier 2 archive", async () => {
    if (!driver || !runningBot || groupChatId === undefined) {
      throw new Error("Compaction E2E prerequisites are not initialized.");
    }

    const threadKey = String(groupChatId);
    const evictedFillerPhrase =
      "chartreuse polka-dot umbrella near the east bicycle rack on Tuesday";

    // Phase 1: trigger first semantic compaction (Tier 1 episode).
    await sendPassiveBatch(
      driver,
      runningBot.store,
      groupChatId,
      [
        `Project Aurora final settled decision: the release city is REYKJAVIK and the approved budget is 42000 EUR. Casual small talk: someone left a ${evictedFillerPhrase}.`,
        buildChatterMessage(
          "p1-a",
          "everyone is chatting about morning espresso beans.",
        ),
        buildChatterMessage(
          "p1-b",
          "people are comparing bicycle commute routes today.",
        ),
        buildChatterMessage(
          "p1-c",
          "folks are debating whether afternoon clouds will clear [e2e-p1-done].",
        ),
      ],
      "[e2e-p1-done]",
    );

    const phase1Reply = await driver.sendAndWait(
      `@${runningBot.username} Quick question about our earlier notes: what release city was decided for Project Aurora? Reply with only the city name.`,
      { chatId: groupChatId, timeoutMs: 45_000 },
    );

    const phase1Snapshot = await waitForEpoch(runningBot.store, threadKey, 2);
    const phase1Memory = phase1Snapshot.messages[0]?.content ?? "";
    const phase1ReplyText = phase1Reply.messages.map((m) => m.text).join("\n");
    const memoryEndMarker = "[End of conversation memory]";
    const phase1MemoryEnd = phase1Memory.indexOf(memoryEndMarker);
    const phase1RawTail =
      phase1MemoryEnd >= 0
        ? [
            phase1Memory.slice(phase1MemoryEnd + memoryEndMarker.length),
            ...phase1Snapshot.messages.slice(1).map((m) => m.content),
          ].join("\n")
        : phase1Snapshot.messages.map((m) => m.content).join("\n");

    expect(phase1Snapshot.epoch).toBeGreaterThanOrEqual(2);
    expect(phase1Memory).toContain("[Conversation memory");
    expect(phase1Memory).toContain("[Recent episodes (oldest to newest)]");
    expect(phase1RawTail).not.toContain(evictedFillerPhrase);
    expect(phase1ReplyText.toUpperCase()).toContain("REYKJAVIK");

    // Phase 2 (batch 1): trigger a second Tier 1 episode.
    await sendPassiveBatch(
      driver,
      runningBot.store,
      groupChatId,
      [
        "Phase 2 final settled decision: the official codename for Phase 2 is COBALT. This keeps Project Aurora unchanged.",
        buildChatterMessage(
          "p2-a",
          "someone brought fresh sourdough pastries to the breakroom.",
        ),
        buildChatterMessage(
          "p2-b",
          "everyone is discussing favorite mechanical keyboard switches.",
        ),
        buildChatterMessage(
          "p2-c",
          "people are trading podcast recommendations for the weekend [e2e-p2-b1-done].",
        ),
      ],
      "[e2e-p2-b1-done]",
    );

    const phase2MidReply = await driver.sendAndWait(
      `@${runningBot.username} Quick check on our latest notes: what is the official codename for Phase 2? Reply with only the codename.`,
      { chatId: groupChatId, timeoutMs: 45_000 },
    );
    const phase2MidSnapshot = await waitForEpoch(
      runningBot.store,
      threadKey,
      3,
    );
    const phase2MidText = phase2MidReply.messages.map((m) => m.text).join("\n");
    expect(phase2MidSnapshot.epoch).toBeGreaterThanOrEqual(3);
    expect(phase2MidText.toUpperCase()).toContain("COBALT");

    // Phase 2 (batch 2): trigger progressive Tier 1 -> Tier 2 coarse archive folding.
    await sendPassiveBatch(
      driver,
      runningBot.store,
      groupChatId,
      [
        "Phase 3 final settled decision: the conference venue for Phase 3 is KYOTO. Project Aurora and Phase 2 remain unchanged.",
        buildChatterMessage(
          "p2-d",
          "someone noticed the potted fern by the window grew a new leaf.",
        ),
        buildChatterMessage(
          "p2-e",
          "people are comparing noise-canceling headphones for train travel.",
        ),
        buildChatterMessage(
          "p2-f",
          "everyone is picking a playlist for Friday afternoon cleanup [e2e-p2-b2-done].",
        ),
      ],
      "[e2e-p2-b2-done]",
    );

    const phase2FinalReply = await driver.sendAndWait(
      `@${runningBot.username} Final memory check: what were the Project Aurora release city and the Phase 2 codename? Reply with "<city> / <codename>".`,
      { chatId: groupChatId, timeoutMs: 60_000 },
    );

    const finalSnapshot = await waitForEpoch(runningBot.store, threadKey, 4);
    const finalMemory = finalSnapshot.messages[0]?.content ?? "";
    const finalReplyText = phase2FinalReply.messages
      .map((m) => m.text)
      .join("\n");

    console.log(
      `Compaction E2E snapshot: epoch=${finalSnapshot.epoch}, phase1Reply=${JSON.stringify(phase1ReplyText)}, phase2MidReply=${JSON.stringify(phase2MidText)}, finalReply=${JSON.stringify(finalReplyText)}`,
    );

    expect(finalSnapshot.epoch).toBeGreaterThanOrEqual(4);
    expect(finalMemory).toContain("[Conversation memory");
    expect(finalMemory).toContain("[Earlier background]");
    expect(finalMemory).toContain("[Recent episodes (oldest to newest)]");
    expect(finalReplyText.toUpperCase()).toContain("REYKJAVIK");
    expect(finalReplyText.toUpperCase()).toContain("COBALT");
  }, 180_000);

  test("responds to single photo with @mention in caption", async () => {
    if (!driver || !runningBot || groupChatId === undefined) {
      throw new Error("Photo E2E prerequisites are not initialized.");
    }

    const redSquarePng = createFramedPng(
      256,
      256,
      [255, 255, 255],
      [220, 20, 20],
    );
    const reply = await driver.sendPhotoAndWait(redSquarePng, {
      chatId: groupChatId,
      fileName: "red.png",
      caption: `@${runningBot.username} What color is the inner square in this image? Reply with just the color name.`,
      timeoutMs: 60_000,
    });

    expect(reply.sawTyping).toBe(true);
    expect(reply.messages.length).toBeGreaterThanOrEqual(1);
    const replyText = reply.messages.map((m) => m.text).join("\n");
    expect(replyText.toLowerCase()).toContain("red");
  }, 75_000);

  test("aggregates multi-photo album and responds once naming both colors", async () => {
    if (!driver || !runningBot || groupChatId === undefined) {
      throw new Error("Album E2E prerequisites are not initialized.");
    }

    const redSquarePng = createFramedPng(
      256,
      256,
      [255, 255, 255],
      [220, 20, 20],
    );
    const blueSquarePng = createFramedPng(
      256,
      256,
      [255, 255, 255],
      [20, 60, 230],
    );
    const reply = await driver.sendAlbumAndWait(
      [
        {
          photo: redSquarePng,
          fileName: "first-red.png",
          caption: `@${runningBot.username} What are the colors of the inner squares in these two images in order? Reply with both color names.`,
        },
        {
          photo: blueSquarePng,
          fileName: "second-blue.png",
        },
      ],
      {
        chatId: groupChatId,
        timeoutMs: 60_000,
      },
    );

    expect(reply.sawTyping).toBe(true);
    expect(reply.messages).toHaveLength(1);
    const replyText = reply.messages
      .map((m) => m.text)
      .join("\n")
      .toLowerCase();
    expect(replyText).toContain("red");
    expect(replyText).toContain("blue");
  }, 75_000);

  test("replies with a native Telegram Rich Message for structured responses", async () => {
    if (!driver || !runningBot || groupChatId === undefined) {
      throw new Error("Rich message E2E prerequisites are not initialized.");
    }

    const reply = await driver.sendAndWait(
      `@${runningBot.username} Format your reply using a Markdown heading titled "Status Check", a bullet list with two items ("Database" in bold and "Cache" in bold), and a short \`ts\` fenced code block containing \`const ready = true;\`.`,
      { chatId: groupChatId, timeoutMs: 45_000 },
    );

    expect(reply.sawTyping).toBe(true);
    expect(reply.messages.length).toBeGreaterThanOrEqual(1);
    const first = reply.messages[0]!;
    expect(first.isRichMessage).toBe(true);
    expect(first.richBlockKinds.length).toBeGreaterThan(0);

    const fullText = reply.messages.map((m) => m.text).join("\n");
    expect(fullText.trim().length).toBeGreaterThan(0);
    expect(fullText).toContain("Status Check");
    expect(fullText).toContain("Database");
    expect(fullText).toContain("Cache");
    expect(fullText).toContain("const ready = true");
  }, 60_000);
});
