import { describe, expect, test } from "bun:test";
import {
  type AccessPolicy,
  type AccessTarget,
  isChatAllowed,
  isGuestReplyAllowed,
  isReplyAllowed,
  isUserAllowed,
  resolveChatAccessRule,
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

describe("isChatAllowed, isUserAllowed, and resolveChatAccessRule", () => {
  test("allows any chat when allowedChatIds is empty/undefined and enforces membership otherwise", () => {
    expect(isChatAllowed(undefined, -1001)).toBe(true);
    expect(isChatAllowed([], -1001)).toBe(true);
    expect(isChatAllowed([-1001], -1001)).toBe(true);
    expect(isChatAllowed([-1001], -2002)).toBe(false);
  });

  test("evaluates user allowlist membership strictly for verified human IDs", () => {
    expect(isUserAllowed(undefined, undefined)).toBe(true);
    expect(isUserAllowed([], undefined)).toBe(true);
    expect(isUserAllowed([42], 42)).toBe(true);
    expect(isUserAllowed([42], 99)).toBe(false);
    expect(isUserAllowed([42], undefined)).toBe(false);
    expect(isUserAllowed([1_087_968_824], 1_087_968_824)).toBe(false);
  });

  test("resolves per-chat rules and ignores orphaned or empty-allowlist entries", () => {
    expect(resolveChatAccessRule(undefined, -1001)).toEqual({ mode: "global" });
    expect(
      resolveChatAccessRule(
        {
          allowedChatIds: [],
          chatAccessRules: { "-1001": { mode: "all" } },
        },
        -1001,
      ),
    ).toEqual({ mode: "global" });
    expect(
      resolveChatAccessRule(
        {
          allowedChatIds: [-1001],
          chatAccessRules: {
            "-1001": { mode: "allowlist", userIds: [] },
            "-2002": { mode: "all" },
          },
        },
        -1001,
      ),
    ).toEqual({ mode: "global" });
    expect(
      resolveChatAccessRule(
        {
          allowedChatIds: [-1001],
          chatAccessRules: { "-2002": { mode: "all" } },
        },
        -2002,
      ),
    ).toEqual({ mode: "global" });
    expect(
      resolveChatAccessRule(
        {
          allowedChatIds: [-1001],
          chatAccessRules: { "-1001": { mode: "all" } },
        },
        -1001,
      ),
    ).toEqual({ mode: "all" });
    expect(
      resolveChatAccessRule(
        {
          allowedChatIds: [-1001],
          chatAccessRules: { "-1001": { mode: "allowlist", userIds: [202] } },
        },
        -1001,
      ),
    ).toEqual({ mode: "allowlist", userIds: [202] });
  });
});

describe("isReplyAllowed (mandatory group gate + 3 per-chat modes)", () => {
  const user101InChat1: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 101 },
  };
  const user202InChat1: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 202 },
  };
  const user303InChat1: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 303 },
  };
  const user101InChat2: AccessTarget = {
    chat: { id: -2002 },
    from: { id: 101 },
  };
  const user202InChat2: AccessTarget = {
    chat: { id: -2002 },
    from: { id: 202 },
  };
  const anonAdminInChat1: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 1_087_968_824 },
    sender_chat: { id: -1001 },
  };
  const anonAdminInChat2: AccessTarget = {
    chat: { id: -2002 },
    from: { id: 1_087_968_824 },
    sender_chat: { id: -2002 },
  };
  const linkedChannelInChat1: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 777_000 },
    sender_chat: { id: -9001 },
  };
  const channelBotInChat1: AccessTarget = {
    chat: { id: -1001 },
    from: { id: 136_817_688 },
    sender_chat: { id: -9002 },
  };
  const missingFromInChat1: AccessTarget = {
    chat: { id: -1001 },
  };

  test("allows everything in open mode (undefined policy or both lists empty), ignoring orphaned rules", () => {
    expect(isReplyAllowed(undefined, user101InChat1)).toBe(true);
    const openPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [],
      chatAccessRules: { "-1001": { mode: "allowlist", userIds: [202] } },
    };
    expect(isReplyAllowed(openPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, user303InChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, user101InChat2)).toBe(true);
    expect(isReplyAllowed(openPolicy, anonAdminInChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, linkedChannelInChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, channelBotInChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, missingFromInChat1)).toBe(true);
  });

  test("always blocks unlisted chats even for global allowed users or orphaned rules", () => {
    const policy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
      chatAccessRules: {
        "-2002": { mode: "all" },
      },
    };
    expect(isReplyAllowed(policy, user101InChat2)).toBe(false);
    expect(isReplyAllowed(policy, user202InChat2)).toBe(false);
    expect(isReplyAllowed(policy, anonAdminInChat2)).toBe(false);
  });

  test("defaults allowed chats to mode=global (follows allowedUserIds)", () => {
    // Global list empty -> allows everyone in allowed chat -1001
    const chatOnlyPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [],
      chatAccessRules: {},
    };
    expect(isReplyAllowed(chatOnlyPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, user202InChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, anonAdminInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, linkedChannelInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, channelBotInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, missingFromInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, user101InChat2)).toBe(false);

    // Global list non-empty -> only verified global users in allowed chat -1001
    const globalPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
      chatAccessRules: {},
    };
    expect(isReplyAllowed(globalPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(globalPolicy, user202InChat1)).toBe(false);
    expect(isReplyAllowed(globalPolicy, anonAdminInChat1)).toBe(false);
    expect(isReplyAllowed(globalPolicy, linkedChannelInChat1)).toBe(false);
    expect(isReplyAllowed(globalPolicy, channelBotInChat1)).toBe(false);
    expect(isReplyAllowed(globalPolicy, missingFromInChat1)).toBe(false);
    expect(isReplyAllowed(globalPolicy, user101InChat2)).toBe(false);
  });

  test("ignores orphaned chatAccessRules when allowedChatIds is empty and global allowedUserIds is set", () => {
    const userOnlyPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [101],
      chatAccessRules: {
        "-1001": { mode: "all" },
        "-2002": { mode: "allowlist", userIds: [202] },
      },
    };
    expect(isReplyAllowed(userOnlyPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(userOnlyPolicy, user101InChat2)).toBe(true);
    expect(isReplyAllowed(userOnlyPolicy, user202InChat1)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, user202InChat2)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, anonAdminInChat1)).toBe(false);
  });

  test("mode=all overrides global allowedUserIds for an allowed chat (allowing all senders including anon/channel)", () => {
    const allInChatPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
      chatAccessRules: {
        "-1001": { mode: "all" },
      },
    };
    expect(isReplyAllowed(allInChatPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(allInChatPolicy, user202InChat1)).toBe(true);
    expect(isReplyAllowed(allInChatPolicy, user303InChat1)).toBe(true);
    expect(isReplyAllowed(allInChatPolicy, anonAdminInChat1)).toBe(true);
    expect(isReplyAllowed(allInChatPolicy, linkedChannelInChat1)).toBe(true);
    expect(isReplyAllowed(allInChatPolicy, channelBotInChat1)).toBe(true);
    expect(isReplyAllowed(allInChatPolicy, missingFromInChat1)).toBe(true);
    expect(isReplyAllowed(allInChatPolicy, user101InChat2)).toBe(false);
  });

  test("mode=allowlist allows verified users in global allowedUserIds OR per-chat userIds", () => {
    const additivePolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
      chatAccessRules: {
        "-1001": { mode: "allowlist", userIds: [202] },
      },
    };
    expect(isReplyAllowed(additivePolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(additivePolicy, user202InChat1)).toBe(true);
    expect(isReplyAllowed(additivePolicy, user303InChat1)).toBe(false);
    expect(isReplyAllowed(additivePolicy, anonAdminInChat1)).toBe(false);
    expect(isReplyAllowed(additivePolicy, linkedChannelInChat1)).toBe(false);
    expect(isReplyAllowed(additivePolicy, channelBotInChat1)).toBe(false);
    expect(isReplyAllowed(additivePolicy, missingFromInChat1)).toBe(false);
    expect(isReplyAllowed(additivePolicy, user101InChat2)).toBe(false);

    // When global allowedUserIds is empty, mode=allowlist restricts to per-chat userIds only
    const perChatOnlyPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [],
      chatAccessRules: {
        "-1001": { mode: "allowlist", userIds: [202] },
      },
    };
    expect(isReplyAllowed(perChatOnlyPolicy, user202InChat1)).toBe(true);
    expect(isReplyAllowed(perChatOnlyPolicy, user101InChat1)).toBe(false);
    expect(isReplyAllowed(perChatOnlyPolicy, anonAdminInChat1)).toBe(false);
  });

  test("denies synthetic/sender_chat senders even if synthetic IDs appear in global or per-chat allowlists", () => {
    const syntheticIds = [777_000, 136_817_688, 1_087_968_824];
    const policyWithSyntheticIds: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: syntheticIds,
      chatAccessRules: {
        "-1001": { mode: "allowlist", userIds: syntheticIds },
      },
    };
    expect(isReplyAllowed(policyWithSyntheticIds, anonAdminInChat1)).toBe(
      false,
    );
    expect(isReplyAllowed(policyWithSyntheticIds, linkedChannelInChat1)).toBe(
      false,
    );
    expect(isReplyAllowed(policyWithSyntheticIds, channelBotInChat1)).toBe(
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

describe("isGuestReplyAllowed", () => {
  test("allows everyone when policy is undefined or global allowedUserIds is empty", () => {
    expect(isGuestReplyAllowed(undefined, { from: { id: 101 } })).toBe(true);
    expect(
      isGuestReplyAllowed({ allowedUserIds: [] }, { from: { id: 101 } }),
    ).toBe(true);
    expect(
      isGuestReplyAllowed(
        { allowedUserIds: [] },
        { from: { id: 1_087_968_824 }, sender_chat: { id: -1001 } },
      ),
    ).toBe(true);
  });

  test("enforces global allowedUserIds strictly and denies non-allowlisted counterparties and synthetic/channel senders", () => {
    const policy = { allowedUserIds: [101] };
    // Allowlisted caller
    expect(isGuestReplyAllowed(policy, { from: { id: 101 } })).toBe(true);
    // Non-allowlisted counterparty replying to bot in same DM
    expect(isGuestReplyAllowed(policy, { from: { id: 202 } })).toBe(false);
    // Missing from, synthetic IDs, and sender_chat posts are denied
    expect(isGuestReplyAllowed(policy, {})).toBe(false);
    expect(
      isGuestReplyAllowed(policy, {
        from: { id: 101 },
        sender_chat: { id: -1001 },
      }),
    ).toBe(false);
    for (const syntheticId of [777_000, 136_817_688, 1_087_968_824]) {
      expect(isGuestReplyAllowed(policy, { from: { id: syntheticId } })).toBe(
        false,
      );
    }
  });

  test("ignores allowedChatIds and per-chat chatAccessRules completely", () => {
    const policy: AccessPolicy = {
      allowedChatIds: [-9999],
      allowedUserIds: [101],
      chatAccessRules: {
        "-1001": { mode: "all" },
        "-9999": { mode: "allowlist", userIds: [202] },
      },
    };
    // User 101 allowed even though chat is not in allowedChatIds
    expect(isGuestReplyAllowed(policy, { from: { id: 101 } })).toBe(true);
    // User 202 denied even though listed in per-chat rule
    expect(isGuestReplyAllowed(policy, { from: { id: 202 } })).toBe(false);
  });
});
