export type ThreadLockRunner = (
  threadKey: string,
  fn: () => Promise<void>,
) => Promise<void>;

export interface TriggerClassification {
  kind: "passive" | "trigger";
  senderId?: number | undefined;
}

export interface BatchEntry<TItem> {
  item: TItem;
  isTrigger: boolean;
  senderId?: number | undefined;
}

export interface ThreadTurnHandle<TItem> {
  readonly threadKey: string;
  readonly activeSenderId: number | undefined;
  /**
   * Phase 2 (pre-LLM prep): absorbs queued same-author triggers (and any
   * intervening passive items up to the last same-author trigger before any
   * trigger from a different author). Absorbed items settle with this turn.
   */
  takePreLlmBatch(): BatchEntry<TItem>[];
  /**
   * Phase 3 (mid-tool-loop steering): selectively pops same-author triggers
   * (stopping before any trigger from a different author) while leaving passive
   * items and other authors' triggers in the pending queue for post-reply
   * draining. Popped triggers settle with this turn.
   */
  takeSteeringTriggers(): TItem[];
}

export interface ThreadSteeringCoordinatorOptions<TItem> {
  withThreadLock: ThreadLockRunner;
  trackTask?: ((promise: Promise<void>) => Promise<void>) | undefined;
  classify: (threadKey: string, item: TItem) => TriggerClassification;
  onPassive: (threadKey: string, item: TItem) => Promise<void> | void;
  onTurn: (
    threadKey: string,
    initialBatch: readonly BatchEntry<TItem>[],
    handle: ThreadTurnHandle<TItem>,
  ) => Promise<void>;
  onDetachedError?: ((threadKey: string, error: unknown) => void) | undefined;
}

interface QueueNode<TItem> {
  item: TItem;
  resolve: () => void;
  reject: (error: unknown) => void;
  settled: Promise<void>;
}

interface ThreadState<TItem> {
  pending: QueueNode<TItem>[];
  workerPromise: Promise<void> | null;
}

/**
 * Coordinates per-thread FIFO ingestion, zero-debounce same-author coalescing
 * (Phases 1 & 2), and selective mid-tool-loop steering (Phase 3) while keeping
 * thread turns serialized under `withThreadLock` and preserving causality for
 * unabsorbed passive messages and other authors' triggers.
 */
export class ThreadSteeringCoordinator<TItem> {
  private readonly options: ThreadSteeringCoordinatorOptions<TItem>;
  private readonly threads = new Map<string, ThreadState<TItem>>();

  constructor(options: ThreadSteeringCoordinatorOptions<TItem>) {
    this.options = options;
  }

  enqueue(threadKey: string, item: TItem): Promise<void> {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const settled = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    let state = this.threads.get(threadKey);
    if (!state) {
      state = { pending: [], workerPromise: null };
      this.threads.set(threadKey, state);
    }
    state.pending.push({ item, resolve, reject, settled });

    if (state.workerPromise === null) {
      this.startWorker(threadKey, state);
    }
    return settled;
  }

  enqueueDetached(threadKey: string, item: TItem): void {
    void this.enqueue(threadKey, item).catch((error) => {
      if (this.options.onDetachedError) {
        this.options.onDetachedError(threadKey, error);
      } else {
        console.error(
          `Unhandled error in thread steering worker (${threadKey}):`,
          error,
        );
      }
    });
  }

  hasPendingWork(): boolean {
    for (const state of this.threads.values()) {
      if (state.pending.length > 0 || state.workerPromise !== null) {
        return true;
      }
    }
    return false;
  }

  async drain(): Promise<void> {
    while (true) {
      const workers = [...this.threads.values()]
        .map((s) => s.workerPromise)
        .filter((p): p is Promise<void> => p !== null);
      if (workers.length === 0) break;
      await Promise.all(workers);
    }
  }

  private startWorker(threadKey: string, state: ThreadState<TItem>): void {
    let tracked!: Promise<void>;
    const run = async (): Promise<void> => {
      try {
        while (state.pending.length > 0) {
          await this.options.withThreadLock(threadKey, () =>
            this.processNextUnit(threadKey, state),
          );
        }
      } catch (error) {
        for (const node of state.pending.splice(0)) {
          node.reject(error);
        }
      } finally {
        if (state.workerPromise === tracked) {
          state.workerPromise = null;
        }
        if (state.pending.length > 0) {
          this.startWorker(threadKey, state);
        } else if (this.threads.get(threadKey) === state) {
          this.threads.delete(threadKey);
        }
      }
    };

    tracked = this.options.trackTask ? this.options.trackTask(run()) : run();
    state.workerPromise = tracked;
  }

  private async processNextUnit(
    threadKey: string,
    state: ThreadState<TItem>,
  ): Promise<void> {
    let firstTriggerClass: TriggerClassification | undefined;

    while (state.pending.length > 0) {
      const head = state.pending[0]!;
      let classification: TriggerClassification;
      try {
        classification = this.options.classify(threadKey, head.item);
      } catch (error) {
        state.pending.shift();
        head.reject(error);
        continue;
      }
      if (classification.kind === "trigger") {
        firstTriggerClass = classification;
        break;
      }
      state.pending.shift();
      try {
        await this.options.onPassive(threadKey, head.item);
        head.resolve();
      } catch (error) {
        head.reject(error);
      }
    }

    if (firstTriggerClass === undefined || state.pending.length === 0) {
      return;
    }

    const firstNode = state.pending.shift()!;
    const activeSenderId = firstTriggerClass.senderId;
    const turnNodes: QueueNode<TItem>[] = [firstNode];
    const absorbPreLlm = (): BatchEntry<TItem>[] => {
      if (activeSenderId === undefined) return [];
      const extracted = this.extractPreLlmBatch(
        threadKey,
        state,
        activeSenderId,
      );
      return extracted.map(({ node, isTrigger, senderId }) => {
        turnNodes.push(node);
        return { item: node.item, isTrigger, senderId };
      });
    };

    const initialBatch: BatchEntry<TItem>[] = [
      { item: firstNode.item, isTrigger: true, senderId: activeSenderId },
      ...absorbPreLlm(),
    ];

    let turnActive = true;
    const handle: ThreadTurnHandle<TItem> = {
      threadKey,
      activeSenderId,
      takePreLlmBatch: () => (turnActive ? absorbPreLlm() : []),
      takeSteeringTriggers: () => {
        if (!turnActive || activeSenderId === undefined) return [];
        const extracted = this.extractSteeringTriggers(
          threadKey,
          state,
          activeSenderId,
        );
        turnNodes.push(...extracted);
        return extracted.map((node) => node.item);
      },
    };

    try {
      await this.options.onTurn(threadKey, initialBatch, handle);
      turnActive = false;
      for (const node of turnNodes) node.resolve();
    } catch (error) {
      turnActive = false;
      for (const node of turnNodes) node.reject(error);
    }
  }

  private scanSameAuthor(
    threadKey: string,
    state: ThreadState<TItem>,
    activeSenderId: number,
  ): {
    classifications: TriggerClassification[];
    matchedTriggerIndices: number[];
  } {
    const classifications: TriggerClassification[] = [];
    const matchedTriggerIndices: number[] = [];

    for (let i = 0; i < state.pending.length; i += 1) {
      let c: TriggerClassification;
      try {
        c = this.options.classify(threadKey, state.pending[i]!.item);
      } catch {
        break;
      }
      classifications.push(c);
      if (c.kind === "trigger") {
        if (c.senderId === activeSenderId) {
          matchedTriggerIndices.push(i);
        } else {
          break;
        }
      }
    }
    return { classifications, matchedTriggerIndices };
  }

  private extractPreLlmBatch(
    threadKey: string,
    state: ThreadState<TItem>,
    activeSenderId: number,
  ): Array<{
    node: QueueNode<TItem>;
    isTrigger: boolean;
    senderId?: number | undefined;
  }> {
    const { classifications, matchedTriggerIndices } = this.scanSameAuthor(
      threadKey,
      state,
      activeSenderId,
    );
    const lastIdx = matchedTriggerIndices.at(-1);
    if (lastIdx === undefined) return [];

    return state.pending.splice(0, lastIdx + 1).map((node, index) => {
      const c = classifications[index]!;
      return { node, isTrigger: c.kind === "trigger", senderId: c.senderId };
    });
  }

  private extractSteeringTriggers(
    threadKey: string,
    state: ThreadState<TItem>,
    activeSenderId: number,
  ): QueueNode<TItem>[] {
    const { matchedTriggerIndices } = this.scanSameAuthor(
      threadKey,
      state,
      activeSenderId,
    );
    if (matchedTriggerIndices.length === 0) return [];

    const matchedSet = new Set(matchedTriggerIndices);
    const extracted: QueueNode<TItem>[] = [];
    const remaining: QueueNode<TItem>[] = [];
    for (let i = 0; i < state.pending.length; i += 1) {
      (matchedSet.has(i) ? extracted : remaining).push(state.pending[i]!);
    }
    state.pending = remaining;
    return extracted;
  }
}
