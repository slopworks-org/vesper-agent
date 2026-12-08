export interface Config {
  telegramBotToken: string;
}

export function loadConfig(
  env: Record<string, string | undefined> = Bun.env,
): Config {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "Missing required environment variable: TELEGRAM_BOT_TOKEN",
    );
  }

  return { telegramBotToken: token };
}
