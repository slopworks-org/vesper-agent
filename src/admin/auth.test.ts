import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  DEFAULT_INIT_DATA_MAX_AGE_SEC,
  parseTmaAuthorizationHeader,
  verifyTelegramInitData,
} from "./auth.ts";

const BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const OWNER_ID = 99_887_766;

export function signInitData(
  params: Record<string, string>,
  botToken = BOT_TOKEN,
): string {
  const entries = Object.entries(params).toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret)
    .update(dataCheckString)
    .digest("hex");

  const search = new URLSearchParams(params);
  search.set("hash", hash);
  return search.toString();
}

describe("parseTmaAuthorizationHeader", () => {
  test("extracts raw initData for tma scheme case-insensitively", () => {
    expect(parseTmaAuthorizationHeader("tma auth_date=1&hash=abc")).toBe(
      "auth_date=1&hash=abc",
    );
    expect(parseTmaAuthorizationHeader("  TMA   foo=bar  ")).toBe("foo=bar");
  });

  test("rejects missing, empty, or non-tma authorization headers", () => {
    expect(parseTmaAuthorizationHeader(null)).toBeNull();
    expect(parseTmaAuthorizationHeader("")).toBeNull();
    expect(parseTmaAuthorizationHeader("Bearer abc")).toBeNull();
    expect(parseTmaAuthorizationHeader("tma   ")).toBeNull();
    expect(parseTmaAuthorizationHeader("tma")).toBeNull();
  });
});

describe("verifyTelegramInitData", () => {
  test("accepts valid HMAC-signed initData for the configured owner", () => {
    const nowSec = 1_750_000_000;
    const raw = signInitData({
      auth_date: String(nowSec - 120),
      query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
      user: JSON.stringify({
        id: OWNER_ID,
        first_name: "Alice",
        username: "alice_owner",
      }),
    });

    const result = verifyTelegramInitData(raw, BOT_TOKEN, OWNER_ID, {
      nowSec,
    });
    expect(result).toEqual({
      ok: true,
      authDate: nowSec - 120,
      user: {
        id: OWNER_ID,
        first_name: "Alice",
        last_name: undefined,
        username: "alice_owner",
        language_code: undefined,
      },
    });
  });

  test("returns 403 forbidden when signature is valid for a non-owner user", () => {
    const nowSec = 1_750_000_000;
    const raw = signInitData({
      auth_date: String(nowSec - 10),
      user: JSON.stringify({ id: OWNER_ID + 1, first_name: "Intruder" }),
    });

    const result = verifyTelegramInitData(raw, BOT_TOKEN, OWNER_ID, {
      nowSec,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.code).toBe("forbidden");
    }
  });

  test("rejects tampered fields, wrong bot token, or malformed hashes with 401", () => {
    const nowSec = 1_750_000_000;
    const valid = signInitData({
      auth_date: String(nowSec - 10),
      user: JSON.stringify({ id: OWNER_ID }),
    });

    const tampered = valid.replace(String(OWNER_ID), String(OWNER_ID + 5));
    const tamperedRes = verifyTelegramInitData(tampered, BOT_TOKEN, OWNER_ID, {
      nowSec,
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(tamperedRes.status).toBe(401);
      expect(tamperedRes.code).toBe("invalid_signature");
    }

    const wrongTokenRes = verifyTelegramInitData(
      valid,
      "999999:wrong-token",
      OWNER_ID,
      { nowSec },
    );
    expect(wrongTokenRes.ok).toBe(false);
    if (!wrongTokenRes.ok) {
      expect(wrongTokenRes.status).toBe(401);
      expect(wrongTokenRes.code).toBe("invalid_signature");
    }

    const duplicateHashRes = verifyTelegramInitData(
      `${valid}&hash=${"a".repeat(64)}`,
      BOT_TOKEN,
      OWNER_ID,
      { nowSec },
    );
    expect(duplicateHashRes.ok).toBe(false);
    if (!duplicateHashRes.ok) {
      expect(duplicateHashRes.status).toBe(401);
      expect(duplicateHashRes.code).toBe("invalid_format");
    }

    const shortHashRes = verifyTelegramInitData(
      "auth_date=100&hash=deadbeef",
      BOT_TOKEN,
      OWNER_ID,
      { nowSec },
    );
    expect(shortHashRes.ok).toBe(false);
    if (!shortHashRes.ok) {
      expect(shortHashRes.status).toBe(401);
      expect(shortHashRes.code).toBe("invalid_format");
    }
  });

  test("rejects expired auth_date and future timestamps beyond clock skew", () => {
    const nowSec = 1_750_000_000;
    const expired = signInitData({
      auth_date: String(nowSec - DEFAULT_INIT_DATA_MAX_AGE_SEC - 1),
      user: JSON.stringify({ id: OWNER_ID }),
    });
    const expiredRes = verifyTelegramInitData(expired, BOT_TOKEN, OWNER_ID, {
      nowSec,
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) {
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.code).toBe("expired");
    }

    const future = signInitData({
      auth_date: String(nowSec + 120),
      user: JSON.stringify({ id: OWNER_ID }),
    });
    const futureRes = verifyTelegramInitData(future, BOT_TOKEN, OWNER_ID, {
      nowSec,
    });
    expect(futureRes.ok).toBe(false);
    if (!futureRes.ok) {
      expect(futureRes.status).toBe(401);
      expect(futureRes.code).toBe("expired");
    }
  });

  test("rejects empty payload or invalid user JSON", () => {
    const nowSec = 1_750_000_000;
    expect(
      verifyTelegramInitData("   ", BOT_TOKEN, OWNER_ID, { nowSec }),
    ).toMatchObject({ ok: false, status: 401, code: "missing_init_data" });

    const badUser = signInitData({
      auth_date: String(nowSec),
      user: "{broken",
    });
    expect(
      verifyTelegramInitData(badUser, BOT_TOKEN, OWNER_ID, { nowSec }),
    ).toMatchObject({ ok: false, status: 401, code: "invalid_user" });

    const negativeUserId = signInitData({
      auth_date: String(nowSec),
      user: JSON.stringify({ id: -5 }),
    });
    expect(
      verifyTelegramInitData(negativeUserId, BOT_TOKEN, OWNER_ID, { nowSec }),
    ).toMatchObject({ ok: false, status: 401, code: "invalid_user" });
  });
});
