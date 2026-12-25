import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TYPING_REFRESH_INTERVAL_MS,
  startTypingIndicator,
} from "./typing-indicator.ts";

describe("startTypingIndicator", () => {
  test("exports default 4000ms refresh interval, returns synchronously without awaiting initial send, and aborts in-flight initial send on stop()", async () => {
    expect(DEFAULT_TYPING_REFRESH_INTERVAL_MS).toBe(4_000);

    let sendCount = 0;
    let initialResolved = false;
    let initialSignal: AbortSignal | undefined;
    const errors: unknown[] = [];

    const indicator = startTypingIndicator({
      intervalMs: 15,
      sendTyping(signal) {
        sendCount += 1;
        initialSignal = signal;
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        }).then(() => {
          initialResolved = true;
        });
      },
      onError(error) {
        errors.push(error);
      },
    });

    // Returned synchronously with sendTyping already invoked and in flight.
    expect(sendCount).toBe(1);
    expect(initialResolved).toBe(false);
    expect(initialSignal?.aborted).toBe(false);

    indicator.stop();
    expect(initialSignal?.aborted).toBe(true);

    // Must suppress abort error and never arm a refresh timer.
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(sendCount).toBe(1);
    expect(errors).toEqual([]);
  });

  test("catches synchronous throws from sendTyping and reports via onError without unhandled rejection", async () => {
    const errors: unknown[] = [];
    const indicator = startTypingIndicator({
      intervalMs: 0,
      sendTyping() {
        throw new Error("sync boom");
      },
      onError(error) {
        errors.push(error);
      },
    });

    await Promise.resolve();
    indicator.stop();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("sync boom");
  });

  test("chains setTimeout refreshes without overlapping slow sendTyping calls and stops idempotently", async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    let sendCount = 0;

    const indicator = startTypingIndicator({
      intervalMs: 15,
      async sendTyping() {
        sendCount += 1;
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        if (sendCount > 1) {
          // Exceed intervalMs so setInterval would have overlapped; chained setTimeout will not.
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        inFlight -= 1;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 95));
    indicator.stop();
    indicator.stop();
    const countAtStop = sendCount;
    expect(countAtStop).toBeGreaterThanOrEqual(2);
    expect(maxConcurrent).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sendCount).toBe(countAtStop);
  });

  test("aborts in-flight refresh on stop() and suppresses onError for expected abort", async () => {
    const errors: unknown[] = [];
    const signals: AbortSignal[] = [];
    let refreshStarted!: () => void;
    const refreshStartedPromise = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });

    const indicator = startTypingIndicator({
      intervalMs: 10,
      sendTyping(signal) {
        signals.push(signal);
        if (signals.length === 1) {
          return Promise.resolve();
        }
        refreshStarted();
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
      onError(error) {
        errors.push(error);
      },
    });

    await refreshStartedPromise;
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    indicator.stop();
    expect(signals[1]?.aborted).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(errors).toEqual([]);
  });

  test("deduplicates onError to once per turn on persistent errors and recovers on transient errors", async () => {
    const errors: unknown[] = [];
    let calls = 0;
    let resolveThreeCalls!: () => void;
    const threeCallsPromise = new Promise<void>((resolve) => {
      resolveThreeCalls = resolve;
    });

    const indicator = startTypingIndicator({
      intervalMs: 10,
      async sendTyping() {
        calls += 1;
        if (calls >= 3) {
          resolveThreeCalls();
        }
        if (calls <= 2) {
          throw new Error(`Failure #${calls}`);
        }
      },
      onError(error) {
        errors.push(error);
      },
    });

    await threeCallsPromise;
    indicator.stop();

    expect(calls).toBeGreaterThanOrEqual(3);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("Failure #1");
  });

  test("sends initial typing only when intervalMs is non-positive", async () => {
    let calls = 0;
    const indicator = startTypingIndicator({
      intervalMs: 0,
      async sendTyping() {
        calls += 1;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    indicator.stop();
    expect(calls).toBe(1);
  });
});
