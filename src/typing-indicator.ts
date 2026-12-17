export const DEFAULT_TYPING_REFRESH_INTERVAL_MS = 4_000;

export interface TypingIndicatorOptions {
  intervalMs?: number | undefined;
  sendTyping: (signal: AbortSignal) => Promise<void>;
  onError?: ((error: unknown) => void) | undefined;
}

export interface TypingIndicator {
  stop: () => void;
}

export async function startTypingIndicator(
  options: TypingIndicatorOptions,
): Promise<TypingIndicator> {
  const intervalMs = options.intervalMs ?? DEFAULT_TYPING_REFRESH_INTERVAL_MS;
  const shouldRefresh = Number.isFinite(intervalMs) && intervalMs > 0;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlightController: AbortController | undefined;
  let errorReported = false;

  const reportError = (error: unknown): void => {
    if (errorReported) {
      return;
    }
    errorReported = true;
    options.onError?.(error);
  };

  const runSend = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    const controller = new AbortController();
    inFlightController = controller;
    try {
      await options.sendTyping(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted && !stopped) {
        reportError(error);
      }
    } finally {
      if (inFlightController === controller) {
        inFlightController = undefined;
      }
    }
  };

  const scheduleNext = (): void => {
    if (stopped || !shouldRefresh) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, intervalMs);
  };

  const tick = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    await runSend();
    scheduleNext();
  };

  await runSend();
  scheduleNext();

  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      inFlightController?.abort();
    },
  };
}
