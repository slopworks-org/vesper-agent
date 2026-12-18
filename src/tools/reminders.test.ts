import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { isRegularExecuteTool, type Tool } from "@openrouter/agent";
import { ReminderStore } from "../reminder-store.ts";
import { createReminderTools } from "./reminders.ts";

const BASE_NOW = 1_750_000_000_000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function findTool(tools: Tool[], name: string) {
  const found = tools.find(
    (entry) => isRegularExecuteTool(entry) && entry.function.name === name,
  );
  if (!found || !isRegularExecuteTool(found)) {
    throw new Error(`Tool "${name}" not found`);
  }
  return found;
}

describe("createReminderTools", () => {
  test("get_current_time returns UTC ISO and unix ms without triggering side effects", async () => {
    const db = new Database(":memory:");
    try {
      const store = new ReminderStore(db, () => BASE_NOW);
      let sideEffects = 0;
      const tools = createReminderTools({
        store,
        context: {
          threadKey: "-100:0",
          chatId: -100,
          topicId: null,
          senderId: 1,
          senderName: "Alice",
        },
        nowMs: () => BASE_NOW,
        onSideEffect: () => {
          sideEffects++;
        },
      });

      const currentTimeTool = findTool(tools, "get_current_time");
      const raw = (await currentTimeTool.function.execute({})) as string;
      expect(JSON.parse(raw)).toEqual({
        nowIso: new Date(BASE_NOW).toISOString(),
        nowUnixMs: BASE_NOW,
      });
      expect(sideEffects).toBe(0);
    } finally {
      db.close();
    }
  });

  test("schedules, lists, and cancels reminders strictly scoped to trusted context", async () => {
    const db = new Database(":memory:");
    try {
      const store = new ReminderStore(db, () => BASE_NOW);
      let sideEffects = 0;

      const aliceTools = createReminderTools({
        store,
        context: {
          threadKey: "-100:5",
          chatId: -100,
          topicId: 5,
          messageId: 77,
          senderId: 10,
          senderName: "Alice",
          isOwner: false,
        },
        maxPendingPerChat: 2,
        nowMs: () => BASE_NOW,
        onSideEffect: () => {
          sideEffects++;
        },
      });

      const schedule = findTool(aliceTools, "schedule_reminder");
      const list = findTool(aliceTools, "list_reminders");
      const cancel = findTool(aliceTools, "cancel_reminder");

      const res1 = JSON.parse(
        (await schedule.function.execute({
          message: "Review PR",
          delay_minutes: 15,
        })) as string,
      );
      expect(res1.scheduled).toBe(true);
      expect(res1.dueAtIso).toBe(
        new Date(BASE_NOW + 15 * 60_000).toISOString(),
      );
      expect(sideEffects).toBe(1);

      const stored = store.getById(res1.id);
      expect(stored?.threadKey).toBe("-100:5");
      expect(stored?.chatId).toBe(-100);
      expect(stored?.topicId).toBe(5);
      expect(stored?.replyToMessageId).toBe(77);
      expect(stored?.createdByUserId).toBe(10);

      // Schedule second via due_at_iso
      const targetIso = new Date(BASE_NOW + 3_600_000).toISOString();
      const res2 = JSON.parse(
        (await schedule.function.execute({
          message: "Deploy",
          due_at_iso: targetIso,
        })) as string,
      );
      expect(res2.scheduled).toBe(true);
      expect(sideEffects).toBe(2);

      // Third hits maxPendingPerChat cap gracefully
      const capped = (await schedule.function.execute({
        message: "Over cap",
        delay_minutes: 10,
      })) as string;
      expect(capped).toContain("Error scheduling reminder:");
      expect(sideEffects).toBe(2);

      // List reminders returns both in current thread
      const listed = JSON.parse((await list.function.execute({})) as string);
      expect(listed.nowIso).toBe(new Date(BASE_NOW).toISOString());
      expect(listed.reminders).toHaveLength(2);

      // Different non-owner user in same thread cannot cancel Alice's reminder
      const bobTools = createReminderTools({
        store,
        context: {
          threadKey: "-100:5",
          chatId: -100,
          topicId: 5,
          senderId: 20,
          senderName: "Bob",
          isOwner: false,
        },
        nowMs: () => BASE_NOW,
      });
      const bobCancel = findTool(bobTools, "cancel_reminder");
      const forbidden = (await bobCancel.function.execute({
        reminder_id: res1.id,
      })) as string;
      expect(forbidden).toContain("only cancel reminders you created");

      // Owner can cancel Alice's reminder
      const ownerTools = createReminderTools({
        store,
        context: {
          threadKey: "-100:5",
          chatId: -100,
          topicId: 5,
          senderId: 99,
          senderName: "Owner",
          isOwner: true,
        },
        nowMs: () => BASE_NOW,
        onSideEffect: () => {
          sideEffects++;
        },
      });
      const ownerCancel = findTool(ownerTools, "cancel_reminder");
      const ownerResult = JSON.parse(
        (await ownerCancel.function.execute({
          reminder_id: res1.id,
        })) as string,
      );
      expect(ownerResult).toEqual({ cancelled: true, reminderId: res1.id });
      expect(sideEffects).toBe(3);

      // Alice cancels her own second reminder
      const selfResult = JSON.parse(
        (await cancel.function.execute({ reminder_id: res2.id })) as string,
      );
      expect(selfResult).toEqual({ cancelled: true, reminderId: res2.id });
      expect(sideEffects).toBe(4);
    } finally {
      db.close();
    }
  });

  test("validates schedule_reminder time bounds and argument exclusivity", async () => {
    const db = new Database(":memory:");
    try {
      const store = new ReminderStore(db, () => BASE_NOW);
      const tools = createReminderTools({
        store,
        context: { threadKey: "-1:0", chatId: -1, topicId: null },
        nowMs: () => BASE_NOW,
      });
      const schedule = findTool(tools, "schedule_reminder");

      expect(
        (await schedule.function.execute({
          message: "Missing time",
        })) as string,
      ).toContain("Provide either delay_minutes or due_at_iso");

      expect(
        (await schedule.function.execute({
          message: "Both",
          delay_minutes: 5,
          due_at_iso: new Date(BASE_NOW + 300_000).toISOString(),
        })) as string,
      ).toContain("not both");

      expect(
        (await schedule.function.execute({
          message: "Too soon",
          due_at_iso: new Date(BASE_NOW + 10_000).toISOString(),
        })) as string,
      ).toContain("at least 30 seconds");

      expect(
        (await schedule.function.execute({
          message: "Too far",
          due_at_iso: new Date(
            BASE_NOW + 91 * 24 * 60 * 60 * 1_000,
          ).toISOString(),
        })) as string,
      ).toContain("more than 90 days");

      expect(
        (await schedule.function.execute({
          message: "Bad ISO",
          due_at_iso: "not-a-date",
        })) as string,
      ).toContain("Invalid ISO timestamp");

      // Reject timezone-less ISO strings and raw numeric strings
      const withoutTz = new Date(BASE_NOW + 3_600_000)
        .toISOString()
        .replace(/Z$/, "");
      expect(
        (await schedule.function.execute({
          message: "No timezone",
          due_at_iso: withoutTz,
        })) as string,
      ).toContain("explicit timezone offset");

      expect(
        (await schedule.function.execute({
          message: "Numeric string",
          due_at_iso: "12345",
        })) as string,
      ).toContain("explicit timezone offset");

      // Accept ISO-8601 with Z (without seconds/ms) and explicit ±HH:MM offsets
      const targetPlus2h = new Date(BASE_NOW + 2 * 3_600_000);
      const utcNoSeconds = `${targetPlus2h.getUTCFullYear()}-${pad2(targetPlus2h.getUTCMonth() + 1)}-${pad2(targetPlus2h.getUTCDate())}T${pad2(targetPlus2h.getUTCHours())}:${pad2(targetPlus2h.getUTCMinutes())}Z`;
      const resZ = JSON.parse(
        (await schedule.function.execute({
          message: "UTC Z",
          due_at_iso: utcNoSeconds,
        })) as string,
      );
      expect(resZ.scheduled).toBe(true);
      expect(resZ.dueAtIso).toBe(
        new Date(Date.parse(utcNoSeconds)).toISOString(),
      );

      // Same instant expressed as +02:00 offset
      const shiftedForOffset = new Date(
        BASE_NOW + 3 * 3_600_000 + 2 * 3_600_000,
      );
      const offsetIso = `${shiftedForOffset.getUTCFullYear()}-${pad2(shiftedForOffset.getUTCMonth() + 1)}-${pad2(shiftedForOffset.getUTCDate())}T${pad2(shiftedForOffset.getUTCHours())}:${pad2(shiftedForOffset.getUTCMinutes())}:${pad2(shiftedForOffset.getUTCSeconds())}+02:00`;
      const resOffset = JSON.parse(
        (await schedule.function.execute({
          message: "Explicit offset",
          due_at_iso: offsetIso,
        })) as string,
      );
      expect(resOffset.scheduled).toBe(true);
      expect(resOffset.dueAtIso).toBe(
        new Date(BASE_NOW + 3 * 3_600_000).toISOString(),
      );
    } finally {
      db.close();
    }
  });
});
