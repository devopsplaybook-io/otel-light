import Fastify from "fastify";

jest.mock("../utils-std-ts/DbUtilsNoTelemetry", () => ({
  DbUtilsNoTelemetryQuerySQL: jest.fn(),
}));

jest.mock("@devopsplaybook.io/common-utils", () => ({
  ...jest.requireActual("@devopsplaybook.io/common-utils"),
  AuthHasScope: jest.fn(),
}));

jest.mock("../utils-std-ts/DbUtils", () => ({
  DbUtilsGetType: jest.fn(() => "sqlite"),
}));

import { DbUtilsNoTelemetryQuerySQL } from "../utils-std-ts/DbUtilsNoTelemetry";
import { DbUtilsGetType } from "../utils-std-ts/DbUtils";
import { AuthHasScope } from "@devopsplaybook.io/common-utils";
import { AnalyticsTracesRoutes } from "./AnalyticsTracesRoutes";

const deny = (
  mock: jest.Mock,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) =>
  mock.mockImplementation(async (_req: unknown, res: any) => {
    res.status(403).send({ error: "Access Denied", code: "FORBIDDEN" });
    throw new Error("Access Denied");
  });

const denyUnauthenticated = (
  mock: jest.Mock,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) =>
  mock.mockImplementation(async (_req: unknown, res: any) => {
    res
      .status(401)
      .send({ error: "Authentication Required", code: "UNAUTHENTICATED" });
    throw new Error("Authentication Required");
  });

describe("AnalyticsTracesRoutes trace logs", () => {
  let fastify: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    fastify = Fastify();
    await fastify.register(new AnalyticsTracesRoutes().getRoutes, {
      prefix: "/api/analytics/traces",
    });
    await fastify.ready();
  });

  afterAll(async () => {
    await fastify.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (AuthHasScope as jest.Mock).mockResolvedValue(undefined);
    (DbUtilsGetType as jest.Mock).mockReturnValue("sqlite");
    (DbUtilsNoTelemetryQuerySQL as jest.Mock).mockResolvedValue([]);
  });

  it("returns 401 when not authenticated", async () => {
    denyUnauthenticated(AuthHasScope as jest.Mock);

    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/logs",
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("UNAUTHENTICATED");
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  it("requires the logs scope and skips the query when it is denied", async () => {
    deny(AuthHasScope as jest.Mock);

    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/logs",
    });

    expect(res.statusCode).toBe(403);
    expect(AuthHasScope).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "logs",
    );
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  it("returns log-shaped records", async () => {
    (DbUtilsNoTelemetryQuerySQL as jest.Mock).mockResolvedValue([
      {
        recordId: "r-1",
        traceId: "t-1",
        spanId: "s-1",
        serviceName: "svc",
        serviceVersion: "1.0.0",
        severity: "INFO",
        time: 123,
        logText: "hello",
        attributes: '{"key":"value"}',
        keywords: "hello",
      },
    ]);

    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/logs",
    });

    expect(res.statusCode).toBe(200);
    const log = res.json().logs[0];
    expect(log).toMatchObject({
      recordId: "r-1",
      traceId: "t-1",
      spanId: "s-1",
      logText: "hello",
    });
    expect(log.attributes).toEqual({ key: "value" });
    expect(log.rawSpan).toBeUndefined();
  });

  it("still requires the traces scope for the spans endpoint", async () => {
    deny(AuthHasScope as jest.Mock);

    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/spans",
    });

    expect(res.statusCode).toBe(403);
    expect(AuthHasScope).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "traces",
    );
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  // --- M8: time and cursor validation on list ---
  it.each([
    "from=abc",
    "to=12x",
    "from=Infinity",
    "from=NaN",
    "from=1&from=2",
  ])("rejects invalid time parameters on list (%s) without querying", async (qs) => {
    const res = await fastify.inject({
      method: "GET",
      url: `/api/analytics/traces?${qs}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Invalid from/to" });
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  it.each([
    ["afterTime=abc", "Invalid afterTime"],
    ["before=abc", "Invalid before"],
    ["afterTime=Infinity", "Invalid afterTime"],
    ["before=1e309", "Invalid before"],
  ])("rejects invalid cursor parameters (%s)", async (qs, error) => {
    const res = await fastify.inject({
      method: "GET",
      url: `/api/analytics/traces?${qs}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error });
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  it("rejects an invalid offset", async () => {
    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces?offset=-1",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Invalid offset" });
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  it("coerces valid numeric string time and cursor parameters to numbers", async () => {
    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces?from=1000&to=2000&afterTime=1500&before=1900",
    });
    expect(res.statusCode).toBe(200);
    const [sql, params]: [string, unknown[]] = (
      DbUtilsNoTelemetryQuerySQL as jest.Mock
    ).mock.calls[0];
    expect(params.slice(0, 4)).toEqual([1000, 1500, 2000, 1900]);
    for (const value of params.slice(0, 4)) {
      expect(typeof value).toBe("number");
    }
    expect((sql.match(/\?/g) || []).length).toBe(params.length);
  });

  // --- L12: bounded detail endpoints ---
  const spanRow = (i: number) => ({
    traceId: "t-1",
    spanId: `s-${String(i).padStart(4, "0")}`,
    parentSpanId: null,
    name: "op",
    serviceName: "svc",
    serviceVersion: "1",
    startTime: i,
    endTime: i + 1,
    statusCode: 0,
    rawSpan: "{}",
  });

  it("bounds /spans to the default 1000 rows and reports hasMore", async () => {
    (DbUtilsNoTelemetryQuerySQL as jest.Mock).mockResolvedValueOnce(
      Array.from({ length: 1000 }, (_, i) => spanRow(i)),
    );

    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/spans",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().spans).toHaveLength(1000);
    expect(res.json().hasMore).toBe(true);

    const [sql, params]: [string, unknown[]] = (
      DbUtilsNoTelemetryQuerySQL as jest.Mock
    ).mock.calls[0];
    expect(params).toEqual(["t-1", 1000, 0]);
    expect(sql).toContain("FROM traces WHERE traceId = ?");
    expect(sql).toContain("ORDER BY startTime ASC, spanId ASC LIMIT ? OFFSET ?");
    expect(sql).toContain("parentSpanId");
    expect(sql).not.toContain("SELECT *");
    expect((sql.match(/\?/g) || []).length).toBe(params.length);
  });

  it("applies explicit /spans limit and offset and clamps the limit to 1000", async () => {
    (DbUtilsNoTelemetryQuerySQL as jest.Mock)
      .mockResolvedValueOnce([spanRow(5)])
      .mockResolvedValueOnce([]);

    const paged = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/spans?limit=10&offset=5",
    });
    expect(paged.statusCode).toBe(200);
    expect(paged.json().hasMore).toBe(false);
    expect((DbUtilsNoTelemetryQuerySQL as jest.Mock).mock.calls[0][1]).toEqual(
      ["t-1", 10, 5],
    );

    const clamped = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/spans?limit=9999",
    });
    expect(clamped.statusCode).toBe(200);
    expect((DbUtilsNoTelemetryQuerySQL as jest.Mock).mock.calls[1][1]).toEqual(
      ["t-1", 1000, 0],
    );
  });

  it.each([
    ["limit=abc", "Invalid limit"],
    ["limit=0", "Invalid limit"],
    ["limit=1.5", "Invalid limit"],
    ["offset=-1", "Invalid offset"],
    ["offset=abc", "Invalid offset"],
  ])("rejects invalid detail paging (%s)", async (qs, error) => {
    const res = await fastify.inject({
      method: "GET",
      url: `/api/analytics/traces/t-1/spans?${qs}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error });
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  it("bounds /logs, selects explicit columns and uses PostgreSQL placeholders", async () => {
    (DbUtilsGetType as jest.Mock).mockReturnValue("postgres");

    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/logs?limit=5&offset=2",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ logs: [], hasMore: false });

    const [sql, params]: [string, unknown[]] = (
      DbUtilsNoTelemetryQuerySQL as jest.Mock
    ).mock.calls[0];
    expect(sql).not.toContain("SELECT *");
    expect(sql).toContain(
      'SELECT "time", "severity", "serviceName", "serviceVersion", "traceId", "spanId", "logText", "attributes", "recordId" FROM logs WHERE "traceId" = $1 ORDER BY "time" ASC, "recordId" ASC LIMIT $2 OFFSET $3',
    );
    expect(params).toEqual(["t-1", 5, 2]);
  });

  it("uses PostgreSQL placeholders for /spans and applies the cap", async () => {
    (DbUtilsGetType as jest.Mock).mockReturnValue("postgres");

    const res = await fastify.inject({
      method: "GET",
      url: "/api/analytics/traces/t-1/spans?limit=2&offset=1",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ spans: [], hasMore: false });

    const [sql, params]: [string, unknown[]] = (
      DbUtilsNoTelemetryQuerySQL as jest.Mock
    ).mock.calls[0];
    expect(sql).toContain(
      'SELECT "traceId", "spanId", "parentSpanId", "name", "serviceName", "serviceVersion", "startTime", "endTime", "statusCode", "rawSpan" FROM traces WHERE "traceId" = $1 ORDER BY "startTime" ASC, "spanId" ASC LIMIT $2 OFFSET $3',
    );
    expect(params).toEqual(["t-1", 2, 1]);
  });
});
