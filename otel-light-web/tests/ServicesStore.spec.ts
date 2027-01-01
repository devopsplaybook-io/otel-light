import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/AnalyticsQueue", () => ({ analyticsFetch: vi.fn() }));

import { createPinia, setActivePinia } from "pinia";
import { ServicesStore } from "../stores/ServicesStore";
import { analyticsFetch } from "~~/services/AnalyticsQueue";
import { AuthService } from "../services/AuthService";

const CACHE_KEY = "ServicesStore.cache";
const mockedFetch = vi.mocked(analyticsFetch);

function okResponse(data: any) {
  return {
    ok: true,
    status: 200,
    json: async () => data,
  } as any;
}


describe("ServicesStore", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hydrates state from the persisted cache", () => {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        services: ["checkout"],
        serviceVersions: [
          { serviceName: "checkout", serviceVersion: "2.0.0" },
        ],
        lastFetchedAt: 123_456,
      }),
    );
    setActivePinia(createPinia());

    const store = ServicesStore();

    expect(store.services).toEqual(["checkout"]);
    expect(store.serviceVersions).toEqual([
      { serviceName: "checkout", serviceVersion: "2.0.0" },
    ]);
    expect(store.lastFetchedAt).toBe(123_456);
  });

  it("clear() empties the state, removes the cache and stops refreshing", () => {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        services: ["checkout"],
        serviceVersions: [
          { serviceName: "checkout", serviceVersion: "2.0.0" },
        ],
        lastFetchedAt: 123_456,
      }),
    );
    setActivePinia(createPinia());
    const store = ServicesStore();
    store._intervalId = setInterval(() => {}, 60_000);

    store.clear();

    expect(store.services).toEqual([]);
    expect(store.serviceVersions).toEqual([]);
    expect(store.lastFetchedAt).toBe(0);
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
    expect(store._intervalId).toBeNull();
  });

  it("does not request services when unauthenticated", async () => {
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(false);
    const store = ServicesStore();

    await store.fetchServices();
    store.startAutoRefresh();

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(store._intervalId).toBeNull();
  });

  it("logs non-OK responses instead of swallowing them", async () => {
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockedFetch.mockResolvedValue({ ok: false, status: 503 } as any);
    const store = ServicesStore();

    await store.fetchServices();

    expect(consoleError).toHaveBeenCalledWith(
      "Services request failed with HTTP 503",
    );
    expect(store.services).toEqual([]);
  });

  it("logs network failures instead of swallowing them", async () => {
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("network down");
    mockedFetch.mockRejectedValue(error);
    const store = ServicesStore();

    await store.fetchServices();

    expect(consoleError).toHaveBeenCalledWith("Services request failed", error);
  });

  it("auto-refreshes on mount, pauses while hidden and cleans up on stop", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    mockedFetch.mockResolvedValue(
      okResponse({
        services: ["checkout"],
        serviceVersions: [{ serviceName: "checkout", serviceVersion: "1.0.0" }],
      }),
    );
    let hidden = false;
    const hiddenSpy = vi
      .spyOn(document, "hidden", "get")
      .mockImplementation(() => hidden);
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const store = ServicesStore();

    store.startAutoRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(store.services).toEqual(["checkout"]);
    expect(store._intervalId).not.toBeNull();
    expect(addSpy).toHaveBeenCalledWith(
      "visibilitychange",
      expect.any(Function),
    );

    hidden = true;
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedFetch).toHaveBeenCalledTimes(2);

    store.stopAutoRefresh();
    expect(store._intervalId).toBeNull();
    expect(store._visibilityHandler).toBeNull();
    expect(removeSpy).toHaveBeenCalledWith(
      "visibilitychange",
      expect.any(Function),
    );

    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    hiddenSpy.mockRestore();
  });
});
