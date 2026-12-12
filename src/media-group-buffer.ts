export interface MediaGroupBufferOptions<T extends { messageId: number }> {
  debounceMs?: number | (() => number) | undefined;
  maxWaitMs?: number | (() => number) | undefined;
  maxItems?: number | undefined;
  recentFlushedMaxEntries?: number | undefined;
  onFlush: (key: string, items: T[]) => Promise<void> | void;
  onError?: ((key: string, error: unknown) => void) | undefined;
}

interface PendingGroup<T> {
  items: T[];
  seenMessageIds: Set<number>;
  debounceTimer: ReturnType<typeof setTimeout> | undefined;
  maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
}

const DEFAULT_MEDIA_GROUP_DEBOUNCE_MS = 600;
const DEFAULT_MEDIA_GROUP_MAX_WAIT_MS = 2_500;
const DEFAULT_MEDIA_GROUP_MAX_ITEMS = 10;
const DEFAULT_RECENT_FLUSHED_MAX_ENTRIES = 500;

/**
 * Non-blocking album (`media_group_id`) aggregator with sliding debounce,
 * hard max-wait cap, immediate flush at `maxItems`, and recent-flush tracking.
 */
export class MediaGroupBuffer<T extends { messageId: number }> {
  private readonly getDebounceMs: () => number;
  private readonly getMaxWaitMs: () => number;
  private readonly maxItems: number;
  private readonly recentFlushedMaxEntries: number;
  private readonly onFlush: (key: string, items: T[]) => Promise<void> | void;
  private readonly onError: ((key: string, error: unknown) => void) | undefined;

  private readonly pending = new Map<string, PendingGroup<T>>();
  private readonly recentlyFlushed = new Map<string, true>();
  private readonly inFlightFlushes = new Set<Promise<void>>();

  constructor(options: MediaGroupBufferOptions<T>) {
    this.getDebounceMs = () =>
      typeof options.debounceMs === "function"
        ? options.debounceMs()
        : (options.debounceMs ?? DEFAULT_MEDIA_GROUP_DEBOUNCE_MS);
    this.getMaxWaitMs = () =>
      typeof options.maxWaitMs === "function"
        ? options.maxWaitMs()
        : (options.maxWaitMs ?? DEFAULT_MEDIA_GROUP_MAX_WAIT_MS);
    this.maxItems = options.maxItems ?? DEFAULT_MEDIA_GROUP_MAX_ITEMS;
    this.recentFlushedMaxEntries =
      options.recentFlushedMaxEntries ?? DEFAULT_RECENT_FLUSHED_MAX_ENTRIES;
    this.onFlush = options.onFlush;
    this.onError = options.onError;
  }

  add(key: string, item: T): void {
    let group = this.pending.get(key);
    if (!group) {
      group = {
        items: [item],
        seenMessageIds: new Set([item.messageId]),
        debounceTimer: undefined,
        maxWaitTimer: undefined,
      };
      this.pending.set(key, group);

      if (group.items.length >= this.maxItems) {
        this.triggerFlush(key);
        return;
      }

      group.debounceTimer = setTimeout(() => {
        this.triggerFlush(key);
      }, this.getDebounceMs());

      group.maxWaitTimer = setTimeout(() => {
        this.triggerFlush(key);
      }, this.getMaxWaitMs());
      return;
    }

    if (!group.seenMessageIds.has(item.messageId)) {
      group.seenMessageIds.add(item.messageId);
      group.items.push(item);
    }

    if (group.items.length >= this.maxItems) {
      this.triggerFlush(key);
      return;
    }

    if (group.debounceTimer !== undefined) {
      clearTimeout(group.debounceTimer);
    }
    group.debounceTimer = setTimeout(() => {
      this.triggerFlush(key);
    }, this.getDebounceMs());
  }

  wasRecentlyFlushed(key: string): boolean {
    if (!this.recentlyFlushed.has(key)) {
      return false;
    }
    this.recentlyFlushed.delete(key);
    this.recentlyFlushed.set(key, true);
    return true;
  }

  async flushAll(): Promise<void> {
    const keys = [...this.pending.keys()];
    for (const key of keys) {
      this.triggerFlush(key);
    }

    while (this.inFlightFlushes.size > 0) {
      await Promise.all(this.inFlightFlushes);
    }
  }

  private recordRecentlyFlushed(key: string): void {
    if (this.recentFlushedMaxEntries <= 0) {
      return;
    }
    this.recentlyFlushed.delete(key);
    this.recentlyFlushed.set(key, true);
    while (this.recentlyFlushed.size > this.recentFlushedMaxEntries) {
      const oldest = this.recentlyFlushed.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.recentlyFlushed.delete(oldest);
    }
  }

  private triggerFlush(key: string): void {
    const group = this.pending.get(key);
    if (!group) {
      return;
    }

    this.pending.delete(key);
    if (group.debounceTimer !== undefined) {
      clearTimeout(group.debounceTimer);
    }
    if (group.maxWaitTimer !== undefined) {
      clearTimeout(group.maxWaitTimer);
    }

    this.recordRecentlyFlushed(key);

    const sortedItems = group.items.toSorted(
      (a, b) => a.messageId - b.messageId,
    );

    const flushPromise = Promise.resolve()
      .then(() => this.onFlush(key, sortedItems))
      .catch((error: unknown) => {
        if (this.onError) {
          this.onError(key, error);
        } else {
          console.error(`Failed to flush media group ${key}:`, error);
        }
      })
      .finally(() => {
        this.inFlightFlushes.delete(flushPromise);
      });

    this.inFlightFlushes.add(flushPromise);
  }
}
