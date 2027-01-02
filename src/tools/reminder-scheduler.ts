import { type Logger, serializeError } from "../log.ts";
import type { ReminderStore, StoredReminder } from "../reminder-store.ts";

type ReminderDeliveryDecision = "deliver" | "defer" | "cancel";

type ReminderDeliveryFn = (reminder: StoredReminder) => Promise<void>;

export interface ReminderSchedulerOptions {
  store: ReminderStore;
  deliver: ReminderDeliveryFn;
  shouldDeliver?:
    | ((
        reminder: StoredReminder,
      ) => ReminderDeliveryDecision | Promise<ReminderDeliveryDecision>)
    | undefined;
  intervalMs?: number | undefined;
  staleSendingMs?: number | undefined;
  batchSize?: number | undefined;
  nowMs?: (() => number) | undefined;
  logger?: Logger | undefined;
}

export interface ReminderScheduler {
  start(): void;
  stop(): Promise<void>;
  runTick(): Promise<number>;
}

const DEFAULT_INTERVAL_MS = 10_000;
const DEFAULT_STALE_SENDING_MS = 5 * 60_000;
const DEFAULT_BATCH_SIZE = 10;

export function createReminderScheduler(
  options: ReminderSchedulerOptions,
): ReminderScheduler {
  const { store, deliver, shouldDeliver, logger } = options;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const staleSendingMs = options.staleSendingMs ?? DEFAULT_STALE_SENDING_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const getNowMs = options.nowMs ?? (() => Date.now());

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<number> | null = null;

  function recoverStaleSending(): void {
    const recovered = store.recoverStaleSending(getNowMs() - staleSendingMs);
    if (recovered > 0) {
      logger?.info("reminders_recovered_stale_sending", { count: recovered });
    }
  }

  async function executeTick(): Promise<number> {
    recoverStaleSending();
    const due = store.claimDue(getNowMs(), batchSize);
    let deliveredCount = 0;

    for (const reminder of due) {
      let decision: ReminderDeliveryDecision = "deliver";
      if (shouldDeliver) {
        try {
          decision = await shouldDeliver(reminder);
        } catch (error) {
          logger?.warn("reminder_policy_check_failed", {
            reminderId: reminder.id,
            ...serializeError(error),
          });
          store.requeueSending(reminder.id, reminder.claimToken);
          continue;
        }
      }

      if (decision === "defer") {
        store.requeueSending(reminder.id, reminder.claimToken);
        continue;
      }

      if (decision === "cancel") {
        store.markCancelled(
          reminder.id,
          reminder.claimToken,
          "Cancelled by delivery policy",
        );
        continue;
      }

      try {
        await deliver(reminder);
        if (store.markSent(reminder.id, reminder.claimToken, getNowMs())) {
          deliveredCount++;
        } else {
          logger?.warn("reminder_claim_lost", {
            reminderId: reminder.id,
            chatId: reminder.chatId,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        store.markFailed(reminder.id, reminder.claimToken, message);
        logger?.warn("reminder_delivery_failed", {
          reminderId: reminder.id,
          chatId: reminder.chatId,
          ...serializeError(error),
        });
      }
    }

    return deliveredCount;
  }

  function runTick(): Promise<number> {
    if (inFlight !== null) {
      return Promise.resolve(0);
    }

    const run = executeTick().finally(() => {
      inFlight = null;
    });
    inFlight = run;
    return run;
  }

  function start(): void {
    if (timer !== null) {
      return;
    }

    recoverStaleSending();

    timer = setInterval(() => {
      void runTick();
    }, intervalMs);
    timer.unref?.();
  }

  async function stop(): Promise<void> {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (inFlight !== null) {
      await inFlight;
    }
  }

  return {
    start,
    stop,
    runTick,
  };
}
