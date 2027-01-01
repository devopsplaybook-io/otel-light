import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));
vi.mock("~~/services/AnalyticsQueue", () => ({ analyticsGet: vi.fn() }));
vi.mock("~~/services/EventBus", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, handleError: vi.fn() };
});

import axios from "axios";
import { createApp, h } from "vue";
import AlertHistoryPage from "../pages/settings/alert-history.vue";
import { handleError } from "~~/services/EventBus";

const mockedGet = vi.mocked(axios.get);
const mockedHandleError = vi.mocked(handleError);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const mountedApps: Array<{ app: any; container: HTMLElement }> = [];

function mountPage() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(AlertHistoryPage);
  app.component("NuxtLink", {
    props: { to: { type: String, required: true } },
    setup(linkProps, { slots }) {
      return () => h("a", { href: linkProps.to }, slots.default?.());
    },
  });
  const vm = app.mount(container) as any;
  mountedApps.push({ app, container });
  return vm;
}

describe("AlertHistory page loading races", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    (globalThis as any).AuthenticationStore = () => ({
      ensureAuthenticated: vi.fn().mockResolvedValue(true),
      isAdmin: false,
    });
  });

  afterEach(() => {
    while (mountedApps.length) {
      const { app, container } = mountedApps.pop()!;
      app.unmount();
      container.remove();
    }
    vi.restoreAllMocks();
  });

  it("always runs the newest filter change and discards a stale response", async () => {
    const stale = deferred<any>();
    const newest = deferred<any>();
    mockedGet
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(newest.promise);
    const vm = mountPage();
    await flush();

    vm.filters.status = "fired";
    vm.loadEvents(true);
    vm.filters.status = "resolved";
    vm.loadEvents(true);
    await flush();

    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(String(mockedGet.mock.calls[0][0])).toContain("status=fired");
    expect(String(mockedGet.mock.calls[1][0])).toContain("status=resolved");
    expect(vm.loading).toBe(true);

    newest.resolve({
      data: { events: [{ id: "new" }], hasMore: false },
    });
    await flush();
    expect(vm.events).toEqual([{ id: "new" }]);
    expect(vm.loading).toBe(false);

    stale.resolve({
      data: { events: [{ id: "old" }], hasMore: true },
    });
    await flush();
    expect(vm.events).toEqual([{ id: "new" }]);
    expect(vm.hasMore).toBe(false);
    expect(vm.loading).toBe(false);
  });

  it("ignores a stale failure and keeps the newest request loading", async () => {
    const stale = deferred<any>();
    const newest = deferred<any>();
    mockedGet
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(newest.promise);
    const vm = mountPage();
    await flush();

    vm.loadEvents(true);
    vm.loadEvents(true);

    stale.reject(new Error("old failure"));
    await flush();

    expect(mockedHandleError).not.toHaveBeenCalled();
    expect(vm.loading).toBe(true);
    expect(vm.events).toEqual([]);

    newest.resolve({
      data: { events: [{ id: "new" }], hasMore: true },
    });
    await flush();
    expect(vm.events).toEqual([{ id: "new" }]);
    expect(vm.loading).toBe(false);
  });
});
