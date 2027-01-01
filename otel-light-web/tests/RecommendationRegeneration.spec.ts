import { describe, expect, it, vi } from "vitest";
import {
  RecommendationAwaitRegeneration,
  RECOMMENDATION_REGENERATION_POLL_INTERVAL_MS,
  RECOMMENDATION_REGENERATION_TIMEOUT_MS,
} from "../services/RecommendationRegeneration";

const instantSleep = async (): Promise<void> => undefined;

describe("RecommendationAwaitRegeneration", () => {
  it("resolves true once generatedAt changes", async () => {
    const timestamps = [null, "t0", "t1"];
    let read = 0;

    const found = await RecommendationAwaitRegeneration(
      async () => timestamps[Math.min(read++, timestamps.length - 1)],
      "t0",
      { intervalMs: 10, timeoutMs: 100, sleep: instantSleep },
    );

    expect(found).toBe(true);
    expect(read).toBe(3);
  });

  it("returns false on timeout when the timestamp never changes", async () => {
    const found = await RecommendationAwaitRegeneration(
      async () => "t0",
      "t0",
      { intervalMs: 10, timeoutMs: 30, sleep: instantSleep },
    );

    expect(found).toBe(false);
  });

  it("keeps polling when a read throws", async () => {
    let read = 0;
    const found = await RecommendationAwaitRegeneration(
      async () => {
        read++;
        if (read === 1) {
          throw new Error("network error");
        }
        return "t1";
      },
      "t0",
      { intervalMs: 10, timeoutMs: 100, sleep: instantSleep },
    );

    expect(found).toBe(true);
    expect(read).toBe(2);
  });

  it("does not resolve on an empty or unchanged timestamp", async () => {
    const values = [null, "", "t0"];
    let read = 0;
    const found = await RecommendationAwaitRegeneration(
      async () => values[Math.min(read++, values.length - 1)],
      "t0",
      { intervalMs: 10, timeoutMs: 30, sleep: instantSleep },
    );

    expect(found).toBe(false);
  });

  it("respects the configured interval and timeout", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      sleeps.push(ms);
    };

    await RecommendationAwaitRegeneration(async () => null, null, {
      intervalMs: 25,
      timeoutMs: 100,
      sleep,
    });

    expect(sleeps).toEqual([25, 25, 25, 25]);
  });

  it("exposes sane defaults", () => {
    expect(RECOMMENDATION_REGENERATION_POLL_INTERVAL_MS).toBe(5_000);
    expect(RECOMMENDATION_REGENERATION_TIMEOUT_MS).toBe(300_000);
  });


  it("returns false immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const read = vi.fn(async () => "t1");
    const sleep = vi.fn(instantSleep);

    const found = await RecommendationAwaitRegeneration(read, "t0", {
      intervalMs: 10,
      timeoutMs: 100,
      sleep,
      signal: controller.signal,
    });

    expect(found).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops waiting and polling when aborted during the default sleep", async () => {
    const controller = new AbortController();
    const read = vi.fn(async () => "t1");

    const promise = RecommendationAwaitRegeneration(read, "t0", {
      intervalMs: 10_000,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    controller.abort();

    await expect(promise).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("discards a result that arrives after abort", async () => {
    const controller = new AbortController();
    const found = await RecommendationAwaitRegeneration(
      async () => {
        controller.abort();
        return "t1";
      },
      "t0",
      {
        intervalMs: 10,
        timeoutMs: 100,
        sleep: instantSleep,
        signal: controller.signal,
      },
    );

    expect(found).toBe(false);
  });

  it("passes the abort signal to a custom sleep implementation", async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    await RecommendationAwaitRegeneration(
      async () => {
        controller.abort();
        return "t1";
      },
      "t0",
      {
        intervalMs: 10,
        timeoutMs: 100,
        sleep: async (_ms, signal) => {
          signals.push(signal);
        },
        signal: controller.signal,
      },
    );

    expect(signals).toEqual([controller.signal]);
  });});
