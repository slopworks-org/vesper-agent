import { describe, expect, test } from "bun:test";
import {
  buildProactiveReactionPrompt,
  buildProactiveReplyGuidance,
  formatProactiveCooldownReason,
  getProactiveActionCategory,
  isProactiveSkipResponse,
  PROACTIVE_REACTION_EMOJIS,
  PROACTIVE_SKIP_SENTINEL,
  parseReactionChoice,
} from "./proactive-live.ts";
import type { ProactiveWindowMessage } from "./proactive-trigger.ts";

describe("proactive-live helpers", () => {
  test("parseReactionChoice accepts allowlisted emojis, normalizes wrappers and VS16, and rejects invalid outputs", () => {
    expect(PROACTIVE_REACTION_EMOJIS.length).toBeGreaterThanOrEqual(24);
    expect(parseReactionChoice("🔥")).toBe("🔥");
    expect(parseReactionChoice("  👍  ")).toBe("👍");
    expect(parseReactionChoice("`🎉`")).toBe("🎉");
    expect(parseReactionChoice('"😎"')).toBe("😎");
    expect(parseReactionChoice("'🫡'")).toBe("🫡");
    // Normalizes U+FE0F variation selector to Telegram API base form
    expect(parseReactionChoice("❤")).toBe("❤");
    expect(parseReactionChoice("❤️")).toBe("❤");
    expect(parseReactionChoice("⚡️")).toBe("⚡");

    expect(parseReactionChoice("NONE")).toBeNull();
    expect(parseReactionChoice("none")).toBeNull();
    expect(parseReactionChoice(" `None` ")).toBeNull();
    expect(parseReactionChoice("")).toBeNull();
    expect(parseReactionChoice("   ")).toBeNull();
    // Multi-emoji, prose, or non-allowlisted emoji rejected
    expect(parseReactionChoice("👍🔥")).toBeNull();
    expect(parseReactionChoice("I choose 🔥")).toBeNull();
    expect(parseReactionChoice("🚀")).toBeNull();
    expect(parseReactionChoice("🔥!")).toBeNull();
  });

  test("isProactiveSkipResponse matches empty strings and exact [[SKIP]] case-insensitively", () => {
    expect(isProactiveSkipResponse("")).toBe(true);
    expect(isProactiveSkipResponse("   \n\t  ")).toBe(true);
    expect(isProactiveSkipResponse(PROACTIVE_SKIP_SENTINEL)).toBe(true);
    expect(isProactiveSkipResponse("  [[skip]]  ")).toBe(true);
    expect(isProactiveSkipResponse("[[Skip]]")).toBe(true);

    expect(isProactiveSkipResponse("Sure, here's the answer")).toBe(false);
    expect(isProactiveSkipResponse("[[SKIP]] actually nevermind")).toBe(false);
    expect(isProactiveSkipResponse("SKIP")).toBe(false);
  });

  test("buildProactiveReplyGuidance includes action-specific hint, sanitized target info, and skip sentinel", () => {
    const world = buildProactiveReplyGuidance(
      "reply_world",
      "Alice\nAdmin",
      'How does "WAL" checkpointing work?',
    );
    expect(world.startsWith("\n\n[Internal guidance")).toBe(true);
    expect(world).toContain("Alice Admin");
    expect(world).toContain('\\"WAL\\"');
    expect(world).toContain("factual answer");
    expect(world).toContain(PROACTIVE_SKIP_SENTINEL);

    const memory = buildProactiveReplyGuidance(
      "reply_memory",
      "Bob",
      "What did we decide yesterday?",
    );
    expect(memory).toContain("earlier in this chat's history");
    expect(memory).toContain(PROACTIVE_SKIP_SENTINEL);

    const social = buildProactiveReplyGuidance(
      "reply_social",
      "Cara",
      "Deploying on Friday with no coffee",
    );
    expect(social).toContain("witty, or empathetic remark");
    expect(social).toContain(PROACTIVE_SKIP_SENTINEL);
  });

  test("buildProactiveReactionPrompt formats context window, marks target message, and lists allowed emojis", () => {
    const messages: ProactiveWindowMessage[] = [
      {
        msgId: 1,
        ts: 1_700_000_000,
        senderId: "101",
        text: "Just shipped v1.0!",
        isBot: false,
      },
      {
        msgId: 2,
        ts: 1_700_000_005,
        senderId: "bot",
        text: "Congrats!",
        isBot: true,
      },
      {
        msgId: 3,
        ts: 1_700_000_010,
        senderId: "102",
        text: "Zero bugs in prod so far",
        isBot: false,
        media: "photo",
      },
    ];
    const prompt = buildProactiveReactionPrompt(messages, messages[2]!);
    expect(prompt).toContain("[user 101]: Just shipped v1.0!");
    expect(prompt).toContain("[bot]: Congrats!");
    expect(prompt).toContain(
      ">>> TARGET [user 102 [photo]]: Zero bugs in prod so far",
    );
    expect(prompt).toContain(PROACTIVE_REACTION_EMOJIS.join(" "));
    expect(prompt).toContain("NONE");

    // Appends target if absent from window
    const separateTarget: ProactiveWindowMessage = {
      msgId: 99,
      ts: 1_700_000_020,
      senderId: "103",
      text: "Extra target",
      isBot: false,
    };
    const promptWithAppended = buildProactiveReactionPrompt(
      messages.slice(0, 1),
      separateTarget,
    );
    expect(promptWithAppended).toContain(">>> TARGET [user 103]: Extra target");
  });

  test("cooldown category and reason formatters behave consistently", () => {
    expect(getProactiveActionCategory("react")).toBe("react");
    expect(getProactiveActionCategory("reply_world")).toBe("reply");
    expect(getProactiveActionCategory("reply_memory")).toBe("reply");
    expect(getProactiveActionCategory("reply_social")).toBe("reply");

    expect(formatProactiveCooldownReason("react", 12 * 60_000)).toBe(
      "React cooldown (12m left)",
    );
    expect(formatProactiveCooldownReason("reply", 23.2 * 60_000)).toBe(
      "Reply cooldown (24m left)",
    );
    expect(formatProactiveCooldownReason("react", 1_000)).toBe(
      "React cooldown (1m left)",
    );
  });
});
