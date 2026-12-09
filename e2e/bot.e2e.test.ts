import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ChatThreadStore } from "../src/thread-store.ts";
import { loadE2eConfig } from "./env.ts";
import {
  type RunningLocalBot,
  startLocalBot,
  TelegramTestDriver,
} from "./telegram-driver.ts";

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
  });

  afterAll(async () => {
    if (driver) {
      await driver.close();
    }
    if (runningBot) {
      await runningBot.stop();
    }
  });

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

    const phase1Snapshot = runningBot.store.getPromptSnapshot(threadKey);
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
    const phase2MidSnapshot = runningBot.store.getPromptSnapshot(threadKey);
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

    const finalSnapshot = runningBot.store.getPromptSnapshot(threadKey);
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
});
