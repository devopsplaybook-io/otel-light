import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/AnalyticsQueue", () => ({ analyticsGet: vi.fn() }));
vi.mock("~/components/SearchOptions.vue", () => ({
  default: { name: "SearchOptions", render: () => null },
}));
vi.mock("~/components/Loading.vue", () => ({
  default: { name: "Loading", render: () => null },
}));
vi.mock("~/components/FirstRunGuidance.vue", () => ({
  default: { name: "FirstRunGuidance", render: () => null },
}));
vi.mock("~/services/Utils", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    UtilsDecompressJson: vi.fn(async (data: any) =>
      typeof data === "string" ? JSON.parse(data) : data,
    ),
  };
});

import { createApp } from "vue";
import TracesPage from "../pages/traces/index.vue";
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "../services/AuthService";
import { UtilsDecompressJson } from "~/services/Utils";

const mockedGet = vi.mocked(analyticsGet);

const mountedApps: Array<{ app: any; container: HTMLElement }> = [];

function mountPage() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(TracesPage);
  const empty = { render: () => null };
  app.component("TabNavigation", empty);
  app.component("LazyTrace", empty);
  app.component("LazyTraceSpan", empty);
  const vm = app.mount(container) as any;
  mountedApps.push({ app, container });
  return { app, container, vm };
}

describe("Traces page detail loading", () => {
  const authStore = {
    ensureAuthenticated: vi.fn().mockResolvedValue(true),
    hasLogsScope: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    (globalThis as any).AuthenticationStore = () => authStore;
    (globalThis as any).useRouter = () => ({ push: vi.fn() });
    (globalThis as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    while (mountedApps.length) {
      const { app, container } = mountedApps.pop()!;
      app.unmount();
      container.remove();
    }
    vi.restoreAllMocks();
  });

  it("shows a readable error state instead of throwing on a failed fetch", async () => {
    mockedGet.mockRejectedValue(new Error("backend unavailable"));
    const { container, vm } = mountPage();
    vm.traces = [
      {
        traceId: "trace-1",
        name: "GET /",
        serviceName: "svc",
        startTime: 1,
        endTime: 2,
        spanCount: 1,
        nbErrors: 0,
      },
    ];

    await vm.toggleTrace("trace-1");
    await vm.$nextTick();

    expect(vm.traceErrors["trace-1"]).toBe("backend unavailable");
    expect(vm.traceSpans["trace-1"]).toBeUndefined();
    expect(vm.traceLogs["trace-1"]).toBeUndefined();
    expect(container.textContent).toContain(
      "Could not load trace details: backend unavailable",
    );
  });

  it("reports a malformed spans response as an error state", async () => {
    mockedGet.mockResolvedValue({ data: {} });
    const { vm } = mountPage();
    vm.traces = [
      {
        traceId: "trace-2",
        name: "GET /",
        serviceName: "svc",
        startTime: 1,
        endTime: 2,
        spanCount: 1,
        nbErrors: 0,
      },
    ];

    await vm.toggleTrace("trace-2");

    expect(vm.traceErrors["trace-2"]).toBe("Malformed spans response");
  });

  it("clears the error on collapse and stores results on a successful retry", async () => {
    const spans = [{ spanId: "span-1", name: "GET /" }];
    const logs = [{ spanId: "span-1", logText: "hello" }];
    const { vm } = mountPage();
    vm.traceErrors["trace-3"] = "old error";
    mockedGet
      .mockResolvedValueOnce({ data: { spans } })
      .mockResolvedValueOnce({ data: { logs } });

    await vm.toggleTrace("trace-3");

    expect(vm.traceErrors["trace-3"]).toBeUndefined();
    expect(vm.traceSpans["trace-3"]).toEqual(spans);
    expect(vm.traceLogs["trace-3"]).toEqual(logs);

    await vm.toggleTrace("trace-3");
    expect(vm.traceSpans["trace-3"]).toBeUndefined();
    expect(vm.traceLogs["trace-3"]).toBeUndefined();
  });


describe("Traces page race-free loading", () => {
  const authStore = {
    ensureAuthenticated: vi.fn().mockResolvedValue(true),
    hasLogsScope: true,
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function trace(traceId: string, startTime = 1, endTime = 2) {
    return { traceId, name: "GET /", serviceName: "svc", startTime, endTime };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockReset();
    vi.mocked(UtilsDecompressJson).mockImplementation(async (data: any) =>
      typeof data === "string" ? JSON.parse(data) : data,
    );
    localStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    (globalThis as any).AuthenticationStore = () => authStore;
    (globalThis as any).useRouter = () => ({ push: vi.fn() });
    (globalThis as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    while (mountedApps.length) {
      const { app, container } = mountedApps.pop()!;
      app.unmount();
      container.remove();
    }
    vi.restoreAllMocks();
  });

  it("does not fetch traces when unauthenticated", async () => {
    vi.mocked(AuthService.isAuthenticated).mockReturnValue(false);
    const { vm } = mountPage();

    vm.onFilterChanged({ queryString: "from=3600" });
    await flush();

    expect(mockedGet).not.toHaveBeenCalled();
    expect(vm.isLoadingMore).toBe(false);
  });

  it("discards a stale first page and keeps the newest request loading", async () => {
    const stale = deferred<any>();
    const newest = deferred<any>();
    mockedGet
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(newest.promise);
    const { vm } = mountPage();

    vm.onFilterChanged({ queryString: "serviceName=old" });
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(1);
    vm.onFilterChanged({ queryString: "serviceName=new" });
    await flush();

    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(String(mockedGet.mock.calls[0][0])).toContain("serviceName=old");
    expect(String(mockedGet.mock.calls[1][0])).toContain("serviceName=new");

    stale.resolve({
      data: { traces: JSON.stringify([trace("old")]), hasMore: true },
    });
    await flush();
    expect(vm.traces).toEqual([]);
    expect(vm.isLoadingMore).toBe(true);
    expect(vm.loadedOnce).toBe(false);

    newest.resolve({
      data: { traces: JSON.stringify([trace("new")]), hasMore: false },
    });
    await flush();
    expect(vm.traces.map((t: any) => t.traceId)).toEqual(["new"]);
    expect(vm.isLoadingMore).toBe(false);
    expect(vm.loadedOnce).toBe(true);
  });

  it("does not overlap polling refreshes", async () => {
    mockedGet.mockResolvedValueOnce({
      data: { traces: JSON.stringify([trace("t1")]), hasMore: false },
    });
    const { vm } = mountPage();
    vm.onFilterChanged({ queryString: "from=3600" });
    await flush();
    expect(vm.traces).toHaveLength(1);

    const refresh = deferred<any>();
    mockedGet.mockReturnValueOnce(refresh.promise);
    const first = vm.fetchTracesRefresh();
    const second = vm.fetchTracesRefresh();
    await flush();

    expect(mockedGet).toHaveBeenCalledTimes(2);
    refresh.resolve({
      data: { traces: JSON.stringify([]), hasMore: false },
    });
    await Promise.all([first, second]);
    expect(vm.refreshing).toBe(false);
  });

  it("does not merge a refresh response that belongs to a previous filter", async () => {
    mockedGet.mockResolvedValueOnce({
      data: { traces: JSON.stringify([trace("old")]), hasMore: false },
    });
    const { vm } = mountPage();
    vm.onFilterChanged({ queryString: "serviceName=old" });
    await flush();
    expect(vm.traces.map((t: any) => t.traceId)).toEqual(["old"]);

    const refresh = deferred<any>();
    const newPage = deferred<any>();
    mockedGet
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(newPage.promise);
    const refreshPromise = vm.fetchTracesRefresh();
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(2);

    vm.onFilterChanged({ queryString: "serviceName=new" });
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(3);

    refresh.resolve({
      data: {
        traces: JSON.stringify([trace("stale-refresh")]),
        hasMore: false,
      },
    });
    await refreshPromise;
    expect(vm.traces).toEqual([]);
    expect(vm.refreshing).toBe(false);

    newPage.resolve({
      data: { traces: JSON.stringify([trace("new")]), hasMore: false },
    });
    await flush();
    expect(vm.traces.map((t: any) => t.traceId)).toEqual(["new"]);
  });
});});
