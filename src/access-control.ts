/**
 * Synthetic Telegram `from.id` values used for non-human or proxy senders:
 * - `777000`: Telegram service / linked-channel auto-forward
 * - `136817688`: Channel_Bot ("Send as Channel")
 * - `1087968824`: GroupAnonymousBot (anonymous group admin)
 */
export const SYNTHETIC_TELEGRAM_SENDER_IDS: ReadonlySet<number> = new Set([
  777_000, 136_817_688, 1_087_968_824,
]);

export type ChatUserAccessMode = "all" | "global" | "allowlist";

export type ChatUserAccessRule =
  | { mode: "all" }
  | { mode: "global" }
  | { mode: "allowlist"; userIds: number[] };

type ChatUserAccessRuleReadonly =
  | { readonly mode: "all" }
  | { readonly mode: "global" }
  | { readonly mode: "allowlist"; readonly userIds: readonly number[] };

export interface AccessPolicy {
  allowedChatIds?: readonly number[] | undefined;
  allowedUserIds?: readonly number[] | undefined;
  chatAccessRules?:
    Readonly<Record<string, ChatUserAccessRuleReadonly>> | undefined;
}

export interface AccessTarget {
  chat: { id: number };
  from?: { id?: number | undefined } | undefined;
  sender_chat?: unknown;
}

/**
 * Extracts a verifiable human Telegram user ID from an incoming message or edit.
 * Returns `undefined` for `sender_chat` posts, missing `from`, non-positive /
 * unsafe integer IDs, and synthetic Telegram proxy sender IDs.
 */
export function resolveVerifiedSenderUserId(
  target: Pick<AccessTarget, "from" | "sender_chat">,
): number | undefined {
  if (target.sender_chat !== undefined) {
    return undefined;
  }

  const userId = target.from?.id;
  if (
    typeof userId !== "number" ||
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    SYNTHETIC_TELEGRAM_SENDER_IDS.has(userId)
  ) {
    return undefined;
  }

  return userId;
}

/**
 * Evaluates whether a group chat is allowed for context ingestion and replies.
 * Empty `allowedChatIds` allows all group chats; non-empty requires `chatId` match.
 */
export function isChatAllowed(
  allowedChatIds: readonly number[] | undefined,
  chatId: number,
): boolean {
  if (!allowedChatIds || allowedChatIds.length === 0) {
    return true;
  }
  return allowedChatIds.includes(chatId);
}

export function isUserAllowed(
  allowedUserIds: readonly number[] | undefined,
  userId: number | undefined,
): boolean {
  if (!allowedUserIds || allowedUserIds.length === 0) {
    return true;
  }
  if (
    typeof userId !== "number" ||
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    SYNTHETIC_TELEGRAM_SENDER_IDS.has(userId)
  ) {
    return false;
  }
  return allowedUserIds.includes(userId);
}

/**
 * Resolves the effective per-chat user access rule for `chatId`.
 * Entries for chats not in `allowedChatIds` (or when `allowedChatIds` is empty)
 * and empty allowlist rules fall back to `{ mode: "global" }`.
 */
export function resolveChatAccessRule(
  policy: AccessPolicy | undefined,
  chatId: number,
): ChatUserAccessRuleReadonly {
  if (
    !policy?.allowedChatIds ||
    policy.allowedChatIds.length === 0 ||
    !policy.allowedChatIds.includes(chatId)
  ) {
    return { mode: "global" };
  }
  const rules = policy.chatAccessRules;
  const key = String(chatId);
  if (!rules || !Object.hasOwn(rules, key)) {
    return { mode: "global" };
  }
  const rule = rules[key];
  if (!rule || rule.mode === "global") {
    return { mode: "global" };
  }
  if (rule.mode === "all") {
    return { mode: "all" };
  }
  if (rule.mode === "allowlist" && rule.userIds.length > 0) {
    return rule;
  }
  return { mode: "global" };
}

/**
 * Evaluates whether a message is allowed to trigger a bot reply:
 * 1. Chat-level gate is always enforced: when `allowedChatIds` is non-empty,
 *    `chat.id` must be listed (for both ingestion and replies).
 * 2. Inside an allowed chat, per-chat `chatAccessRules[String(chat.id)]`
 *    determines who can trigger replies (defaulting to `{ mode: "global" }`):
 *    - `"all"`: anyone in this group (including anonymous admins & channel posts)
 *      can trigger replies, overriding global `allowedUserIds`.
 *    - `"global"`: follows global `allowedUserIds` (empty allows everyone;
 *      non-empty requires a verified human user ID in `allowedUserIds`).
 *    - `"allowlist"`: allows verified human users in `allowedUserIds` OR
 *      `rule.userIds` (synthetic/proxy senders are always denied).
 */
export function isReplyAllowed(
  policy: AccessPolicy | undefined,
  target: AccessTarget,
): boolean {
  if (!policy) {
    return true;
  }
  if (!isChatAllowed(policy.allowedChatIds, target.chat.id)) {
    return false;
  }

  const rule = resolveChatAccessRule(policy, target.chat.id);
  if (rule.mode === "all") {
    return true;
  }

  const verifiedUserId = resolveVerifiedSenderUserId(target);
  if (rule.mode === "global") {
    return isUserAllowed(policy.allowedUserIds, verifiedUserId);
  }

  if (verifiedUserId === undefined) {
    return false;
  }
  return (
    (policy.allowedUserIds?.includes(verifiedUserId) ?? false) ||
    rule.userIds.includes(verifiedUserId)
  );
}

/**
 * Evaluates whether a Telegram Guest Mode message is allowed to trigger a reply.
 * Only the global `allowedUserIds` list applies (never `allowedChatIds` or per-chat
 * `chatAccessRules`). Empty `allowedUserIds` allows everyone; non-empty strictly
 * requires a verified human `from.id` present in `allowedUserIds`.
 */
export function isGuestReplyAllowed(
  policy: Pick<AccessPolicy, "allowedUserIds"> | undefined,
  target: Pick<AccessTarget, "from" | "sender_chat">,
): boolean {
  if (!policy) {
    return true;
  }
  const verifiedUserId = resolveVerifiedSenderUserId(target);
  return isUserAllowed(policy.allowedUserIds, verifiedUserId);
}
