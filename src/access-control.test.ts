import { describe, expect, test } from "bun:test";
import {
  type AccessPolicy,
  type AccessTarget,
  getChatUserAllowlist,
  isChatIngestAllowed,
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

describe("getChatUserAllowlist and isUserAllowed", () => {
  test("returns non-empty per-chat user allowlist or undefined", () => {
    expect(getChatUserAllowlist(undefined, -1001)).toBeUndefined();
    expect(getChatUserAllowlist({}, -1001)).toBeUndefined();
    expect(getChatUserAllowlist({ "-1001": [] }, -1001)).toBeUndefined();
    expect(getChatUserAllowlist({ "-1001": [101, 202] }, -1001)).toEqual([
      101, 202,
    ]);
    expect(getChatUserAllowlist({ "-1001": [101] }, -2002)).toBeUndefined();
  });

  test("evaluates user allowlist membership strictly for verified human IDs", () => {
    expect(isUserAllowed(undefined, undefined)).toBe(true);
    expect(isUserAllowed([], undefined)).toBe(true);
    expect(isUserAllowed([42], 42)).toBe(true);
    expect(isUserAllowed([42], 99)).toBe(false);
    expect(isUserAllowed([42], undefined)).toBe(false);
    expect(isUserAllowed([1_087_968_824], 1_087_968_824)).toBe(false);
  });
});

describe("isChatIngestAllowed", () => {
  test("allows all chats when policy is undefined or allowedChatIds is empty", () => {
    expect(isChatIngestAllowed(undefined, -1001)).toBe(true);
    expect(
      isChatIngestAllowed({ allowedChatIds: [], allowedUserIds: [] }, -1001),
    ).toBe(true);
    expect(
      isChatIngestAllowed({ allowedChatIds: [], allowedUserIds: [101] }, -2002),
    ).toBe(true);
  });

  test("restricts ingestion to allowedChatIds only when allowedUserIds is empty", () => {
    const groupOnly: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [],
      allowedChatUsers: { "-2002": [101] },
    };
    expect(isChatIngestAllowed(groupOnly, -1001)).toBe(true);
    expect(isChatIngestAllowed(groupOnly, -2002)).toBe(false);
  });

  test("allows ingesting all chats whenever global allowedUserIds is non-empty", () => {
    const combinedOr: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
      allowedChatUsers: { "-1001": [202] },
    };
    expect(isChatIngestAllowed(combinedOr, -1001)).toBe(true);
    expect(isChatIngestAllowed(combinedOr, -2002)).toBe(true);
  });
});

describe("isReplyAllowed (two-level OR model)", () => {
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
  const user303InChat3: AccessTarget = {
    chat: { id: -3003 },
    from: { id: 303 },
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

  test("allows everything in open mode (undefined policy or both top-level lists empty)", () => {
    expect(isReplyAllowed(undefined, user101InChat1)).toBe(true);
    const openPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [],
      allowedChatUsers: { "-1001": [202] }, // orphaned in open mode: ignored
    };
    expect(isReplyAllowed(openPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, user303InChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, user101InChat2)).toBe(true);
    expect(isReplyAllowed(openPolicy, anonAdminInChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, linkedChannelInChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, channelBotInChat1)).toBe(true);
    expect(isReplyAllowed(openPolicy, missingFromInChat1)).toBe(true);
  });

  test("restricts only group chats when allowedUserIds is empty and no per-chat user list is set", () => {
    const chatOnlyPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [],
      allowedChatUsers: {},
    };
    expect(isReplyAllowed(chatOnlyPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, user202InChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, anonAdminInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, linkedChannelInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, channelBotInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, missingFromInChat1)).toBe(true);
    expect(isReplyAllowed(chatOnlyPolicy, user101InChat2)).toBe(false);
    expect(isReplyAllowed(chatOnlyPolicy, anonAdminInChat2)).toBe(false);
  });

  test("restricts only verified human users across all chats when allowedChatIds is empty", () => {
    const userOnlyPolicy: AccessPolicy = {
      allowedChatIds: [],
      allowedUserIds: [101],
      allowedChatUsers: { "-1001": [202] }, // orphaned because -1001 not in allowedChatIds
    };
    expect(isReplyAllowed(userOnlyPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(userOnlyPolicy, user101InChat2)).toBe(true);
    expect(isReplyAllowed(userOnlyPolicy, user202InChat1)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, anonAdminInChat1)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, linkedChannelInChat1)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, channelBotInChat1)).toBe(false);
    expect(isReplyAllowed(userOnlyPolicy, missingFromInChat1)).toBe(false);
  });

  test("applies Level 1 OR semantics when both allowedChatIds and allowedUserIds are non-empty", () => {
    const orPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [101],
      allowedChatUsers: {},
    };
    // Global user 101 matches in both listed and unlisted chats
    expect(isReplyAllowed(orPolicy, user101InChat1)).toBe(true);
    expect(isReplyAllowed(orPolicy, user101InChat2)).toBe(true);

    // Listed chat -1001 with no per-chat user list allows all senders (including anon/channel)
    expect(isReplyAllowed(orPolicy, user202InChat1)).toBe(true);
    expect(isReplyAllowed(orPolicy, anonAdminInChat1)).toBe(true);
    expect(isReplyAllowed(orPolicy, linkedChannelInChat1)).toBe(true);
    expect(isReplyAllowed(orPolicy, channelBotInChat1)).toBe(true);
    expect(isReplyAllowed(orPolicy, missingFromInChat1)).toBe(true);

    // Unlisted chat -2002 blocks non-global users and synthetic senders
    expect(isReplyAllowed(orPolicy, user202InChat2)).toBe(false);
    expect(isReplyAllowed(orPolicy, anonAdminInChat2)).toBe(false);
  });

  test("enforces Level 2 per-chat user allowlist while global allowedUserIds still bypasses via OR", () => {
    const twoLevelPolicy: AccessPolicy = {
      allowedChatIds: [-1001, -3003],
      allowedUserIds: [101],
      allowedChatUsers: {
        "-1001": [202],
        "-2002": [202], // orphaned entry for unlisted chat: has no effect
      },
    };

    // Listed chat -1001 with per-chat user list [202]:
    expect(isReplyAllowed(twoLevelPolicy, user101InChat1)).toBe(true); // global OR
    expect(isReplyAllowed(twoLevelPolicy, user202InChat1)).toBe(true); // per-chat match
    expect(isReplyAllowed(twoLevelPolicy, user303InChat1)).toBe(false);
    expect(isReplyAllowed(twoLevelPolicy, anonAdminInChat1)).toBe(false);
    expect(isReplyAllowed(twoLevelPolicy, linkedChannelInChat1)).toBe(false);
    expect(isReplyAllowed(twoLevelPolicy, channelBotInChat1)).toBe(false);
    expect(isReplyAllowed(twoLevelPolicy, missingFromInChat1)).toBe(false);

    // Listed chat -3003 with no per-chat user list: open to all senders
    expect(isReplyAllowed(twoLevelPolicy, user303InChat3)).toBe(true);

    // Unlisted chat -2002: global user allowed, orphaned allowedChatUsers[-2002] ignored
    expect(isReplyAllowed(twoLevelPolicy, user101InChat2)).toBe(true);
    expect(isReplyAllowed(twoLevelPolicy, user202InChat2)).toBe(false);
  });

  test("enforces Level 2 per-chat user allowlist when global allowedUserIds is empty", () => {
    const groupScopedPolicy: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: [],
      allowedChatUsers: { "-1001": [202] },
    };
    expect(isReplyAllowed(groupScopedPolicy, user202InChat1)).toBe(true);
    expect(isReplyAllowed(groupScopedPolicy, user101InChat1)).toBe(false);
    expect(isReplyAllowed(groupScopedPolicy, anonAdminInChat1)).toBe(false);
    expect(isReplyAllowed(groupScopedPolicy, user202InChat2)).toBe(false);
  });

  test("denies synthetic/sender_chat senders even if synthetic IDs are configured in global or per-chat lists", () => {
    const syntheticIds = [777_000, 136_817_688, 1_087_968_824];
    const policyWithSyntheticIds: AccessPolicy = {
      allowedChatIds: [-1001],
      allowedUserIds: syntheticIds,
      allowedChatUsers: { "-1001": syntheticIds },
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
