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
 * Evaluates whether a message is allowed to trigger a bot reply under the
 * combined two-axis AND policy:
 * - Empty `allowedChatIds` allows all group chats; non-empty requires `chat.id` match.
 * - Empty `allowedUserIds` allows all senders (including anonymous/channel senders);
 *   non-empty requires a verified human user ID in `allowedUserIds`.
 *
 * Group context ingestion is governed separately by `isChatAllowed`, so all
 * messages in allowed groups still enter thread history even when
 * `allowedUserIds` restricts who can trigger replies.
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
  const verifiedUserId = resolveVerifiedSenderUserId(target);
  return isUserAllowed(policy.allowedUserIds, verifiedUserId);
}
