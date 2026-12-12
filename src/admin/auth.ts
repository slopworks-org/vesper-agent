import { createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_INIT_DATA_MAX_AGE_SEC = 3_600;
const MAX_FUTURE_SKEW_SEC = 60;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

interface TelegramWebAppUser {
  id: number;
  first_name?: string | undefined;
  last_name?: string | undefined;
  username?: string | undefined;
  language_code?: string | undefined;
}

export type InitDataVerificationResult =
  | {
      ok: true;
      user: TelegramWebAppUser;
      authDate: number;
    }
  | {
      ok: false;
      status: 401 | 403;
      code:
        | "missing_init_data"
        | "invalid_format"
        | "invalid_signature"
        | "expired"
        | "invalid_user"
        | "forbidden";
      message: string;
    };

export interface VerifyInitDataOptions {
  nowSec?: number | undefined;
  maxAgeSec?: number | undefined;
}

/**
 * Extracts raw Telegram Mini App `initData` from an `Authorization: tma <initData>` header.
 */
export function parseTmaAuthorizationHeader(
  header: string | null,
): string | null {
  if (!header) {
    return null;
  }
  const trimmed = header.trim();
  const spaceIndex = trimmed.indexOf(" ");
  if (spaceIndex <= 0) {
    return null;
  }
  const scheme = trimmed.slice(0, spaceIndex).toLowerCase();
  if (scheme !== "tma") {
    return null;
  }
  const token = trimmed.slice(spaceIndex + 1).trim();
  return token.length > 0 ? token : null;
}

/**
 * Verifies Telegram Mini App `initData` using HMAC-SHA256 per Telegram Bot API spec
 * and enforces strict ownership against the immutable env-configured `ownerId`.
 */
export function verifyTelegramInitData(
  rawInitData: string,
  botToken: string,
  ownerId: number,
  options: VerifyInitDataOptions = {},
): InitDataVerificationResult {
  const trimmed = rawInitData.trim();
  if (!trimmed) {
    return {
      ok: false,
      status: 401,
      code: "missing_init_data",
      message: "Missing Telegram Mini App authentication data.",
    };
  }

  const params = new URLSearchParams(trimmed);
  const hashes = params.getAll("hash");
  if (hashes.length !== 1) {
    return {
      ok: false,
      status: 401,
      code: "invalid_format",
      message: "Invalid Telegram authentication payload.",
    };
  }

  const receivedHash = hashes[0]!;
  if (!HEX_SHA256_RE.test(receivedHash)) {
    return {
      ok: false,
      status: 401,
      code: "invalid_format",
      message: "Malformed Telegram authentication signature.",
    };
  }

  const pairs: Array<[string, string]> = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") {
      continue;
    }
    pairs.push([key, value]);
  }

  if (pairs.length === 0) {
    return {
      ok: false,
      status: 401,
      code: "invalid_format",
      message: "Incomplete Telegram authentication payload.",
    };
  }

  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = createHmac("sha256", "WebAppData")
    .update(botToken)
    .digest();
  const expectedDigest = createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest();
  const receivedDigest = Buffer.from(receivedHash, "hex");

  if (
    receivedDigest.length !== expectedDigest.length ||
    !timingSafeEqual(receivedDigest, expectedDigest)
  ) {
    return {
      ok: false,
      status: 401,
      code: "invalid_signature",
      message: "Invalid Telegram authentication signature.",
    };
  }

  const rawAuthDate = params.get("auth_date");
  if (!rawAuthDate || !/^\d+$/.test(rawAuthDate)) {
    return {
      ok: false,
      status: 401,
      code: "invalid_format",
      message: "Missing or invalid authentication timestamp.",
    };
  }

  const authDate = Number(rawAuthDate);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAgeSec = options.maxAgeSec ?? DEFAULT_INIT_DATA_MAX_AGE_SEC;

  if (
    !Number.isSafeInteger(authDate) ||
    nowSec - authDate > maxAgeSec ||
    authDate - nowSec > MAX_FUTURE_SKEW_SEC
  ) {
    return {
      ok: false,
      status: 401,
      code: "expired",
      message:
        "Telegram session expired. Please reopen the admin panel from the bot.",
    };
  }

  const rawUser = params.get("user");
  if (!rawUser) {
    return {
      ok: false,
      status: 401,
      code: "invalid_user",
      message: "Missing Telegram user information.",
    };
  }

  let parsedUser: unknown;
  try {
    parsedUser = JSON.parse(rawUser);
  } catch {
    return {
      ok: false,
      status: 401,
      code: "invalid_user",
      message: "Malformed Telegram user information.",
    };
  }

  if (
    typeof parsedUser !== "object" ||
    parsedUser === null ||
    !("id" in parsedUser)
  ) {
    return {
      ok: false,
      status: 401,
      code: "invalid_user",
      message: "Invalid Telegram user payload.",
    };
  }

  const candidate = parsedUser as Record<string, unknown>;
  const userId = candidate.id;
  if (
    typeof userId !== "number" ||
    !Number.isSafeInteger(userId) ||
    userId <= 0
  ) {
    return {
      ok: false,
      status: 401,
      code: "invalid_user",
      message: "Invalid Telegram user ID.",
    };
  }

  if (userId !== ownerId) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: "Only the configured bot owner can access the admin panel.",
    };
  }

  const user: TelegramWebAppUser = {
    id: userId,
    first_name:
      typeof candidate.first_name === "string"
        ? candidate.first_name
        : undefined,
    last_name:
      typeof candidate.last_name === "string" ? candidate.last_name : undefined,
    username:
      typeof candidate.username === "string" ? candidate.username : undefined,
    language_code:
      typeof candidate.language_code === "string"
        ? candidate.language_code
        : undefined,
  };

  return { ok: true, user, authDate };
}
