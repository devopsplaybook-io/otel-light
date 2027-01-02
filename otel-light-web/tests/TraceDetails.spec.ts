import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/AnalyticsQueue", () => ({ analyticsGet: vi.fn() }));
vi.mock("~~/services/AuthService", () => ({
  AuthService: { getAuthHeader: vi.fn() },
}));
vi.mock("~~/services/Config", () => ({ SERVER_URL: "http://api.test" }));
vi.mock("~/services/Utils", () => ({
  UtilsDecompressJson: vi.fn(async (data: any) => data),
}));

import {
  FetchTraceDetails,
  FetchTraceLogs,
  FetchTraceSpans,
} from "../services/TraceDetails";
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "~~/services/AuthService";

const mockedGet = vi.mocked(analyticsGet);
const authHeader = { headers: { Authorization: "Bearer jwt" } };

describe("TraceDetails helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(AuthService.getAuthHeader).mockReturnValue(authHeader);
  });

  it("loads summary, spans and logs with the encoded trace id", async () => {
    const trace = { traceId: "a/b" };
    const spans = [{ spanId: "s1" }];
    const logs = [{ recordId: "l1" }];
    mockedGet
      .mockResolvedValueOnce({ data: { traces: [trace] } })
      .mockResolvedValueOnce({ data: { spans } })
      .mockResolvedValueOnce({ data: { logs } });

    await expect(FetchTraceDetails("a/b")).resolves.toEqual({
      trace,
      traceSpans: spans,
      traceLogs: logs,
    });
    expect(mockedGet).toHaveBeenNthCalledWith(
      1,
      "http://api.test/analytics/traces?traceId=a%2Fb",
      authHeader,
    );
    expect(mockedGet).toHaveBeenNthCalledWith(
      2,
      "http://api.test/analytics/traces/a%2Fb/spans",
      authHeader,
    );
    expect(mockedGet).toHaveBeenNthCalledWith(
      3,
      "http://api.test/analytics/traces/a%2Fb/logs",
      authHeader,
    );
  });

  it("skips the logs request when logs are excluded", async () => {
    mockedGet
      .mockResolvedValueOnce({ data: { traces: [{ traceId: "t1" }] } })
      .mockResolvedValueOnce({ data: { spans: [] } });

    await expect(
      FetchTraceDetails("t1", { includeLogs: false }),
    ).resolves.toEqual({
      trace: { traceId: "t1" },
      traceSpans: [],
      traceLogs: [],
    });
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed spans and logs responses", async () => {
    mockedGet.mockResolvedValueOnce({ data: {} });
    await expect(FetchTraceSpans("t1")).rejects.toThrow(
      "Malformed spans response",
    );

    mockedGet.mockResolvedValueOnce({ data: {} });
    await expect(FetchTraceLogs("t1")).rejects.toThrow(
      "Malformed logs response",
    );
  });
});
