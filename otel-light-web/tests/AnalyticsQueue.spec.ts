import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalyticsQueue, analyticsFetch } from "../services/AnalyticsQueue";

describe("AnalyticsQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("times out a hung request and releases the slot for the queue", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 100 });
    let releaseHung: () => void = () => {};
    const hung = new Promise<void>((resolve) => {
      releaseHung = resolve;
    });

    const first = queue
      .enqueue(() => hung)
      .then(
        () => "first-resolved",
        (error) => error,
      );
    const second = queue.enqueue(() => Promise.resolve("second"));

    await vi.advanceTimersByTimeAsync(100);

    const timedOut = await first;
    expect(timedOut).toBeInstanceOf(Error);
    expect((timedOut as Error).message).toBe(
      "Analytics request timed out after 100 ms",
    );
    await expect(second).resolves.toBe("second");
    expect(vi.getTimerCount()).toBe(0);

    releaseHung();
  });

  it("clears the timeout timer when a request settles quickly", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });

    await expect(queue.enqueue(() => Promise.resolve("fast"))).resolves.toBe(
      "fast",
    );

    expect(vi.getTimerCount()).toBe(0);
  });

  it("normalizes synchronous throws into rejections", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });

    await expect(
      queue.enqueue(() => {
        throw new Error("sync failure");
      }),
    ).rejects.toThrow("sync failure");
  });

  it("aborts the in-flight request when it times out", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 100 });
    let capturedSignal: AbortSignal | null = null;
    let aborted = false;

    const request = queue.enqueue((signal) => {
      capturedSignal = signal;
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise(() => {});
    });
    const assertion = expect(request).rejects.toThrow(
      "Analytics request timed out after 100 ms",
    );

    await vi.advanceTimersByTimeAsync(100);
    await assertion;

    expect(capturedSignal).not.toBeNull();
    expect(capturedSignal!.aborted).toBe(true);
    expect(aborted).toBe(true);
  });

  it("rejects new requests when the pending queue is full", async () => {
    const queue = new AnalyticsQueue({
      maxConcurrent: 1,
      maxQueued: 1,
      timeoutMs: 1000,
    });
    let releaseFirst: (() => void) | null = null;

    const first = queue.enqueue(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = queue.enqueue(() => Promise.resolve("second"));
    await Promise.resolve();

    await expect(queue.enqueue(() => Promise.resolve("third"))).rejects.toThrow(
      "Analytics queue is full (max 1 pending requests)",
    );

    expect(releaseFirst).not.toBeNull();
    releaseFirst!();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBe("second");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs a priority request before earlier normal ones", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });
    let releaseBlocker: () => void = () => {};
    const blocker = queue.enqueue(
      () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }),
    );
    await Promise.resolve();

    const order: string[] = [];
    const first = queue.enqueue(() => {
      order.push("normal-1");
      return Promise.resolve(1);
    });
    const second = queue.enqueue(() => {
      order.push("normal-2");
      return Promise.resolve(2);
    });
    const priority = queue.enqueue(
      () => {
        order.push("priority");
        return Promise.resolve(3);
      },
      { priority: true },
    );

    releaseBlocker();
    await Promise.all([blocker, first, second, priority]);
    expect(order).toEqual(["priority", "normal-1", "normal-2"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("calls onStart once, before the request starts", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });
    const calls: string[] = [];

    await expect(
      queue.enqueue(
        () => {
          calls.push("request");
          return Promise.resolve("ok");
        },
        { onStart: () => calls.push("onStart") },
      ),
    ).resolves.toBe("ok");

    expect(calls).toEqual(["onStart", "request"]);
  });

  it("keeps the queue running when onStart throws", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });

    const first = queue.enqueue(() => Promise.resolve("first"), {
      onStart: () => {
        throw new Error("ui callback failure");
      },
    });
    const second = queue.enqueue(() => Promise.resolve("second"));

    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects immediately when the caller signal is already aborted", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });
    const controller = new AbortController();
    controller.abort();
    const requestFn = vi.fn(() => Promise.resolve("never"));

    await expect(
      queue.enqueue(requestFn, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(requestFn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes a queued request when the caller signal aborts before it starts", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });
    let releaseBlocker: () => void = () => {};
    const blocker = queue.enqueue(
      () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }),
    );
    await Promise.resolve();

    const controller = new AbortController();
    const abortedRequest = vi.fn(() => Promise.resolve("aborted"));
    const second = queue.enqueue(abortedRequest, {
      signal: controller.signal,
    });
    const third = queue.enqueue(() => Promise.resolve("third"));

    controller.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });

    releaseBlocker();
    await expect(blocker).resolves.toBeUndefined();
    await expect(third).resolves.toBe("third");
    expect(abortedRequest).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the active request and frees its slot when the caller signal fires", async () => {
    const queue = new AnalyticsQueue({ maxConcurrent: 1, timeoutMs: 1000 });
    const controller = new AbortController();
    let capturedSignal: AbortSignal | null = null;
    const first = queue.enqueue(
      (signal) => {
        capturedSignal = signal;
        return new Promise(() => {});
      },
      { signal: controller.signal },
    );
    const second = queue.enqueue(() => Promise.resolve("second"));
    await Promise.resolve();

    controller.abort();

    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal).not.toBeNull();
    expect(capturedSignal!.aborted).toBe(true);
    await expect(second).resolves.toBe("second");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forwards the caller signal through analyticsFetch and aborts the fetch", async () => {
    let capturedSignal: AbortSignal | null = null;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      capturedSignal = init.signal as AbortSignal;
      return new Promise(() => {});
    });
    const controller = new AbortController();
    const pending = analyticsFetch("/api/analytics/test", {
      signal: controller.signal,
    });
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal).not.toBeNull();
    expect(capturedSignal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
