/**
 * Synthetic Telegram `from.id` values used for non-human or proxy senders:
 * - `777000`: Telegram service / linked-channel auto-forward
 * - `136817688`: Channel_Bot ("Send as Channel")
 * - `1087968824`: GroupAnonymousBot (anonymous group admin)
 */
export const SYNTHETIC_TELEGRAM_SENDER_IDS: ReadonlySet<number> = new Set([
  777_000, 136_817_688, 1_087_968_824,
]);

export interface AccessPolicy {
  allowedChatIds?: readonly number[] | undefined;
  allowedUserIds?: readonly number[] | undefined;
  allowedChatUsers?: Readonly<Record<string, readonly number[]>> | undefined;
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
 * Returns the non-empty per-chat user allowlist for `chatId`, or `undefined`
 * when no per-chat user restriction is configured for that chat.
 */
export function getChatUserAllowlist(
  allowedChatUsers: Readonly<Record<string, readonly number[]>> | undefined,
  chatId: number,
): readonly number[] | undefined {
  if (!allowedChatUsers) {
    return undefined;
  }
  const key = String(chatId);
  if (!Object.hasOwn(allowedChatUsers, key)) {
    return undefined;
  }
  const users = allowedChatUsers[key];
  return users && users.length > 0 ? users : undefined;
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
 * Evaluates whether messages and edits from `chatId` should be ingested into
 * thread context:
 * - Always allowed when `policy` is undefined, `allowedChatIds` is empty, or
 *   `allowedUserIds` is non-empty (since global allowed users can trigger
 *   replies in any group chat and need full group context).
 * - Restricted to `allowedChatIds` only when `allowedChatIds` is non-empty and
 *   `allowedUserIds` is empty.
 */
export function isChatIngestAllowed(
  policy: AccessPolicy | undefined,
  chatId: number,
): boolean {
  if (!policy) {
    return true;
  }
  const hasAllowedChats = Boolean(
    policy.allowedChatIds && policy.allowedChatIds.length > 0,
  );
  const hasAllowedUsers = Boolean(
    policy.allowedUserIds && policy.allowedUserIds.length > 0,
  );
  if (!hasAllowedChats || hasAllowedUsers) {
    return true;
  }
  return policy.allowedChatIds!.includes(chatId);
}

/**
 * Evaluates whether a message is allowed to trigger a bot reply under the
 * two-level OR access policy:
 * - Open mode: if both `allowedChatIds` and `allowedUserIds` are empty, all
 *   groups and all senders (including anonymous admins & channel posts) are
 *   allowed.
 * - Otherwise, a message is allowed if:
 *   1. Global user match: `allowedUserIds` is non-empty AND sender has a
 *      verified human user ID in `allowedUserIds` (in any group), OR
 *   2. Group match (+ Level 2 per-chat user restriction): `allowedChatIds` is
 *      non-empty AND `chat.id` is in `allowedChatIds` AND either
 *      `allowedChatUsers[String(chat.id)]` is absent/empty (allowing all
 *      senders in that group) or sender has a verified human user ID in that
 *      per-chat list.
 *
 * Orphaned `allowedChatUsers` entries for chats not in `allowedChatIds` have
 * no effect.
 */
export function isReplyAllowed(
  policy: AccessPolicy | undefined,
  target: AccessTarget,
): boolean {
  if (!policy) {
    return true;
  }
  const hasAllowedChats = Boolean(
    policy.allowedChatIds && policy.allowedChatIds.length > 0,
  );
  const hasAllowedUsers = Boolean(
    policy.allowedUserIds && policy.allowedUserIds.length > 0,
  );
  if (!hasAllowedChats && !hasAllowedUsers) {
    return true;
  }

  const verifiedUserId = resolveVerifiedSenderUserId(target);

  if (hasAllowedUsers && isUserAllowed(policy.allowedUserIds, verifiedUserId)) {
    return true;
  }

  if (hasAllowedChats && policy.allowedChatIds!.includes(target.chat.id)) {
    const chatUsers = getChatUserAllowlist(
      policy.allowedChatUsers,
      target.chat.id,
    );
    if (!chatUsers) {
      return true;
    }
    return isUserAllowed(chatUsers, verifiedUserId);
  }

  return false;
}
