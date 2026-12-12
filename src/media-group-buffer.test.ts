import { describe, expect, test } from "bun:test";
import { MediaGroupBuffer } from "./media-group-buffer.ts";

interface TestItem {
  messageId: number;
  label: string;
}

describe("MediaGroupBuffer", () => {
  test("debounces, deduplicates, and sorts items by messageId ASC", async () => {
    const flushed: Array<{ key: string; items: TestItem[] }> = [];
    const buffer = new MediaGroupBuffer<TestItem>({
      debounceMs: 30,
      maxWaitMs: 500,
      onFlush(key, items) {
        flushed.push({ key, items });
      },
    });

    buffer.add("g1", { messageId: 12, label: "third" });
    buffer.add("g1", { messageId: 10, label: "first" });
    buffer.add("g1", { messageId: 12, label: "duplicate" });
    buffer.add("g1", { messageId: 11, label: "second" });

    expect(flushed).toHaveLength(0);
    await Bun.sleep(60);

    expect(flushed).toEqual([
      {
        key: "g1",
        items: [
          { messageId: 10, label: "first" },
          { messageId: 11, label: "second" },
          { messageId: 12, label: "third" },
        ],
      },
    ]);
    expect(buffer.wasRecentlyFlushed("g1")).toBe(true);
    expect(buffer.wasRecentlyFlushed("other")).toBe(false);
  });

  test("flushes immediately when maxItems is reached", async () => {
    const flushed: Array<{ key: string; items: TestItem[] }> = [];
    const buffer = new MediaGroupBuffer<TestItem>({
      debounceMs: 5_000,
      maxWaitMs: 10_000,
      maxItems: 3,
      onFlush(key, items) {
        flushed.push({ key, items });
      },
    });

    buffer.add("g1", { messageId: 3, label: "c" });
    buffer.add("g1", { messageId: 1, label: "a" });
    expect(flushed).toHaveLength(0);

    buffer.add("g1", { messageId: 2, label: "b" });
    await buffer.flushAll();

    expect(flushed).toEqual([
      {
        key: "g1",
        items: [
          { messageId: 1, label: "a" },
          { messageId: 2, label: "b" },
          { messageId: 3, label: "c" },
        ],
      },
    ]);
  });

  test("enforces maxWaitMs ceiling even when debounce keeps resetting", async () => {
    const flushed: Array<{ key: string; items: TestItem[] }> = [];
    const buffer = new MediaGroupBuffer<TestItem>({
      debounceMs: 40,
      maxWaitMs: 70,
      maxItems: 10,
      onFlush(key, items) {
        flushed.push({ key, items });
      },
    });

    buffer.add("g1", { messageId: 1, label: "1" });
    await Bun.sleep(25);
    buffer.add("g1", { messageId: 2, label: "2" });
    await Bun.sleep(25);
    buffer.add("g1", { messageId: 3, label: "3" });
    await Bun.sleep(35);

    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.items.map((item) => item.messageId)).toEqual([1, 2, 3]);
    await buffer.flushAll();
  });

  test("flushAll drains pending timers, awaits async onFlush, and bounds recentlyFlushed", async () => {
    let completed = false;
    const errors: Array<{ key: string; error: unknown }> = [];
    const buffer = new MediaGroupBuffer<TestItem>({
      debounceMs: 5_000,
      maxWaitMs: 5_000,
      recentFlushedMaxEntries: 2,
      async onFlush(key) {
        if (key === "boom") {
          throw new Error("flush failure");
        }
        await Bun.sleep(20);
        completed = true;
      },
      onError(key, error) {
        errors.push({ key, error });
      },
    });

    buffer.add("g1", { messageId: 1, label: "a" });
    buffer.add("g2", { messageId: 2, label: "b" });
    buffer.add("boom", { messageId: 3, label: "c" });

    await buffer.flushAll();

    expect(completed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.key).toBe("boom");
    expect(buffer.wasRecentlyFlushed("g1")).toBe(false);
    expect(buffer.wasRecentlyFlushed("g2")).toBe(true);
    expect(buffer.wasRecentlyFlushed("boom")).toBe(true);
  });
});
