import type { BotFullInfo } from "grammy/types";
import { isReplyAllowed } from "./access-control.ts";
import {
  createOpenRouterDecisionModelCatalog,
  createOpenRouterTranscriptionModelCatalog,
} from "./admin/openrouter-models.ts";
import { type AdminServerHandle, createAdminServer } from "./admin/server.ts";
import {
  resolveThreadStoreBudgets,
  type RuntimeSettings,
  RuntimeSettingsStore,
} from "./admin/settings-store.ts";
import type { AdminBotInfo } from "./admin/types.ts";
import { createAgent } from "./agent.ts";
import {
  createOpenRouterAudioTranscriber,
  createSidecarAudioTranscriber,
  isLikelySttModelId,
} from "./audio-transcriber.ts";
import {
  createBot,
  createThreadLockRunner,
  ensureGroupBotSettings,
  ensureOwnerAdminMenu,
  syncGuestModeBotSetting,
} from "./bot.ts";
import { loadConfig } from "./config.ts";
import { runDbBackupCli } from "./db-backup.ts";
import {
  createHealthServer,
  type HealthServerHandle,
} from "./health-server.ts";
import { createKarmaEvaluator } from "./karma-evaluator.ts";
import { KarmaStore } from "./karma-store.ts";
import { createLogger, resolveLogFormat, serializeError } from "./log.ts";
import { McpServerStore } from "./mcp-store.ts";
import { ProactiveTriggerStore } from "./proactive-store.ts";
import { createHttpProactiveTriggerClient } from "./proactive-trigger.ts";
import { PromptPrefixGuard } from "./prompt-prefix-guard.ts";
import { ReminderStore } from "./reminder-store.ts";
import { ChatThreadStore } from "./thread-store.ts";
import {
  createToolRegistry,
  type ToolsRuntimePolicy,
} from "./tools/registry.ts";
import { createReminderScheduler } from "./tools/reminder-scheduler.ts";

function toToolsRuntimePolicy(settings: RuntimeSettings): ToolsRuntimePolicy {
  return {
    toolsEnabled: settings.toolsEnabled,
    toolsMaxSteps: settings.toolsMaxSteps,
    toolsTimeoutMs: settings.toolsTimeoutMs,
    toolsMaxOutputChars: settings.toolsMaxOutputChars,
    toolWebSearchEnabled: settings.toolWebSearchEnabled,
    toolWebSearchMaxResults: settings.toolWebSearchMaxResults,
    toolUrlFetchEnabled: settings.toolUrlFetchEnabled,
    toolUrlFetchAllowedDomains: settings.toolUrlFetchAllowedDomains,
    toolUrlFetchBlockedDomains: settings.toolUrlFetchBlockedDomains,
    toolRemindersEnabled: settings.toolRemindersEnabled,
    toolRemindersMaxPerChat: settings.toolRemindersMaxPerChat,
  };
}

function toAdminBotInfo(
  botInfo?: BotFullInfo,
  guestSettingsWarning: string | null = null,
): AdminBotInfo {
  return {
    id: botInfo?.id ?? null,
    username: botInfo?.username ?? null,
    firstName: botInfo?.first_name ?? null,
    canJoinGroups: botInfo?.can_join_groups ?? null,
    canReadAllGroupMessages: botInfo?.can_read_all_group_messages ?? null,
    supportsGuestQueries: botInfo?.supports_guest_queries ?? null,
    guestSettingsWarning,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logFormat);
  const gitCommit = Bun.env.GIT_COMMIT?.trim() || undefined;

  logger.info("startup", {
    commit: gitCommit,
    logFormat: config.logFormat,
    databasePath: config.databasePath,
    model: config.openRouterModel,
    compactionModel: config.openRouterCompactionModel,
    adminEnabled: Boolean(config.admin),
    proactiveTriggerConfigured: Boolean(config.proactiveTriggerUrl),
    karmaSidecarConfigured: Boolean(config.karmaSidecarUrl),
    karmaEvaluatorMode: config.karmaEvaluatorMode,
    asrSidecarConfigured: Boolean(config.asrSidecarUrl),
    asrMode: config.asrMode,
    httpHost: config.http.host,
    httpPort: config.http.port,
    updateMode: "long-polling",
  });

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
    modelProvider: config.openRouterProvider ?? null,
    compactionModel:
      config.openRouterCompactionModel === config.openRouterModel
        ? null
        : config.openRouterCompactionModel,
    compactionProvider: config.openRouterCompactionProvider ?? null,
    maxContextChars: config.maxContextChars,
    toolsEnabled: config.toolsEnabled,
  });

  const reminderStore = new ReminderStore(store.getDatabase());
  const mcpStore = new McpServerStore(store.getDatabase());
  const proactiveStore = new ProactiveTriggerStore(store.getDatabase());
  const proactiveTriggerClient = config.proactiveTriggerUrl
    ? createHttpProactiveTriggerClient({
        baseUrl: config.proactiveTriggerUrl,
        predictTimeoutMs: config.proactiveTriggerTimeoutMs,
      })
    : undefined;
  const toolRegistry = createToolRegistry({
    getPolicy: () => toToolsRuntimePolicy(settingsStore.get()),
    reminderStore,
    mcpStore,
    logger,
  });

  const prefixGuard = new PromptPrefixGuard({ mode: "warn", logger });

  const agent = createAgent({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
    modelProvider: config.openRouterProvider,
    compactionModel: config.openRouterCompactionModel,
    compactionProvider: config.openRouterCompactionProvider,
    toolRegistry,
    prefixGuard,
    logger,
    getSettings: () => {
      const live = settingsStore.get();
      return {
        model: live.model,
        modelProvider: live.modelProvider,
        modelProviderAllowFallbacks: live.modelProviderAllowFallbacks,
        modelReasoningEffort: live.modelReasoningEffort,
        modelServiceTier: live.modelServiceTier,
        compactionModel: live.compactionModel,
        compactionProvider: live.compactionProvider,
        compactionProviderAllowFallbacks: live.compactionProviderAllowFallbacks,
        compactionReasoningEffort: live.compactionReasoningEffort,
        compactionServiceTier: live.compactionServiceTier,
        customInstructions: live.customInstructions,
      };
    },
  });

  const karmaStore = new KarmaStore(store.getDatabase());
  const karmaEvaluator = createKarmaEvaluator({
    apiKey: config.openRouterApiKey,
    sidecarUrl: config.karmaSidecarUrl,
    sidecarTimeoutMs: config.karmaSidecarTimeoutMs,
    mode: config.karmaEvaluatorMode,
    gateThreshold: config.karmaGateThreshold,
    getSettings: () => {
      const live = settingsStore.get();
      return {
        model: live.karmaModel,
        confidenceThreshold: live.karmaConfidenceThreshold,
      };
    },
    logger,
  });

  const transcriptionModelCatalog = createOpenRouterTranscriptionModelCatalog({
    logger,
  });
  const eagerAudioTranscription =
    config.asrMode === "local" && Boolean(config.asrSidecarUrl);
  const audioTranscriber =
    config.asrMode === "local" && config.asrSidecarUrl
      ? createSidecarAudioTranscriber({
          baseUrl: config.asrSidecarUrl,
          timeoutMs: config.asrSidecarTimeoutMs,
        })
      : createOpenRouterAudioTranscriber({
          apiKey: config.openRouterApiKey,
          isSttModel: async (modelId) => {
            const catalog = await transcriptionModelCatalog.getCatalog();
            if (catalog.available && catalog.idSet.size > 0) {
              return catalog.idSet.has(modelId);
            }
            return isLikelySttModelId(modelId);
          },
        });

  const withThreadLock = createThreadLockRunner();
  const bot = createBot(config.telegramBotToken, agent, store, undefined, {
    settingsStore,
    audioTranscriber,
    eagerAudioTranscription,
    ownerId: config.admin?.ownerId,
    admin: config.admin
      ? {
          ownerId: config.admin.ownerId,
          webAppUrl: config.admin.webAppUrl,
        }
      : undefined,
    withThreadLock,
    logger,
    prefixGuard,
    karmaStore,
    karmaEvaluator,
    proactiveStore,
    proactiveTriggerClient,
  });

  const reminderScheduler = createReminderScheduler({
    store: reminderStore,
    shouldDeliver: (reminder) => {
      const live = settingsStore.get();
      if (
        !isReplyAllowed(live, {
          chat: { id: reminder.chatId },
          from:
            reminder.createdByUserId !== null
              ? { id: reminder.createdByUserId }
              : undefined,
        })
      ) {
        return "cancel";
      }
      if (!live.repliesEnabled || !live.toolRemindersEnabled) {
        return "defer";
      }
      return "deliver";
    },
    deliver: (reminder) => bot.deliverReminder(reminder),
    logger,
  });

  let latestBotInfo: BotFullInfo | undefined;
  let latestGuestSettingsWarning: string | null = null;
  let httpServer: AdminServerHandle | HealthServerHandle | undefined;

  let shuttingDown = false;
  let stopPromise: Promise<void> | undefined;

  const stopResources = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        try {
          await reminderScheduler.stop();
        } catch (error) {
          logger.error("reminder_scheduler_stop_failed", serializeError(error));
        }
        try {
          await bot.stop();
        } catch (error) {
          logger.error("bot_stop_failed", serializeError(error));
        }
        try {
          await httpServer?.stop();
        } catch (error) {
          logger.error("http_server_stop_failed", serializeError(error));
        }
      })();
    }
    return stopPromise;
  };

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("shutdown_started", { signal });
    void stopResources();
  };

  const onSigint = (): void => shutdown("SIGINT");
  const onSigterm = (): void => shutdown("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  const checkHealth = (): boolean => !shuttingDown && store.ping();

  try {
    const initialSettingsSnapshot = settingsStore.getSnapshot();
    const settings = await ensureGroupBotSettings(bot, {
      desiredGuestQueries: initialSettingsSnapshot.settings.guestModeEnabled,
      allowDisableGuestQueries:
        initialSettingsSnapshot.overriddenKeys.includes("guestModeEnabled"),
      logger,
    });
    latestBotInfo = settings.botInfo;
    latestGuestSettingsWarning = settings.guestSettingsWarning;
    if (settings.groupUpdated) {
      logger.info("group_settings_updated", {
        canJoinGroups: true,
        canReadAllGroupMessages: true,
        note: "Existing groups joined before Privacy Mode was disabled require removing and re-adding the bot or granting it admin rights.",
      });
    }
    if (settings.guestUpdated) {
      logger.info("guest_settings_updated", {
        supportsGuestQueries: settings.botInfo.supports_guest_queries,
      });
    }
    if (settings.guestSettingsWarning) {
      logger.warn("guest_settings_warning", {
        warning: settings.guestSettingsWarning,
        desiredGuestQueries: initialSettingsSnapshot.settings.guestModeEnabled,
        liveGuestQueries: settings.botInfo.supports_guest_queries,
      });
    }

    if (config.admin) {
      httpServer = await createAdminServer({
        host: config.admin.host,
        port: config.admin.port,
        botToken: config.telegramBotToken,
        ownerId: config.admin.ownerId,
        webAppUrl: config.admin.webAppUrl,
        databasePath: config.databasePath,
        openRouterApiKey: config.openRouterApiKey,
        store,
        settingsStore,
        karmaStore,
        mcpStore,
        reminderStore,
        proactiveStore,
        proactiveTriggerClient,
        testMcpServer: (serverId) => toolRegistry.testMcpServer(serverId),
        decisionModelCatalog: createOpenRouterDecisionModelCatalog({ logger }),
        transcriptionModelCatalog,
        agent,
        withThreadLock,
        checkHealth,
        logger,
        getBotInfo: () =>
          toAdminBotInfo(latestBotInfo, latestGuestSettingsWarning),
        reapplyGroupSettings: async () => {
          const result = await ensureGroupBotSettings(bot, {
            desiredGuestQueries: settingsStore.get().guestModeEnabled,
            allowDisableGuestQueries: true,
            logger,
          });
          latestBotInfo = result.botInfo;
          latestGuestSettingsWarning = result.guestSettingsWarning;
          return {
            updated: result.updated,
            bot: toAdminBotInfo(result.botInfo, result.guestSettingsWarning),
          };
        },
        syncGuestModeSetting: async (enabled: boolean) => {
          const result = await syncGuestModeBotSetting(bot, enabled, {
            logger,
            fallbackBotInfo: latestBotInfo,
          });
          if (result.botInfo !== undefined) {
            latestBotInfo = result.botInfo;
          }
          latestGuestSettingsWarning = result.guestSettingsWarning;
          return {
            updated: result.updated,
            bot: toAdminBotInfo(latestBotInfo, latestGuestSettingsWarning),
          };
        },
      });
      logger.info("http_server_listening", {
        mode: "admin",
        url: httpServer.url,
        publicUrl: config.admin.webAppUrl,
        ownerId: config.admin.ownerId,
      });

      await ensureOwnerAdminMenu(bot, {
        ownerId: config.admin.ownerId,
        webAppUrl: config.admin.webAppUrl,
      });
    } else {
      httpServer = createHealthServer({
        host: config.http.host,
        port: config.http.port,
        checkHealth,
        logger,
      });
      logger.info("http_server_listening", {
        mode: "health",
        url: httpServer.url,
      });
    }

    reminderScheduler.start();

    await bot.start({
      drop_pending_updates: false,
      onStart: (botInfo) => {
        latestBotInfo = botInfo;
        if (
          Boolean(botInfo.supports_guest_queries) ===
          settingsStore.get().guestModeEnabled
        ) {
          latestGuestSettingsWarning = null;
        }
        const label = botInfo.username
          ? `@${botInfo.username}`
          : botInfo.first_name;
        logger.info("bot_started", {
          bot: label,
          botId: botInfo.id,
          updateMode: "long-polling",
        });

        if (!botInfo.can_read_all_group_messages) {
          logger.warn("privacy_mode_enabled", {
            canReadAllGroupMessages: false,
            hint: "Passive group messages will not be delivered unless Privacy Mode is disabled or the bot is made a group admin (existing groups need remove + re-add after disabling).",
          });
        }
      },
    });
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    shuttingDown = true;
    await stopResources();
    store.close();
    logger.info("shutdown_complete");
  }
}

if (import.meta.main) {
  if (Bun.argv[2] === "db:backup") {
    process.exitCode = runDbBackupCli(Bun.argv.slice(3));
  } else {
    try {
      await main();
    } catch (error) {
      let format: "json" | "pretty" = "pretty";
      try {
        format = resolveLogFormat(Bun.env);
      } catch {
        format = Bun.env.NODE_ENV?.trim() === "production" ? "json" : "pretty";
      }
      createLogger(format).error("fatal", serializeError(error));
      process.exitCode = 1;
    }
  }
}
