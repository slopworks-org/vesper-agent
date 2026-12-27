import {
  type CompactThreadResult,
  compactThreadIfNeeded,
  type ContextSummarizer,
  DEFAULT_SOFT_COMPACTION_THRESHOLD_RATIO,
} from "./compaction.ts";
import type { ChatThreadStore } from "./thread-store.ts";

const DEFAULT_BASE_BACKOFF_MS = 10_000;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;

interface ThreadCompactionState {
  inFlight: boolean;
  dirty: boolean;
  targetSeq: number | undefined;
  conflictRetries: number;
  consecutiveFailures: number;
  retryAfterMs: number;
}

export interface BackgroundCompactionCoordinatorOptions {
  store: ChatThreadStore;
  summarizer: ContextSummarizer;
  trackTask: (task: Promise<void>) => Promise<void>;
  thresholdRatio?: number | undefined;
  nowMs?: (() => number) | undefined;
  baseBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
  onError?: ((threadKey: string, error: unknown) => void) | undefined;
}

/**
 * Schedules non-blocking, lock-free thread context compaction after replies.
 *
 * Relies on `compactThreadIfNeeded`'s optimistic concurrency checks
 * (`expectedEpoch` / `expectedStartSeq`) instead of acquiring `withThreadLock`,
 * so summarization never stalls incoming messages or replies.
 */
export class BackgroundCompactionCoordinator {
  private readonly store: ChatThreadStore;
  private readonly summarizer: ContextSummarizer;
  private readonly trackTask: (task: Promise<void>) => Promise<void>;
  private readonly thresholdRatio: number;
  private readonly nowMs: () => number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly onError:
    ((threadKey: string, error: unknown) => void) | undefined;
  private readonly states = new Map<string, ThreadCompactionState>();

  constructor(options: BackgroundCompactionCoordinatorOptions) {
    this.store = options.store;
    this.summarizer = options.summarizer;
    this.trackTask = options.trackTask;
    this.thresholdRatio =
      options.thresholdRatio ?? DEFAULT_SOFT_COMPACTION_THRESHOLD_RATIO;
    this.nowMs = options.nowMs ?? Date.now;
    this.baseBackoffMs = Math.max(
      0,
      options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
    );
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    );
    this.onError = options.onError;
  }

  /**
   * Schedules a background compaction pass if the thread is at or above the
   * soft threshold and not currently in failure backoff.
   *
   * Returns `true` if a new background task was launched, or `false` if the
   * request was skipped (within budget / in backoff) or coalesced into an
   * already in-flight compaction for the same thread.
   */
  schedule(threadKey: string, upToSeq?: number): boolean {
    const existing = this.states.get(threadKey);
    const nextTargetSeq =
      upToSeq !== undefined
        ? existing?.targetSeq !== undefined
          ? Math.max(existing.targetSeq, upToSeq)
          : upToSeq
        : existing?.targetSeq;

    if (existing?.inFlight) {
      existing.dirty = true;
      existing.targetSeq = nextTargetSeq;
      return false;
    }

    if (existing && this.nowMs() < existing.retryAfterMs) {
      existing.targetSeq = nextTargetSeq;
      return false;
    }

    const plan = this.store.planCompaction(
      threadKey,
      this.buildPlanOptions(nextTargetSeq),
    );
    if (!plan) {
      this.states.delete(threadKey);
      return false;
    }

    const state = existing ?? this.getOrCreateState(threadKey);
    state.inFlight = true;
    state.dirty = false;
    state.targetSeq = nextTargetSeq;
    state.conflictRetries = 0;

    void this.trackTask(this.run(threadKey, state));
    return true;
  }

  recordFailure(threadKey: string): void {
    const state = this.getOrCreateState(threadKey);
    this.applyFailureBackoff(state);
  }

  recordSuccess(threadKey: string): void {
    const state = this.states.get(threadKey);
    if (!state) {
      return;
    }
    state.consecutiveFailures = 0;
    state.retryAfterMs = 0;
    state.conflictRetries = 0;
    if (!state.inFlight) {
      this.states.delete(threadKey);
    }
  }

  private async run(
    threadKey: string,
    state: ThreadCompactionState,
  ): Promise<void> {
    try {
      while (true) {
        state.dirty = false;
        let result: CompactThreadResult;
        try {
          result = await compactThreadIfNeeded(
            this.store,
            this.summarizer,
            threadKey,
            this.buildPlanOptions(state.targetSeq),
          );
        } catch (error) {
          this.applyFailureBackoff(state);
          this.onError?.(threadKey, error);
          break;
        }

        if (
          result.reason === "compacted" ||
          result.reason === "within-budget"
        ) {
          state.consecutiveFailures = 0;
          state.retryAfterMs = 0;
          state.conflictRetries = 0;
          if (state.dirty) {
            continue;
          }
          break;
        }

        if (result.reason === "conflict") {
          if (state.dirty) {
            state.conflictRetries = 0;
            continue;
          }
          if (state.conflictRetries < 1) {
            state.conflictRetries += 1;
            continue;
          }
          break;
        }

        // result.reason === "empty-summary"
        this.applyFailureBackoff(state);
        break;
      }
    } finally {
      state.inFlight = false;
      state.dirty = false;
      state.targetSeq = undefined;
      if (state.consecutiveFailures === 0) {
        this.states.delete(threadKey);
      }
    }
  }

  private applyFailureBackoff(state: ThreadCompactionState): void {
    state.consecutiveFailures += 1;
    const delay = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** (state.consecutiveFailures - 1),
    );
    state.retryAfterMs = this.nowMs() + delay;
  }

  private buildPlanOptions(upToSeq: number | undefined) {
    return {
      thresholdRatio: this.thresholdRatio,
      ...(upToSeq !== undefined ? { upToSeq } : {}),
    };
  }

  private getOrCreateState(threadKey: string): ThreadCompactionState {
    let state = this.states.get(threadKey);
    if (!state) {
      state = {
        inFlight: false,
        dirty: false,
        targetSeq: undefined,
        conflictRetries: 0,
        consecutiveFailures: 0,
        retryAfterMs: 0,
      };
      this.states.set(threadKey, state);
    }
    return state;
  }
}
