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
vi.mock("@devopsplaybook.io/common-web/services/ClipboardService", () => ({
  ClipboardWriteText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("~~/services/EventBus", () => ({
  handleError: vi.fn(),
  EventBus: { emit: vi.fn() },
  EventTypes: { ALERT_MESSAGE: "alert-message" },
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
import LogsPage from "../pages/logs/index.vue";
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "../services/AuthService";
import { UtilsDecompressJson } from "~/services/Utils";
import { ClipboardWriteText } from "@devopsplaybook.io/common-web/services/ClipboardService";
import { EventBus } from "~~/services/EventBus";

const mockedGet = vi.mocked(analyticsGet);

const mountedApps: Array<{ app: any; container: HTMLElement }> = [];

function mountPage() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(LogsPage);
  const empty = { render: () => null };
  app.component("LazyLog", empty);
  const vm = app.mount(container) as any;
  mountedApps.push({ app, container });
  return vm;
}

describe("Logs page copy link action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    (globalThis as any).AuthenticationStore = () => ({
      ensureAuthenticated: vi.fn().mockResolvedValue(true),
    });
    (globalThis as any).useRouter = () => ({ push: vi.fn() });
    (globalThis as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    window.history.replaceState({}, "", "/logs?keywords=error");
  });

  afterEach(() => {
    while (mountedApps.length) {
      const { app, container } = mountedApps.pop()!;
      app.unmount();
      container.remove();
    }
    vi.restoreAllMocks();
  });

  it("copies the current filtered URL and reports it", async () => {
    const vm = mountPage();

    await vm.copyFilterLink();

    expect(ClipboardWriteText).toHaveBeenCalledWith(window.location.href);
    expect(EventBus.emit).toHaveBeenCalledWith("alert-message", {
      type: "info",
      text: "Link copied",
    });
    expect(vm.copiedLink).toBe(true);
  });


describe("Logs page race-free loading", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function log(recordId: string, time = 1) {
    return { recordId, time, logText: "hello", serviceName: "svc", severity: "INFO" };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockReset();
    vi.mocked(UtilsDecompressJson).mockImplementation(async (data: any) =>
      typeof data === "string" ? JSON.parse(data) : data,
    );
    localStorage.clear();
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    (globalThis as any).AuthenticationStore = () => ({
      ensureAuthenticated: vi.fn().mockResolvedValue(true),
    });
    (globalThis as any).useRouter = () => ({ push: vi.fn() });
    (globalThis as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    window.history.replaceState({}, "", "/logs?keywords=error");
  });

  afterEach(() => {
    while (mountedApps.length) {
      const { app, container } = mountedApps.pop()!;
      app.unmount();
      container.remove();
    }
    vi.restoreAllMocks();
  });

  it("discards a stale first page and keeps the newest request loading", async () => {
    const stale = deferred<any>();
    const newest = deferred<any>();
    mockedGet
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(newest.promise);
    const vm = mountPage();

    vm.onFilterChanged({ queryString: "keywords=old" });
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(1);
    vm.onFilterChanged({ queryString: "keywords=new" });
    await flush();

    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(String(mockedGet.mock.calls[0][0])).toContain("keywords=old");
    expect(String(mockedGet.mock.calls[1][0])).toContain("keywords=new");

    stale.resolve({
      data: { logs: JSON.stringify([log("old")]), hasMore: true },
    });
    await flush();
    expect(vm.logs).toEqual([]);
    expect(vm.isLoadingMore).toBe(true);
    expect(vm.loadedOnce).toBe(false);

    newest.resolve({
      data: { logs: JSON.stringify([log("new")]), hasMore: false },
    });
    await flush();
    expect(vm.logs.map((l: any) => l.recordId)).toEqual(["new"]);
    expect(vm.isLoadingMore).toBe(false);
    expect(vm.loadedOnce).toBe(true);
  });

  it("does not overlap polling refreshes", async () => {
    mockedGet.mockResolvedValueOnce({
      data: { logs: JSON.stringify([log("l1")]), hasMore: false },
    });
    const vm = mountPage();
    vm.onFilterChanged({ queryString: "from=3600" });
    await flush();
    expect(vm.logs).toHaveLength(1);

    const refresh = deferred<any>();
    mockedGet.mockReturnValueOnce(refresh.promise);
    const first = vm.fetchLogsRefresh();
    const second = vm.fetchLogsRefresh();
    await flush();

    expect(mockedGet).toHaveBeenCalledTimes(2);
    refresh.resolve({
      data: { logs: JSON.stringify([]), hasMore: false },
    });
    await Promise.all([first, second]);
    expect(vm.refreshing).toBe(false);
  });

  it("does not merge a refresh response that belongs to a previous filter", async () => {
    mockedGet.mockResolvedValueOnce({
      data: { logs: JSON.stringify([log("old")]), hasMore: false },
    });
    const vm = mountPage();
    vm.onFilterChanged({ queryString: "keywords=old" });
    await flush();
    expect(vm.logs.map((l: any) => l.recordId)).toEqual(["old"]);

    const refresh = deferred<any>();
    const newPage = deferred<any>();
    mockedGet
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(newPage.promise);
    const refreshPromise = vm.fetchLogsRefresh();
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(2);

    vm.onFilterChanged({ queryString: "keywords=new" });
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(3);

    refresh.resolve({
      data: {
        logs: JSON.stringify([log("stale-refresh")]),
        hasMore: false,
      },
    });
    await refreshPromise;
    expect(vm.logs).toEqual([]);
    expect(vm.refreshing).toBe(false);

    newPage.resolve({
      data: { logs: JSON.stringify([log("new")]), hasMore: false },
    });
    await flush();
    expect(vm.logs.map((l: any) => l.recordId)).toEqual(["new"]);
  });
});});
