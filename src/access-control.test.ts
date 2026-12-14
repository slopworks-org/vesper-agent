import { describe, expect, test } from "bun:test";
import {
  type AccessPolicy,
  type AccessTarget,
  isAccessAllowed,
  isChatAllowed,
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

describe("isAccessAllowed", () => {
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
    expect(isAccessAllowed(undefined, normalUserTarget)).toBe(true);
    const emptyPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [],
    };
    expect(isAccessAllowed(emptyPolicy, normalUserTarget)).toBe(true);
    expect(isAccessAllowed(emptyPolicy, otherChatTarget)).toBe(true);
    expect(isAccessAllowed(emptyPolicy, anonAdminTarget)).toBe(true);
    expect(isAccessAllowed(emptyPolicy, linkedChannelTarget)).toBe(true);
    expect(isAccessAllowed(emptyPolicy, channelBotTarget)).toBe(true);
    expect(isAccessAllowed(emptyPolicy, missingFromTarget)).toBe(true);
  });

  test("restricts only group chats when allowedUserIds is empty", () => {
    const chatOnlyPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [],
    };
    expect(isAccessAllowed(chatOnlyPolicy, normalUserTarget)).toBe(true);
    expect(isAccessAllowed(chatOnlyPolicy, otherUserTarget)).toBe(true);
    expect(isAccessAllowed(chatOnlyPolicy, anonAdminTarget)).toBe(true);
    expect(isAccessAllowed(chatOnlyPolicy, linkedChannelTarget)).toBe(true);
    expect(isAccessAllowed(chatOnlyPolicy, channelBotTarget)).toBe(true);
    expect(isAccessAllowed(chatOnlyPolicy, missingFromTarget)).toBe(true);
    expect(isAccessAllowed(chatOnlyPolicy, otherChatTarget)).toBe(false);
  });

  test("restricts only verified human users across all chats when allowedChatIds is empty", () => {
    const userOnlyPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [101],
    };
    expect(isAccessAllowed(userOnlyPolicy, normalUserTarget)).toBe(true);
    expect(isAccessAllowed(userOnlyPolicy, otherChatTarget)).toBe(true);
    expect(isAccessAllowed(userOnlyPolicy, otherUserTarget)).toBe(false);
    expect(isAccessAllowed(userOnlyPolicy, anonAdminTarget)).toBe(false);
    expect(isAccessAllowed(userOnlyPolicy, linkedChannelTarget)).toBe(false);
    expect(isAccessAllowed(userOnlyPolicy, channelBotTarget)).toBe(false);
    expect(isAccessAllowed(userOnlyPolicy, missingFromTarget)).toBe(false);
  });

  test("requires BOTH chat and verified user match when both lists are non-empty", () => {
    const combinedPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
    };
    expect(isAccessAllowed(combinedPolicy, normalUserTarget)).toBe(true);
    expect(isAccessAllowed(combinedPolicy, otherUserTarget)).toBe(false);
    expect(isAccessAllowed(combinedPolicy, otherChatTarget)).toBe(false);
    expect(isAccessAllowed(combinedPolicy, anonAdminTarget)).toBe(false);
    expect(isAccessAllowed(combinedPolicy, linkedChannelTarget)).toBe(false);
    expect(isAccessAllowed(combinedPolicy, channelBotTarget)).toBe(false);
    expect(isAccessAllowed(combinedPolicy, missingFromTarget)).toBe(false);
  });

  test("denies synthetic/sender_chat senders even if synthetic IDs are configured in allowedUserIds", () => {
    const policyWithSyntheticIds: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [777_000, 136_817_688, 1_087_968_824],
    };
    expect(isAccessAllowed(policyWithSyntheticIds, anonAdminTarget)).toBe(
      false,
    );
    expect(isAccessAllowed(policyWithSyntheticIds, linkedChannelTarget)).toBe(
      false,
    );
    expect(isAccessAllowed(policyWithSyntheticIds, channelBotTarget)).toBe(
      false,
    );
    expect(
      isAccessAllowed(policyWithSyntheticIds, {
        chat: { id: -1001 },
        from: { id: 1_087_968_824 },
      }),
    ).toBe(false);
  });
});
