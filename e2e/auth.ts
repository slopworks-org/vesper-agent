import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { SentCode, SqliteStorage, TelegramClient, tl } from "@mtcute/bun";
import {
  getPersistentConfigDir,
  getPersistentE2eEnvPath,
  loadMergedE2eEnv,
  saveE2eEnv,
} from "./env.ts";

interface PendingAuth {
  apiId: number;
  apiHash: string;
  phone: string;
  phoneCodeHash: string;
  botToken?: string;
  openRouterApiKey?: string;
}

function getPendingJsonPath(): string {
  return join(getPersistentConfigDir(), ".auth-pending.json");
}

function getPendingStoragePath(): string {
  return join(getPersistentConfigDir(), ".auth-pending.sqlite");
}

function cleanupPendingFiles(): void {
  for (const path of [
    getPendingJsonPath(),
    getPendingStoragePath(),
    `${getPendingStoragePath()}-wal`,
    `${getPendingStoragePath()}-shm`,
  ]) {
    if (existsSync(path)) {
      rmSync(path, { force: true });
    }
  }
}

function readSecretFromEnvOrFile(
  envName: string,
  fileEnvName: string,
): string | undefined {
  const filePath = Bun.env[fileEnvName]?.trim();
  if (filePath && existsSync(filePath)) {
    const content = readFileSync(filePath, "utf8").trim();
    if (content) {
      return content;
    }
  }
  const direct = Bun.env[envName]?.trim();
  return direct || undefined;
}

function parseApiId(raw: string): number {
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("TELEGRAM_TEST_API_ID must be a positive integer.");
  }
  return value;
}

async function runSendCodeStep(): Promise<void> {
  const existing = loadMergedE2eEnv();

  const rawApiId =
    readSecretFromEnvOrFile(
      "TELEGRAM_TEST_API_ID",
      "TELEGRAM_TEST_API_ID_FILE",
    ) ?? existing.TELEGRAM_TEST_API_ID;
  const apiHash =
    readSecretFromEnvOrFile(
      "TELEGRAM_TEST_API_HASH",
      "TELEGRAM_TEST_API_HASH_FILE",
    ) ?? existing.TELEGRAM_TEST_API_HASH;
  const phone = readSecretFromEnvOrFile(
    "TELEGRAM_TEST_PHONE",
    "TELEGRAM_TEST_PHONE_FILE",
  );
  const botToken =
    readSecretFromEnvOrFile("TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_TOKEN_FILE") ??
    existing.TELEGRAM_BOT_TOKEN;
  const openRouterApiKey =
    readSecretFromEnvOrFile("OPENROUTER_API_KEY", "OPENROUTER_API_KEY_FILE") ??
    existing.OPENROUTER_API_KEY;

  if (!rawApiId || !apiHash || !phone) {
    throw new Error(
      "Missing required values for --send-code: API ID, API Hash, and Phone number.",
    );
  }

  const apiId = parseApiId(rawApiId);
  const configDir = getPersistentConfigDir();
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  cleanupPendingFiles();

  const storagePath = getPendingStoragePath();
  const tg = new TelegramClient({
    apiId,
    apiHash,
    storage: new SqliteStorage(storagePath),
    logLevel: 0,
  });

  try {
    const sent = await tg.sendCode({ phone });
    if (!(sent instanceof SentCode)) {
      const session = await tg.exportSession();
      const updates: Record<string, string> = {
        TELEGRAM_TEST_API_ID: String(apiId),
        TELEGRAM_TEST_API_HASH: apiHash,
        TELEGRAM_TEST_SESSION: session,
      };
      if (botToken) {
        updates.TELEGRAM_BOT_TOKEN = botToken;
      }
      if (openRouterApiKey) {
        updates.OPENROUTER_API_KEY = openRouterApiKey;
      }
      saveE2eEnv(updates);
      cleanupPendingFiles();
      console.log(`Already authorized as ${sent.displayName}. Session saved.`);
      return;
    }

    const pending: PendingAuth = {
      apiId,
      apiHash,
      phone,
      phoneCodeHash: sent.phoneCodeHash,
      ...(botToken ? { botToken } : {}),
      ...(openRouterApiKey ? { openRouterApiKey } : {}),
    };
    writeFileSync(getPendingJsonPath(), JSON.stringify(pending), {
      mode: 0o600,
    });
    chmodSync(getPendingJsonPath(), 0o600);
    if (existsSync(storagePath)) {
      chmodSync(storagePath, 0o600);
    }

    console.log(
      `Login code sent (delivery: ${sent.type}). Run \`bun run e2e:auth --complete\` with the code.`,
    );
  } finally {
    await tg.destroy();
  }
}

async function runCompleteStep(): Promise<void> {
  const pendingPath = getPendingJsonPath();
  if (!existsSync(pendingPath)) {
    throw new Error(
      "No pending authentication found. Run `bun run e2e:auth --send-code` first.",
    );
  }

  const pending = JSON.parse(readFileSync(pendingPath, "utf8")) as PendingAuth;
  const code = readSecretFromEnvOrFile(
    "TELEGRAM_TEST_CODE",
    "TELEGRAM_TEST_CODE_FILE",
  );
  const password = readSecretFromEnvOrFile(
    "TELEGRAM_TEST_PASSWORD",
    "TELEGRAM_TEST_PASSWORD_FILE",
  );

  if (!code) {
    throw new Error("Missing login code for --complete.");
  }

  const tg = new TelegramClient({
    apiId: pending.apiId,
    apiHash: pending.apiHash,
    storage: new SqliteStorage(getPendingStoragePath()),
    logLevel: 0,
  });

  try {
    let user;
    try {
      user = await tg.signIn({
        phone: pending.phone,
        phoneCodeHash: pending.phoneCodeHash,
        phoneCode: code,
      });
    } catch (error) {
      if (tl.RpcError.is(error, "SESSION_PASSWORD_NEEDED")) {
        if (!password) {
          throw new Error(
            "2FA password is required for this account. Provide TELEGRAM_TEST_PASSWORD and re-run --complete.",
            { cause: error },
          );
        }
        user = await tg.checkPassword(password);
      } else {
        throw error;
      }
    }

    const session = await tg.exportSession();
    const updates: Record<string, string> = {
      TELEGRAM_TEST_API_ID: String(pending.apiId),
      TELEGRAM_TEST_API_HASH: pending.apiHash,
      TELEGRAM_TEST_SESSION: session,
    };
    if (pending.botToken) {
      updates.TELEGRAM_BOT_TOKEN = pending.botToken;
    }
    if (pending.openRouterApiKey) {
      updates.OPENROUTER_API_KEY = pending.openRouterApiKey;
    }

    saveE2eEnv(updates);
    const label = user.username ? `@${user.username}` : user.displayName;
    console.log(
      `Authorized as ${label}. Saved E2E config to ${getPersistentE2eEnvPath()}.`,
    );
  } finally {
    await tg.destroy();
  }

  cleanupPendingFiles();
}

async function runInteractive(): Promise<void> {
  const existing = loadMergedE2eEnv();
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = async (label: string, fallback?: string): Promise<string> => {
    const suffix = fallback ? " [keep existing]" : "";
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer || fallback || "";
  };

  try {
    const rawApiId = await ask(
      "Telegram API ID (from https://my.telegram.org/apps)",
      existing.TELEGRAM_TEST_API_ID,
    );
    const apiId = parseApiId(rawApiId);
    const apiHash = await ask(
      "Telegram API Hash",
      existing.TELEGRAM_TEST_API_HASH,
    );
    const botToken = await ask(
      "Dev Bot Token (from @BotFather)",
      existing.TELEGRAM_BOT_TOKEN,
    );
    const openRouterApiKey = await ask(
      "OpenRouter API Key",
      existing.OPENROUTER_API_KEY,
    );

    const tg = new TelegramClient({
      apiId,
      apiHash,
      storage: new SqliteStorage(getPendingStoragePath()),
      logLevel: 0,
    });

    try {
      const user = await tg.start({
        phone: () => rl.question("Test account phone (+...): "),
        code: () => rl.question("Login code: "),
        password: () => rl.question("2FA password (if enabled): "),
      });
      const session = await tg.exportSession();

      const updates: Record<string, string> = {
        TELEGRAM_TEST_API_ID: String(apiId),
        TELEGRAM_TEST_API_HASH: apiHash,
        TELEGRAM_TEST_SESSION: session,
      };
      if (botToken) {
        updates.TELEGRAM_BOT_TOKEN = botToken;
      }
      if (openRouterApiKey) {
        updates.OPENROUTER_API_KEY = openRouterApiKey;
      }

      saveE2eEnv(updates);
      const label = user.username ? `@${user.username}` : user.displayName;
      console.log(
        `Authorized as ${label}. Saved E2E config to ${getPersistentE2eEnvPath()}.`,
      );
    } finally {
      await tg.destroy();
      cleanupPendingFiles();
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  if (args.has("--send-code")) {
    await runSendCodeStep();
    return;
  }
  if (args.has("--complete")) {
    await runCompleteStep();
    return;
  }
  await runInteractive();
}

if (import.meta.main) {
  await main();
}
