import { describe, expect, test } from "bun:test";
import {
  type AccessPolicy,
  type AccessTarget,
  isChatAllowed,
  isReplyAllowed,
  isUserAllowed,
  resolveVerifiedSenderUserId,
  SYNTHETIC_TELEGRAM_SENDER_IDS,
} from "./access-control.ts";

describe("resolveVerifiedSenderUserId", () => {
  test("returns positive safe integer user IDs when sender_chat is absent", () => {
    expect(resolveVerifiedSenderUserId({ from: { id: 123_456 } })).toBe(
      123_456,
    );
  });

  test("returns undefined when sender_chat is present even if from.id looks positive", () => {
    expect(
      resolveVerifiedSenderUserId({
        from: { id: 123_456 },
        sender_chat: { id: -1001, type: "supergroup", title: "Group" },
      }),
    ).toBeUndefined();
  });

  test("returns undefined for synthetic Telegram proxy sender IDs", () => {
    for (const syntheticId of [777_000, 136_817_688, 1_087_968_824]) {
      expect(SYNTHETIC_TELEGRAM_SENDER_IDS.has(syntheticId)).toBe(true);
      expect(
        resolveVerifiedSenderUserId({ from: { id: syntheticId } }),
      ).toBeUndefined();
    }
  });

  test("returns undefined for missing from, non-positive IDs, and unsafe integers", () => {
    expect(resolveVerifiedSenderUserId({})).toBeUndefined();
    expect(resolveVerifiedSenderUserId({ from: {} })).toBeUndefined();
    expect(resolveVerifiedSenderUserId({ from: { id: 0 } })).toBeUndefined();
    expect(resolveVerifiedSenderUserId({ from: { id: -42 } })).toBeUndefined();
    expect(resolveVerifiedSenderUserId({ from: { id: 12.5 } })).toBeUndefined();
    expect(
      resolveVerifiedSenderUserId({
        from: { id: Number.MAX_SAFE_INTEGER + 1 },
      }),
    ).toBeUndefined();
  });
});

describe("isChatAllowed and isUserAllowed", () => {
  test("allows any chat or user when list is empty or undefined", () => {
    expect(isChatAllowed(undefined, -1001)).toBe(true);
    expect(isChatAllowed([], -1001)).toBe(true);
    expect(isChatAllowed([-1001], -1001)).toBe(true);
    expect(isChatAllowed([-1001], -1002)).toBe(false);

    expect(isUserAllowed(undefined, undefined)).toBe(true);
    expect(isUserAllowed([], undefined)).toBe(true);
    expect(isUserAllowed([42], 42)).toBe(true);
    expect(isUserAllowed([42], 99)).toBe(false);
    expect(isUserAllowed([42], undefined)).toBe(false);
    expect(isUserAllowed([1_087_968_824], 1_087_968_824)).toBe(false);
  });
});

describe("isReplyAllowed", () => {
  const normalUserTarget: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 101 },
  };
  const otherUserTarget: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 202 },
  };
  const otherChatTarget: AccessTarget = {
    chat: { id: -2002 },
    from: { id: 101 },
  };
  const anonAdminTarget: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 1_087_968_824 },
    sender_chat: { id: -1001 },
  };
  const linkedChannelTarget: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 777_000 },
    sender_chat: { id: -9001 },
  };
  const channelBotTarget: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 136_817_688 },
    sender_chat: { id: -9002 },
  };
  const missingFromTarget: AccessTarget = {
    chat: { id: -1001 },
  };

  test("allows everything when policy is undefined or both lists are empty", () => {
    expect(isReplyAllowed(undefined, normalUserTarget)).toBe(true);
    const emptyPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [],
    };
    expect(isReplyAllowed(emptyPolicy, normalUserTarget)).toBe(true);
    expect(isReplyAllowed(emptyPolicy, otherChatTarget)).toBe(true);
    expect(isReplyAllowed(emptyPolicy, anonAdminTarget)).toBe(true);
    expect(isReplyAllowed(emptyPolicy, linkedChannelTarget)).toBe(true);
    expect(isReplyAllowed(emptyPolicy, channelBotTarget)).toBe(true);
    expect(isReplyAllowed(emptyPolicy, missingFromTarget)).toBe(true);
  });

  test("restricts only group chats when allowedUserIds is empty", () => {
    const chatOnlyPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [],
    };
    expect(isReplyAllowed(chatOnlyPolicy, normalUserTarget)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, otherUserTarget)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, anonAdminTarget)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, linkedChannelTarget)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, channelBotTarget)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, missingFromTarget)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, otherChatTarget)).toBe(false);
  });

  test("restricts only verified human users across all chats when allowedChatIds is empty", () => {
    const userOnlyPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [101],
    };
    expect(isReplyAllowed(userOnlyPolicy, normalUserTarget)).toBe(true);
    expect(isReplyAllowed(userOnlyPolicy, otherChatTarget)).toBe(true);
    expect(isReplyAllowed(userOnlyPolicy, otherUserTarget)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, anonAdminTarget)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, linkedChannelTarget)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, channelBotTarget)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, missingFromTarget)).toBe(false);
  });

  test("requires BOTH chat and verified user match when both lists are non-empty", () => {
    const combinedPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
    };
    expect(isReplyAllowed(combinedPolicy, normalUserTarget)).toBe(true);
    expect(isReplyAllowed(combinedPolicy, otherUserTarget)).toBe(false);
    expect(isReplyAllowed(combinedPolicy, otherChatTarget)).toBe(false);
    expect(isReplyAllowed(combinedPolicy, anonAdminTarget)).toBe(false);
    expect(isReplyAllowed(combinedPolicy, linkedChannelTarget)).toBe(false);
    expect(isReplyAllowed(combinedPolicy, channelBotTarget)).toBe(false);
    expect(isReplyAllowed(combinedPolicy, missingFromTarget)).toBe(false);
  });

  test("denies synthetic/sender_chat senders even if synthetic IDs are configured in allowedUserIds", () => {
    const policyWithSyntheticIds: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [777_000, 136_817_688, 1_087_968_824],
    };
    expect(isReplyAllowed(policyWithSyntheticIds, anonAdminTarget)).toBe(false);
    expect(isReplyAllowed(policyWithSyntheticIds, linkedChannelTarget)).toBe(
      false,
    );
    expect(isReplyAllowed(policyWithSyntheticIds, channelBotTarget)).toBe(
      false,
    );
    expect(
      isReplyAllowed(policyWithSyntheticIds, {
        chat: { id: -1001 },
        from: { id: 1_087_968_824 },
      }),
    ).toBe(false);
  });
});
