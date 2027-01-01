import Fastify from "fastify";
import http from "http";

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

jest.mock("./AnalyticsUtils", () => ({
  ...jest.requireActual("./AnalyticsUtils"),
  AnalyticsUtilsCompressJson: jest.fn(),
}));

import { DbUtilsNoTelemetryQuerySQL } from "../utils-std-ts/DbUtilsNoTelemetry";
import { AuthHasScope } from "@devopsplaybook.io/common-utils";
import { DbUtilsGetType } from "../utils-std-ts/DbUtils";
import { AnalyticsUtilsCompressJson } from "./AnalyticsUtils";
import { AnalyticsStatsRoutes } from "./AnalyticsStatsRoutes";

const ERROR_STATUS = 2;
const MINUTE_NS = 60 * 1_000_000_000;

function postgresPlaceholders(sql: string): number[] {
  return [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
}

function sqlitePlaceholders(sql: string): number {
  return (sql.match(/\?/g) || []).length;
}

describe("AnalyticsStatsRoutes", () => {
  let fastify: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    fastify = Fastify();
    await fastify.register(new AnalyticsStatsRoutes().getRoutes, {
      prefix: "/api/analytics",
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
    (AnalyticsUtilsCompressJson as jest.Mock).mockResolvedValue(
      "compressed-groups",
    );
  });

  it("returns 401 when not authenticated", async () => {
    (AuthHasScope as jest.Mock).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (_req: unknown, res: any) => {
        res
          .status(401)
          .send({ error: "Authentication Required", code: "UNAUTHENTICATED" });
        throw new Error("Authentication Required");
      },
    );

    for (const url of ["/api/analytics/traces/stats", "/api/analytics/traces/summary"]) {
      const res = await fastify.inject({ method: "GET", url });
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("UNAUTHENTICATED");
    }
    expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
  });

  it.each(["/api/analytics/traces/stats", "/api/analytics/traces/summary"])(
    "rejects invalid from/to on %s without querying",
    async (url) => {
      for (const qs of ["from=abc", "to=12x", "from=NaN", "from=1e309"]) {
        const res = await fastify.inject({
          method: "GET",
          url: `${url}?${qs}`,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: "Invalid from/to" });
      }
      expect(DbUtilsNoTelemetryQuerySQL).not.toHaveBeenCalled();
    },
  );

  describe("GET /api/analytics/traces/stats (postgres)", () => {
    beforeEach(() => {
      (DbUtilsGetType as jest.Mock).mockReturnValue("postgres");
    });

    it("uses canonical roots and LATERAL per root with consistent placeholders", async () => {
      (DbUtilsNoTelemetryQuerySQL as jest.Mock)
        .mockResolvedValueOnce([
          {
            name: "op",
            serviceName: "svc",
            serviceVersion: "1.0.0",
            traceCount: 4,
            avgSpanCount: 2.5,
            nbErrors: 1,
            avgDuration: 1000,
          },
        ])
        .mockResolvedValueOnce([
          { name: "op", serviceName: "svc", serviceVersion: "1.0.0", duration: 800 },
          { name: "op", serviceName: "svc", serviceVersion: "1.0.0", duration: 1000 },
          { name: "op", serviceName: "svc", serviceVersion: "1.0.0", duration: 1200 },
          { name: "op", serviceName: "svc", serviceVersion: "1.0.0", duration: 1600 },
        ]);

      const res = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/stats?from=125000000000&to=185000000000&serviceName=svc&name=op&errorsOnly=true",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        groups: "compressed-groups",
        compressed: true,
      });

      const calls = (DbUtilsNoTelemetryQuerySQL as jest.Mock).mock.calls;
      expect(calls).toHaveLength(2);

      const [statsSql, statsParams]: [string, unknown[]] = calls[0];
      expect(statsSql).toContain("WITH matching_roots AS MATERIALIZED");
      expect(statsSql).toContain(
        'ROW_NUMBER() OVER (PARTITION BY "traceId" ORDER BY "startTime" ASC, "spanId" ASC) AS rn',
      );
      expect(statsSql).toContain("WHERE rn = 1");
      expect(statsSql).toContain("CROSS JOIN LATERAL");
      expect(statsSql).toContain('COUNT(*)::int AS "traceCount"');
      expect(statsSql).not.toMatch(/JOIN\s+traces\s+t\s+ON/i);

      // from rounded down, to rounded up to whole minutes.
      expect(statsParams).toEqual([
        Math.floor(125_000_000_000 / MINUTE_NS) * MINUTE_NS,
        Math.ceil(185_000_000_000 / MINUTE_NS) * MINUTE_NS,
        "svc",
        "op",
        ERROR_STATUS,
        ERROR_STATUS,
      ]);
      const placeholders = postgresPlaceholders(statsSql);
      expect(new Set(placeholders)).toEqual(
        new Set(statsParams.map((_, i) => i + 1)),
      );
      expect(statsSql).toContain(`$${statsParams.length}`);

      const [sampleSql, sampleParams]: [string, unknown[]] = calls[1];
      expect(sampleSql).toContain("sampled_roots AS MATERIALIZED");
      expect(sampleSql).toContain(
        `abs(hashtext("traceId" || ':' || "spanId")::bigint)`,
      );
      expect(sampleSql).toContain(
        'ROW_NUMBER() OVER (PARTITION BY "traceId" ORDER BY "startTime" ASC, "spanId" ASC) AS rn',
      );
      expect(sampleParams).toEqual([
        ...statsParams.slice(0, 5),
        1,
        20000,
      ]);
      expect(new Set(postgresPlaceholders(sampleSql))).toEqual(
        new Set(sampleParams.map((_, i) => i + 1)),
      );

      const compressedArg = (AnalyticsUtilsCompressJson as jest.Mock).mock
        .calls[0][0];
      expect(compressedArg).toEqual([
        expect.objectContaining({
          serviceName: "svc",
          serviceVersion: "1.0.0",
          name: "op",
          traceCount: 4,
          avgSpanCount: 2.5,
          nbErrors: 1,
          avgDuration: 1000,
          p90: 1600,
          p95: 1600,
        }),
      ]);
    });

    it("omits the percentile sample when includePercentiles=false", async () => {
      (DbUtilsNoTelemetryQuerySQL as jest.Mock).mockResolvedValueOnce([
        {
          name: "op",
          serviceName: "svc",
          serviceVersion: "",
          traceCount: 2,
          avgSpanCount: 1,
          nbErrors: 0,
          avgDuration: 50,
        },
      ]);

      const res = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/stats?includePercentiles=false",
      });
      expect(res.statusCode).toBe(200);
      expect(DbUtilsNoTelemetryQuerySQL).toHaveBeenCalledTimes(1);
      const [sql, params]: [string, unknown[]] = (
        DbUtilsNoTelemetryQuerySQL as jest.Mock
      ).mock.calls[0];
      expect(params).toHaveLength(2);
      expect(postgresPlaceholders(sql)).toEqual([1, 2]);
      const groups = (AnalyticsUtilsCompressJson as jest.Mock).mock.calls[0][0];
      expect(groups[0]).not.toHaveProperty("p90");
      expect(groups[0]).not.toHaveProperty("p95");
    });
  });

  describe("GET /api/analytics/traces/stats (sqlite)", () => {
    it("binds ? placeholders in textual order for stats and sample", async () => {
      (DbUtilsNoTelemetryQuerySQL as jest.Mock)
        .mockResolvedValueOnce([
          {
            name: "op",
            serviceName: "svc",
            serviceVersion: "1",
            traceCount: 2,
            avgSpanCount: 3,
            nbErrors: 0,
            avgDuration: 100,
          },
        ])
        .mockResolvedValueOnce([
          { name: "op", serviceName: "svc", serviceVersion: "1", duration: 90 },
          { name: "op", serviceName: "svc", serviceVersion: "1", duration: 110 },
        ]);

      const res = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/stats?from=60000000000&serviceName=svc&name=op",
      });
      expect(res.statusCode).toBe(200);

      const calls = (DbUtilsNoTelemetryQuerySQL as jest.Mock).mock.calls;
      expect(calls).toHaveLength(2);

      const [statsSql, statsParams]: [string, unknown[]] = calls[0];
      expect(statsSql).toContain("WITH matching_roots AS MATERIALIZED");
      expect(statsSql).toContain(
        "ROW_NUMBER() OVER (PARTITION BY traceId ORDER BY startTime ASC, spanId ASC) AS rn",
      );
      expect(statsSql).toContain("WHERE rn = 1");
      expect(statsSql).toContain("trace_totals AS");
      expect(statsSql).toContain(
        "WHERE t.traceId IN (SELECT traceId FROM roots)",
      );
      expect(statsSql).not.toContain("LATERAL");
      expect(statsParams).toEqual([MINUTE_NS, "svc", "op", ERROR_STATUS]);
      expect(sqlitePlaceholders(statsSql)).toBe(statsParams.length);

      const [sampleSql, sampleParams]: [string, unknown[]] = calls[1];
      expect(sampleSql).toContain("rowid AS rootRowId");
      expect(sampleSql).toContain("(rootRowId % ?) = 0");
      expect(sampleSql).toContain("LIMIT ?");
      expect(sampleParams).toEqual([...statsParams.slice(0, 3), 1, 20000]);
      expect(sqlitePlaceholders(sampleSql)).toBe(sampleParams.length);
    });
  });

  describe("GET /api/analytics/traces/summary", () => {
    it("aggregates canonical roots only on postgres with matching placeholders", async () => {
      (DbUtilsGetType as jest.Mock).mockReturnValue("postgres");
      (DbUtilsNoTelemetryQuerySQL as jest.Mock)
        .mockResolvedValueOnce([
          {
            name: "op",
            serviceName: "svc",
            serviceVersion: "1",
            traceCount: 3,
            nbErrors: 1,
            avgDuration: 500,
          },
        ])
        .mockResolvedValueOnce([
          { name: "op", serviceName: "svc", serviceVersion: "1", duration: 400 },
          { name: "op", serviceName: "svc", serviceVersion: "1", duration: 500 },
          { name: "op", serviceName: "svc", serviceVersion: "1", duration: 600 },
        ]);

      const res = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/summary?from=60000000000&to=180000000000&serviceName=svc&name=op&errorsOnly=true",
      });
      expect(res.statusCode).toBe(200);

      const calls = (DbUtilsNoTelemetryQuerySQL as jest.Mock).mock.calls;
      expect(calls).toHaveLength(2);

      const [summarySql, summaryParams]: [string, unknown[]] = calls[0];
      expect(summarySql).toContain("WITH matching_roots AS MATERIALIZED");
      expect(summarySql).toContain("WHERE rn = 1");
      expect(summarySql).toContain(
        'GROUP BY "serviceName", "serviceVersion", "name"',
      );
      expect(summarySql).not.toContain("LATERAL");
      expect(summarySql).not.toContain("JOIN traces");
      expect(summarySql).not.toContain("avgSpanCount");
      expect(summaryParams).toEqual([
        MINUTE_NS,
        3 * MINUTE_NS,
        "svc",
        "op",
        ERROR_STATUS,
        ERROR_STATUS,
      ]);
      expect(new Set(postgresPlaceholders(summarySql))).toEqual(
        new Set(summaryParams.map((_, i) => i + 1)),
      );

      const [sampleSql, sampleParams]: [string, unknown[]] = calls[1];
      // The summary sample selects canonical roots directly with the hash
      // stride on traceId||spanId and no join back to all spans.
      expect(sampleSql).toContain(
        `abs(hashtext("traceId" || ':' || "spanId")::bigint)`,
      );
      expect(sampleSql).toContain("LIMIT $7");
      expect(sampleSql).not.toContain("JOIN traces");
      expect(sampleParams).toEqual([...summaryParams.slice(0, 5), 1, 20000]);
      expect(new Set(postgresPlaceholders(sampleSql))).toEqual(
        new Set(sampleParams.map((_, i) => i + 1)),
      );

      const groups = (AnalyticsUtilsCompressJson as jest.Mock).mock.calls[0][0];
      expect(groups).toEqual([
        {
          serviceName: "svc",
          serviceVersion: "1",
          name: "op",
          traceCount: 3,
          nbErrors: 1,
          avgDuration: 500,
          p90: 600,
          p95: 600,
        },
      ]);
      expect(groups[0]).not.toHaveProperty("avgSpanCount");
    });

    it("binds ? placeholders in textual order on sqlite", async () => {
      (DbUtilsNoTelemetryQuerySQL as jest.Mock)
        .mockResolvedValueOnce([
          {
            name: "op",
            serviceName: "svc",
            serviceVersion: "1",
            traceCount: 1,
            nbErrors: 0,
            avgDuration: 100,
          },
        ])
        .mockResolvedValueOnce([
          { name: "op", serviceName: "svc", serviceVersion: "1", duration: 100 },
        ]);

      const res = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/summary?serviceName=svc&name=op",
      });
      expect(res.statusCode).toBe(200);

      const calls = (DbUtilsNoTelemetryQuerySQL as jest.Mock).mock.calls;
      const [summarySql, summaryParams]: [string, unknown[]] = calls[0];
      expect(summarySql).toContain("FROM roots");
      expect(summarySql).toContain("GROUP BY serviceName, serviceVersion, name");
      expect(summaryParams).toHaveLength(4);
      expect(summaryParams.slice(1)).toEqual(["svc", "op", ERROR_STATUS]);
      expect(typeof summaryParams[0]).toBe("number");
      expect(Number.isInteger(summaryParams[0] as number)).toBe(true);
      expect(sqlitePlaceholders(summarySql)).toBe(summaryParams.length);

      const [sampleSql, sampleParams]: [string, unknown[]] = calls[1];
      expect(sampleSql).toContain("rowid AS rootRowId");
      expect(sampleSql).toContain("(rootRowId % ?) = 0");
      expect(sampleSql).toContain("LIMIT ?");
      expect(sampleParams).toEqual([...summaryParams.slice(0, 3), 1, 20000]);
      expect(sqlitePlaceholders(sampleSql)).toBe(sampleParams.length);
    });
  });

  describe("request abort handling", () => {
    it.each(["/api/analytics/traces/stats", "/api/analytics/traces/summary"])(
      "skips the percentile sample on %s when the client aborts after the aggregate query",
      async (routePath) => {
        let release!: (rows: unknown[]) => void;
        const aggregateResult = new Promise<unknown[]>((resolve) => {
          release = resolve;
        });
        (DbUtilsNoTelemetryQuerySQL as jest.Mock).mockReset();
        (DbUtilsNoTelemetryQuerySQL as jest.Mock).mockImplementationOnce(
          () => aggregateResult,
        );

        const local = Fastify();
        await local.register(new AnalyticsStatsRoutes().getRoutes, {
          prefix: "/api/analytics",
        });
        const address = await local.listen({ port: 0, host: "127.0.0.1" });
        try {
          const url = `${address}${routePath}?serviceName=svc`;

          await new Promise<void>((resolve, reject) => {
            const req = http.get(url, (res) => {
              res.resume();
            });
            req.on("error", () => undefined);
            req.on("socket", (socket) => {
              socket.on("error", () => undefined);
            });
            const waitForQuery = setInterval(() => {
              if (
                (DbUtilsNoTelemetryQuerySQL as jest.Mock).mock.calls.length > 0
              ) {
                clearInterval(waitForQuery);
                req.destroy();
                setTimeout(() => {
                  release([
                    {
                      name: "op",
                      serviceName: "svc",
                      serviceVersion: "1",
                      traceCount: 2,
                      avgSpanCount: 2,
                      nbErrors: 0,
                      avgDuration: 100,
                    },
                  ]);
                  setTimeout(() => resolve(), 100);
                }, 50);
              }
            }, 10);
            req.on("close", () => {
              clearInterval(waitForQuery);
            });
            setTimeout(() => {
              clearInterval(waitForQuery);
              reject(new Error("request did not start"));
            }, 3000).unref();
          });

          expect(DbUtilsNoTelemetryQuerySQL).toHaveBeenCalledTimes(1);
          expect(AnalyticsUtilsCompressJson).not.toHaveBeenCalled();
        } finally {
          await local.close();
        }
      },
    );
  });
});
