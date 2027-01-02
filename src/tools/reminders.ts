import { type Tool, tool } from "@openrouter/agent";
import { z } from "zod";
import type { ReminderStore } from "../reminder-store.ts";

interface ReminderToolContext {
  threadKey: string;
  chatId: number;
  topicId: number | null;
  messageId?: number | undefined;
  senderId?: number | undefined;
  senderName?: string | undefined;
  isOwner?: boolean | undefined;
}

export interface ReminderToolsOptions {
  store: ReminderStore;
  context: ReminderToolContext;
  maxPendingPerChat?: number | undefined;
  nowMs?: (() => number) | undefined;
  onSideEffect?: (() => void) | undefined;
}

const MIN_REMINDER_DELAY_MS = 30_000; // 30 seconds
const MAX_REMINDER_DELAY_MS = 90 * 24 * 60 * 60 * 1_000; // 90 days (129,600 minutes)
const STRICT_ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

export function createGetCurrentTimeTool(
  nowMs?: (() => number) | undefined,
): Tool {
  const getNowMs = nowMs ?? (() => Date.now());
  return tool({
    name: "get_current_time",
    description:
      "Get the current UTC timestamp (ISO-8601 and Unix milliseconds) to compute exact reminder times or check the current date/time.",
    inputSchema: z.object({}),
    execute: () => {
      const now = getNowMs();
      return JSON.stringify({
        nowIso: new Date(now).toISOString(),
        nowUnixMs: now,
      });
    },
  });
}

export function createReminderTools(options: ReminderToolsOptions): Tool[] {
  const getNowMs = options.nowMs ?? (() => Date.now());
  const { store, context, maxPendingPerChat, onSideEffect } = options;

  const getCurrentTimeTool = createGetCurrentTimeTool(getNowMs);

  const scheduleReminderTool = tool({
    name: "schedule_reminder",
    description:
      "Schedule a one-time reminder in the current chat thread. Provide either delay_minutes (0.5 to 129600) or due_at_iso (ISO-8601 UTC timestamp, 30 seconds to 90 days from now).",
    inputSchema: z.object({
      message: z.string().trim().min(1).max(500),
      delay_minutes: z.number().min(0.5).max(129_600).optional(),
      due_at_iso: z.string().trim().min(1).optional(),
    }),
    execute: ({ message, delay_minutes, due_at_iso }) => {
      const hasDelay = delay_minutes !== undefined;
      const hasIso = due_at_iso !== undefined;
      if (!hasDelay && !hasIso) {
        return "Error: Provide either delay_minutes or due_at_iso.";
      }
      if (hasDelay && hasIso) {
        return "Error: Provide only one of delay_minutes or due_at_iso, not both.";
      }

      const now = getNowMs();
      let dueAt: number;
      if (hasDelay) {
        dueAt = Math.round(now + delay_minutes * 60_000);
      } else {
        if (!STRICT_ISO_TIMESTAMP_REGEX.test(due_at_iso!)) {
          return `Error: Invalid ISO timestamp "${due_at_iso}". Provide an ISO-8601 timestamp with "Z" or an explicit timezone offset (e.g., "${new Date(now + 3_600_000).toISOString()}" or "2026-12-20T15:00:00+02:00").`;
        }
        const parsed = Date.parse(due_at_iso!);
        if (Number.isNaN(parsed)) {
          return `Error: Invalid ISO timestamp "${due_at_iso}". Provide an ISO-8601 timestamp with "Z" or an explicit timezone offset (e.g., "${new Date(now + 3_600_000).toISOString()}").`;
        }
        dueAt = parsed;
      }

      const deltaMs = dueAt - now;
      if (deltaMs < MIN_REMINDER_DELAY_MS) {
        return "Error: Reminder time must be at least 30 seconds in the future.";
      }
      if (deltaMs > MAX_REMINDER_DELAY_MS) {
        return "Error: Reminder time cannot be more than 90 days in the future.";
      }

      try {
        const created = store.create(
          {
            threadKey: context.threadKey,
            chatId: context.chatId,
            topicId: context.topicId,
            replyToMessageId: context.messageId ?? null,
            createdByUserId: context.senderId ?? null,
            createdByName: context.senderName ?? null,
            message,
            dueAt,
          },
          maxPendingPerChat,
        );
        onSideEffect?.();
        return JSON.stringify({
          scheduled: true,
          id: created.id,
          dueAtIso: new Date(created.dueAt).toISOString(),
          message: created.message,
        });
      } catch (error) {
        const errMessage =
          error instanceof Error ? error.message : String(error);
        return `Error scheduling reminder: ${errMessage}`;
      }
    },
  });

  const listRemindersTool = tool({
    name: "list_reminders",
    description:
      "List all pending reminders scheduled in the current chat thread.",
    inputSchema: z.object({}),
    execute: () => {
      const now = getNowMs();
      const pending = store.listPendingForThread(context.threadKey);
      return JSON.stringify({
        nowIso: new Date(now).toISOString(),
        reminders: pending.map((item) => ({
          id: item.id,
          dueAtIso: new Date(item.dueAt).toISOString(),
          createdByName: item.createdByName,
          message: item.message,
        })),
      });
    },
  });

  const cancelReminderTool = tool({
    name: "cancel_reminder",
    description:
      "Cancel a pending reminder in the current chat thread by its numeric reminder_id.",
    inputSchema: z.object({
      reminder_id: z.number().int().positive(),
    }),
    execute: ({ reminder_id }) => {
      const result = store.cancel(reminder_id, {
        threadKey: context.threadKey,
        requesterUserId: context.senderId ?? null,
        allowAnyUser: context.isOwner === true,
      });

      if (result.cancelled) {
        onSideEffect?.();
        return JSON.stringify({
          cancelled: true,
          reminderId: reminder_id,
        });
      }

      if (result.reason === "forbidden") {
        return `Error: You can only cancel reminders you created (reminder #${reminder_id} belongs to another user).`;
      }
      if (result.reason === "not_pending") {
        return `Error: Reminder #${reminder_id} is no longer pending.`;
      }
      return `Error: Reminder #${reminder_id} was not found in this thread.`;
    },
  });

  return [
    getCurrentTimeTool,
    scheduleReminderTool,
    listRemindersTool,
    cancelReminderTool,
  ];
}
