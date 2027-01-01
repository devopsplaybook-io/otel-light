import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/AnalyticsQueue", () => ({ analyticsGet: vi.fn() }));
vi.mock("~/services/Utils", () => ({ UtilsDecompressJson: vi.fn() }));

import { createApp } from "vue";
import Log from "../components/Log.vue";
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { UtilsDecompressJson } from "~/services/Utils";

const mockedGet = vi.mocked(analyticsGet);
const mockedDecompress = vi.mocked(UtilsDecompressJson);

describe("Log trace lookup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses top-level trace/span IDs and stores the fetched trace logs", async () => {
    const trace = { traceId: "trace-1", serviceName: "svc" };
    const spans = [{ spanId: "span-1", name: "GET /" }];
    const traceLogs = [{ spanId: "span-1", logText: "inside span" }];

    mockedDecompress.mockResolvedValue([trace] as any);
    mockedGet
      .mockResolvedValueOnce({ data: { traces: "compressed-traces" } })
      .mockResolvedValueOnce({ data: { spans } })
      .mockResolvedValueOnce({ data: { logs: traceLogs } });

    const context: any = {
      // Deliberately no `attributes`: only the top-level IDs are used.
      log: {
        traceId: "trace-1",
        spanId: "span-1",
        logText: "hello",
        time: 1_000_000_000,
      },
      $refs: { logDialog: { showModal: vi.fn(), close: vi.fn() } },
      isShowDialog: false,
      trace: { stale: true },
      traceSpans: [{ stale: true }],
      traceLogs: [{ stale: true }],
      logSpanId: null,
      traceId: null,
    };

    await Log.methods.showLogDialog.call(context);

    expect(mockedGet).toHaveBeenCalledTimes(3);
    expect(mockedGet.mock.calls[0][0]).toBe(
      "/api/analytics/traces?traceId=trace-1",
    );
    expect(mockedGet.mock.calls[1][0]).toBe(
      "/api/analytics/traces/trace-1/spans",
    );
    expect(mockedGet.mock.calls[2][0]).toBe(
      "/api/analytics/traces/trace-1/logs",
    );
    expect(context.trace).toEqual(trace);
    expect(context.traceSpans).toEqual(spans);
    expect(context.logSpanId).toBe("span-1");
    expect(context.traceLogs).toEqual(traceLogs);
  });

  it("encodes a trace id with special characters in every requested URL", async () => {
    const specialId = "a&b#c/d %";
    const encodedId = "a%26b%23c%2Fd%20%25";
    const trace = { traceId: specialId, serviceName: "svc" };

    mockedDecompress.mockResolvedValue([trace] as any);
    mockedGet
      .mockResolvedValueOnce({ data: { traces: "compressed-traces" } })
      .mockResolvedValueOnce({ data: { spans: [] } })
      .mockResolvedValueOnce({ data: { logs: [] } });

    const context: any = {
      log: { traceId: specialId, spanId: null, logText: "hello", time: 1 },
      $refs: { logDialog: { showModal: vi.fn(), close: vi.fn() } },
      isShowDialog: false,
      trace: null,
      traceSpans: [],
      traceLogs: [],
      logSpanId: null,
      traceId: null,
    };

    await Log.methods.showLogDialog.call(context);

    expect(mockedGet.mock.calls[0][0]).toBe(
      `/api/analytics/traces?traceId=${encodedId}`,
    );
    expect(mockedGet.mock.calls[1][0]).toBe(
      `/api/analytics/traces/${encodedId}/spans`,
    );
    expect(mockedGet.mock.calls[2][0]).toBe(
      `/api/analytics/traces/${encodedId}/logs`,
    );
  });

  it("does not query when the log has no top-level trace ID", async () => {
    const context: any = {
      log: { traceId: null, spanId: null, logText: "hello", time: 1 },
      $refs: { logDialog: { showModal: vi.fn(), close: vi.fn() } },
      isShowDialog: false,
      trace: { stale: true },
      traceSpans: [{ stale: true }],
      traceLogs: [{ stale: true }],
      logSpanId: "stale",
      traceId: "stale",
    };

    await Log.methods.showLogDialog.call(context);

    expect(mockedGet).not.toHaveBeenCalled();
    expect(context.trace).toBeNull();
    expect(context.traceSpans).toEqual([]);
    expect(context.traceLogs).toEqual([]);
    expect(context.logSpanId).toBeNull();
  });
});

describe("Log open trace action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("navigates to the encoded trace page using the stored trace id", () => {
    const push = vi.fn();
    const context: any = { traceId: "a&b#c/d %", $router: { push } };

    Log.methods.openTracePage.call(context);

    expect(push).toHaveBeenCalledWith("/traces/a%26b%23c%2Fd%20%25");
  });

  it("accepts an explicit trace id", () => {
    const push = vi.fn();
    const context: any = { traceId: null, $router: { push } };

    Log.methods.openTracePage.call(context, "trace-2");

    expect(push).toHaveBeenCalledWith("/traces/trace-2");
  });

  it("does not navigate without a trace id", () => {
    const push = vi.fn();
    const context: any = { traceId: null, $router: { push } };

    Log.methods.openTracePage.call(context);

    expect(push).not.toHaveBeenCalled();
  });

  it("ignores non-string arguments such as a click event and uses the stored id", () => {
    const push = vi.fn();
    const context: any = { traceId: "trace-1", $router: { push } };

    Log.methods.openTracePage.call(context, new MouseEvent("click"));

    expect(push).toHaveBeenCalledWith("/traces/trace-1");
  });

  it("navigates to the trace page when the dialog Open trace button is clicked", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const push = vi.fn();
    const app = createApp(Log, {
      log: {
        traceId: "trace/a&b",
        spanId: null,
        logText: "hello",
        time: 1_000_000,
      },
    });
    app.config.globalProperties.$router = { push };
    const vm = app.mount(container) as any;
    vm.traceId = "trace/a&b";
    await vm.$nextTick();

    const button = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.includes("Open trace"),
    ) as HTMLButtonElement;
    expect(button).toBeTruthy();
    button.click();

    expect(push).toHaveBeenCalledWith("/traces/trace%2Fa%26b");
    app.unmount();
    container.remove();
  });

  it("discards an earlier dialog fetch chain when another log is opened", async () => {
    const deferred = () => {
      let resolve: (value: unknown) => void = () => {};
      const promise = new Promise((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const pending: Record<string, ReturnType<typeof deferred>> = {};
    const deferredFor = (key: string) => {
      pending[key] = pending[key] || deferred();
      return pending[key];
    };
    mockedDecompress.mockImplementation(async (value: any) =>
      value === "summary-old" ? [{ traceId: "old" }] : [{ traceId: "new" }],
    );
    mockedGet.mockImplementation((url: string) => {
      if (url.startsWith("/api/analytics/traces?traceId=old")) {
        return deferredFor("old-summary").promise as any;
      }
      if (url === "/api/analytics/traces/old/spans") {
        return deferredFor("old-spans").promise as any;
      }
      if (url === "/api/analytics/traces/old/logs") {
        return deferredFor("old-logs").promise as any;
      }
      if (url.startsWith("/api/analytics/traces?traceId=new")) {
        return deferredFor("new-summary").promise as any;
      }
      if (url === "/api/analytics/traces/new/spans") {
        return deferredFor("new-spans").promise as any;
      }
      return deferredFor("new-logs").promise as any;
    });
    const context: any = {
      log: { traceId: "old", spanId: null, logText: "old", time: 1 },
      $refs: { logDialog: { showModal: vi.fn(), close: vi.fn() } },
      isShowDialog: false,
      trace: null,
      traceSpans: [],
      traceLogs: [],
      logSpanId: null,
      traceId: null,
      dialogRequestId: 0,
    };

    const firstChain = Log.methods.showLogDialog.call(context);
    await vi.waitFor(() => expect(mockedGet).toHaveBeenCalledTimes(3));
    context.log = { traceId: "new", spanId: "span-new", logText: "new", time: 2 };
    const secondChain = Log.methods.showLogDialog.call(context);
    await vi.waitFor(() => expect(mockedGet).toHaveBeenCalledTimes(6));

    pending["new-summary"].resolve({ data: { traces: "summary-new" } });
    pending["new-spans"].resolve({ data: { spans: [{ spanId: "span-new" }] } });
    pending["new-logs"].resolve({ data: { logs: [{ spanId: "span-new", logText: "new log" }] } });
    await secondChain;

    pending["old-summary"].resolve({ data: { traces: "summary-old" } });
    pending["old-spans"].resolve({ data: { spans: [{ spanId: "span-old" }] } });
    pending["old-logs"].resolve({ data: { logs: [{ spanId: "span-old", logText: "old log" }] } });
    await firstChain;

    expect(context.trace).toEqual({ traceId: "new" });
    expect(context.traceSpans).toEqual([{ spanId: "span-new" }]);
    expect(context.traceLogs).toEqual([{ spanId: "span-new", logText: "new log" }]);
  });
});
