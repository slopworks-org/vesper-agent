import type { BotFullInfo } from "grammy/types";
import { type AdminServerHandle, createAdminServer } from "./admin/server.ts";
import {
  resolveThreadStoreBudgets,
  RuntimeSettingsStore,
} from "./admin/settings-store.ts";
import type { AdminBotInfo } from "./admin/types.ts";
import { createAgent } from "./agent.ts";
import {
  createBot,
  createThreadLockRunner,
  ensureGroupBotSettings,
  ensureOwnerAdminMenu,
} from "./bot.ts";
import { loadConfig } from "./config.ts";
import { ChatThreadStore } from "./thread-store.ts";

function toAdminBotInfo(botInfo?: BotFullInfo): AdminBotInfo {
  return {
    id: botInfo?.id ?? null,
    username: botInfo?.username ?? null,
    firstName: botInfo?.first_name ?? null,
    canJoinGroups: botInfo?.can_join_groups ?? null,
    canReadAllGroupMessages: botInfo?.can_read_all_group_messages ?? null,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  let settingsStore: RuntimeSettingsStore | undefined;

  const store = new ChatThreadStore(config.databasePath, {
    maxContextChars: config.maxContextChars,
    getBudgets: () =>
      settingsStore
        ? resolveThreadStoreBudgets(settingsStore.get())
        : { maxContextChars: config.maxContextChars },
  });

  settingsStore = new RuntimeSettingsStore(store.getDatabase(), {
    model: config.openRouterModel,
    compactionModel:
      config.openRouterCompactionModel === config.openRouterModel
        ? null
        : config.openRouterCompactionModel,
    maxContextChars: config.maxContextChars,
  });

  const agent = createAgent({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
    compactionModel: config.openRouterCompactionModel,
    getSettings: () => {
      const live = settingsStore.get();
      return {
        model: live.model,
        compactionModel: live.compactionModel,
        customInstructions: live.customInstructions,
      };
    },
  });

  const withThreadLock = createThreadLockRunner();
  const bot = createBot(config.telegramBotToken, agent, store, undefined, {
    settingsStore,
    admin: config.admin
      ? {
          ownerId: config.admin.ownerId,
          webAppUrl: config.admin.webAppUrl,
        }
      : undefined,
    withThreadLock,
  });

  let latestBotInfo: BotFullInfo | undefined;
  let adminServer: AdminServerHandle | undefined;

  let shuttingDown = false;
  let stopPromise: Promise<void> | undefined;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    stopPromise = Promise.allSettled([
      bot.stop(),
      adminServer?.stop() ?? Promise.resolve(),
    ]).then(() => {});
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    const settings = await ensureGroupBotSettings(bot);
    latestBotInfo = settings.botInfo;
    if (settings.updated) {
      console.log(
        "Configured bot group settings via setMySettings (can_join_groups=true, can_read_all_group_messages=true). Note: existing groups joined before Privacy Mode was disabled require removing and re-adding the bot or granting it admin rights.",
      );
    }

    if (config.admin) {
      adminServer = await createAdminServer({
        host: config.admin.host,
        port: config.admin.port,
        botToken: config.telegramBotToken,
        ownerId: config.admin.ownerId,
        webAppUrl: config.admin.webAppUrl,
        databasePath: config.databasePath,
        store,
        settingsStore,
        agent,
        withThreadLock,
        getBotInfo: () => toAdminBotInfo(latestBotInfo),
        reapplyGroupSettings: async () => {
          const result = await ensureGroupBotSettings(bot);
          latestBotInfo = result.botInfo;
          return {
            updated: result.updated,
            bot: toAdminBotInfo(result.botInfo),
          };
        },
      });
      console.log(
        `Admin Mini App server listening on ${adminServer.url} (public URL: ${config.admin.webAppUrl}, owner: ${config.admin.ownerId})`,
      );

      await ensureOwnerAdminMenu(bot, {
        ownerId: config.admin.ownerId,
        webAppUrl: config.admin.webAppUrl,
      });
    }

    await bot.start({
      onStart: (botInfo) => {
        latestBotInfo = botInfo;
        const label = botInfo.username
          ? `@${botInfo.username}`
          : botInfo.first_name;
        console.log(`Bot ${label} is running`);

        if (!botInfo.can_read_all_group_messages) {
          console.warn(
            "Warning: BotFather Privacy Mode is enabled (can_read_all_group_messages=false). Passive group messages will not be delivered unless Privacy Mode is disabled or the bot is made a group admin (existing groups need remove + re-add after disabling).",
          );
        }
      },
    });
  } finally {
    if (stopPromise) {
      await stopPromise;
    }
    try {
      await adminServer?.stop();
    } catch (error) {
      console.error("Failed to stop admin server:", error);
    }
    try {
      await bot.stop();
    } catch (error) {
      console.error("Failed to stop bot:", error);
    }
    store.close();
  }
}

if (import.meta.main) {
  await main();
}
