import axios from "axios";

interface QueueItem {
  requestFn: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  priority: boolean;
  onStart?: () => void;
  signal?: AbortSignal;
  detachAbort?: () => void;
  abortActive?: () => void;
}

export interface AnalyticsQueueOptions {
  maxConcurrent?: number;
  maxQueued?: number;
  timeoutMs?: number;
}

export interface AnalyticsEnqueueOptions {
  /** Insert before the first non-priority queued item (FIFO among priority items). */
  priority?: boolean;
  /** Called when a slot is taken, immediately before the request starts. */
  onStart?: () => void;
  /** Caller-owned cancellation signal; aborting it cancels the queued request. */
  signal?: AbortSignal;
}

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_QUEUED = 100;
const DEFAULT_TIMEOUT_MS = 60_000;

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined && signal.reason !== null) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function combineSignals(
  queueSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): AbortSignal {
  if (!callerSignal) return queueSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([queueSignal, callerSignal]);
  }
  return queueSignal;
}

/**
 * Bounded-concurrency queue for analytics API requests (traces, logs, metrics).
 * Only 2 requests execute concurrently: enough for metric charts to load
 * progressively, while keeping the server (which runs each metric query over
 * an indexed time range) below its CPU budget. Server-side downsampling
 * (maxPoints) keeps individual responses small. Failed / timed-out requests
 * are released from the active slot immediately so queued requests can
 * proceed.
 */
export class AnalyticsQueue {
  private readonly queue: QueueItem[] = [];
  private activeCount = 0;
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly timeoutMs: number;

  constructor(options: AnalyticsQueueOptions = {}) {
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  enqueue<T>(
    requestFn: (signal: AbortSignal) => Promise<T>,
    options: AnalyticsEnqueueOptions = {},
  ): Promise<T> {
    const callerSignal = options.signal;
    if (callerSignal?.aborted) {
      return Promise.reject(abortReason(callerSignal));
    }
    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(
        new Error(
          `Analytics queue is full (max ${this.maxQueued} pending requests)`,
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const item: QueueItem = {
        requestFn,
        resolve: resolve as (value: unknown) => void,
        reject,
        priority: options.priority === true,
        onStart: options.onStart,
        signal: callerSignal,
      };
      if (callerSignal) {
        const onAbort = () => this.cancel(item);
        callerSignal.addEventListener("abort", onAbort, { once: true });
        item.detachAbort = () =>
          callerSignal.removeEventListener("abort", onAbort);
      }
      if (item.priority) {
        const index = this.queue.findIndex((queued) => !queued.priority);
        if (index === -1) {
          this.queue.push(item);
        } else {
          this.queue.splice(index, 0, item);
        }
      } else {
        this.queue.push(item);
      }
      this.processQueue();
    });
  }

  private cancel(item: QueueItem): void {
    const index = this.queue.indexOf(item);
    if (index !== -1) {
      this.queue.splice(index, 1);
      item.detachAbort?.();
      item.reject(abortReason(item.signal!));
      return;
    }
    item.abortActive?.();
  }

  private processQueue(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.activeCount++;
      const controller = new AbortController();

      const state: {
        settled: boolean;
        timer: ReturnType<typeof setTimeout> | null;
      } = { settled: false, timer: null };
      const settle = (action: () => void) => {
        if (state.settled) return;
        state.settled = true;
        item.detachAbort?.();
        if (state.timer) {
          clearTimeout(state.timer);
        }
        this.activeCount--;
        action();
        this.processQueue();
      };

      item.abortActive = () => {
        controller.abort();
        settle(() => item.reject(abortReason(item.signal!)));
      };

      state.timer = setTimeout(() => {
        controller.abort();
        settle(() =>
          item.reject(
            new Error(
              `Analytics request timed out after ${this.timeoutMs} ms`,
            ),
          ),
        );
      }, this.timeoutMs);

      const requestSignal = combineSignals(controller.signal, item.signal);

      Promise.resolve()
        .then(() => {
          try {
            item.onStart?.();
          } catch {
            // A UI callback must never break the queue.
          }
          return item.requestFn(requestSignal);
        })
        .then((result) => settle(() => item.resolve(result)))
        .catch((error) => settle(() => item.reject(error)));
    }
  }
}

/** Singleton queue instance shared across the app */
export const analyticsQueue = new AnalyticsQueue();

/**
 * Drop-in replacement for `axios.get` that queues requests targeting
 * analytics endpoints (traces, logs, metrics). Only 2 concurrent
 * requests are allowed.
 */
export function analyticsGet(
  url: string,
  config?: Record<string, unknown>,
  options?: AnalyticsEnqueueOptions,
): Promise<any> {
  const { signal: callerSignal, ...restConfig } = config ?? {};
  return analyticsQueue.enqueue(
    (signal) => axios.get(url, { ...restConfig, signal }),
    {
      ...options,
      signal:
        (callerSignal as AbortSignal | undefined) ?? options?.signal,
    },
  );
}

/**
 * Drop-in replacement for `fetch` that queues requests targeting
 * analytics endpoints. Only 2 concurrent requests are allowed.
 */
export function analyticsFetch(
  url: string,
  init?: RequestInit,
  options?: AnalyticsEnqueueOptions,
): Promise<Response> {
  const { signal: callerSignal, ...restInit } = init ?? {};
  return analyticsQueue.enqueue(
    (signal) => fetch(url, { ...restInit, signal }),
    {
      ...options,
      signal:
        (callerSignal as AbortSignal | undefined) ?? options?.signal,
    },
  );
}
