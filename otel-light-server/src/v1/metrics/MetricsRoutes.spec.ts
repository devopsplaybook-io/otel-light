import Fastify from "fastify";

// ---------------------------------------------------------------------------
// Mocks – must be defined before imports so jest.mock is hoisted
// ---------------------------------------------------------------------------
jest.mock("../../utils-std-ts/DbUtilsNoTelemetry", () => ({
  DbUtilsNoTelemetryBatchInsert: jest.fn(),
}));

// The logger instance lives inside the factory so every createModuleLogger()
// call (including the route module's import-time call) returns the same object.
jest.mock("../../OTelContext", () => {
  const moduleLogger = {
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  };
  return {
    OTelLogger: () => ({ createModuleLogger: () => moduleLogger }),
    __moduleLogger: moduleLogger,
  };
});

jest.mock("../SignalUtils", () => ({
  SignalUtilsCanonicalizeAttributes: jest.fn(),
  SignalUtilsCheckAuthHeader: jest.fn(),
  SignalUtilsGetIngestionBodyLimit: jest.fn(),
  SignalUtilsGetServiceName: jest.fn(),
  SignalUtilsGetServiceVersion: jest.fn(),
}));

jest.mock("../../SignalRollups", () => ({
  SignalRollupsRecordSignalInsert: jest.fn(),
  SignalRollupsRecordMetricNamesInsert: jest.fn(),
}));

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------
import { DbUtilsNoTelemetryBatchInsert } from "../../utils-std-ts/DbUtilsNoTelemetry";
import {
  SignalUtilsCanonicalizeAttributes,
  SignalUtilsCheckAuthHeader,
  SignalUtilsGetIngestionBodyLimit,
  SignalUtilsGetServiceName,
  SignalUtilsGetServiceVersion,
} from "../SignalUtils";
import {
  SignalRollupsRecordMetricNamesInsert,
  SignalRollupsRecordSignalInsert,
} from "../../SignalRollups";
import { MetricsRoutes } from "./MetricsRoutes";

const mockModuleLogger = jest.requireMock<{
  __moduleLogger: { error: jest.Mock; info: jest.Mock; warn: jest.Mock };
}>("../../OTelContext").__moduleLogger;

const BODY_LIMIT = 65_536;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const mockMetric = (overrides = {}) => ({
  name: "http.requests",
  ...overrides,
});

const buildBody = (metrics = [mockMetric()]) => ({
  resourceMetrics: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: "my-svc" } },
          { key: "service.version", value: { stringValue: "1.0.0" } },
        ],
      },
      scopeMetrics: [{ scope: {}, metrics }],
    },
  ],
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("MetricsRoutes POST /v1/metrics", () => {
  let fastify: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    // Captured at route registration time.
    (SignalUtilsGetIngestionBodyLimit as jest.Mock).mockReturnValue(BODY_LIMIT);
    fastify = Fastify();
    await fastify.register(new MetricsRoutes().getRoutes, {
      prefix: "/v1/metrics",
    });
    await fastify.ready();
  });

  afterAll(async () => {
    await fastify.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (SignalUtilsGetIngestionBodyLimit as jest.Mock).mockReturnValue(BODY_LIMIT);
    (SignalUtilsCheckAuthHeader as jest.Mock).mockReturnValue(true);
    (SignalUtilsGetServiceName as jest.Mock).mockReturnValue("my-svc");
    (SignalUtilsGetServiceVersion as jest.Mock).mockReturnValue("1.0.0");
    (SignalUtilsCanonicalizeAttributes as jest.Mock).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (attributes: any) => JSON.stringify(attributes ?? []),
    );
    (DbUtilsNoTelemetryBatchInsert as jest.Mock).mockResolvedValue(1);
    (SignalRollupsRecordSignalInsert as jest.Mock).mockResolvedValue(
      undefined,
    );
    (SignalRollupsRecordMetricNamesInsert as jest.Mock).mockResolvedValue(
      undefined,
    );
  });

  // --- Auth ---
  it("returns 401 when auth header check fails", async () => {
    (SignalUtilsCheckAuthHeader as jest.Mock).mockReturnValue(false);

    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody(),
    });

    expect(res.statusCode).toBe(401);
    expect(DbUtilsNoTelemetryBatchInsert).not.toHaveBeenCalled();
    expect(SignalRollupsRecordSignalInsert).not.toHaveBeenCalled();
    expect(SignalRollupsRecordMetricNamesInsert).not.toHaveBeenCalled();
  });

  // --- Success ---
  it("returns 200 on successful ingestion", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody(),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
    expect(DbUtilsNoTelemetryBatchInsert).toHaveBeenCalledTimes(1);
  });

  it("passes correct tableCols and numCols to batch insert", async () => {
    await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody(),
    });

    const [tableCols, numCols] = (DbUtilsNoTelemetryBatchInsert as jest.Mock)
      .mock.calls[0];
    expect(tableCols).toContain("INTO metrics");
    expect(numCols).toBe(8);
  });

  it("records rollup signal and metric-name entries", async () => {
    await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([
        mockMetric({
          gauge: { dataPoints: [{ timeUnixNano: 1700000000000000 }] },
        }),
      ]),
    });

    expect(SignalRollupsRecordSignalInsert).toHaveBeenCalledTimes(1);
    const [signalType, entries] = (SignalRollupsRecordSignalInsert as jest.Mock)
      .mock.calls[0];
    expect(signalType).toBe("metrics");
    expect(entries).toEqual([
      { serviceName: "my-svc", serviceVersion: "1.0.0", time: 1700000000000000 },
    ]);

    expect(SignalRollupsRecordMetricNamesInsert).toHaveBeenCalledTimes(1);
    const nameEntries = (SignalRollupsRecordMetricNamesInsert as jest.Mock).mock
      .calls[0][0];
    expect(nameEntries).toEqual([
      {
        serviceName: "my-svc",
        name: "http.requests",
        type: "gauge",
        time: 1700000000000000,
      },
    ]);
  });

  it("truncates long service/version/metric names in rows and rollups alike", async () => {
    const longName = "s".repeat(2_500);
    const longVersion = "v".repeat(2_500);
    const longMetric = "m".repeat(2_500);
    const truncated = (value: string) => value.substring(0, 2_000);

    (SignalUtilsGetServiceName as jest.Mock).mockReturnValue(longName);
    (SignalUtilsGetServiceVersion as jest.Mock).mockReturnValue(longVersion);

    await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([
        mockMetric({
          name: longMetric,
          gauge: { dataPoints: [{ timeUnixNano: 1700000000000000 }] },
        }),
      ]),
    });

    const rows = (DbUtilsNoTelemetryBatchInsert as jest.Mock).mock.calls[0][2];
    expect(rows[0][0]).toBe(truncated(longMetric)); // name
    expect(rows[0][1]).toBe(truncated(longName)); // serviceName
    expect(rows[0][2]).toBe(truncated(longVersion)); // serviceVersion
    expect((rows[0][7] as string).length).toBeLessThanOrEqual(4_000); // keywords

    const [, signalEntries] = (SignalRollupsRecordSignalInsert as jest.Mock)
      .mock.calls[0];
    expect(signalEntries).toEqual([
      {
        serviceName: truncated(longName),
        serviceVersion: truncated(longVersion),
        time: 1700000000000000,
      },
    ]);

    const nameEntries = (SignalRollupsRecordMetricNamesInsert as jest.Mock).mock
      .calls[0][0];
    expect(nameEntries).toEqual([
      {
        serviceName: truncated(longName),
        name: truncated(longMetric),
        type: "gauge",
        time: 1700000000000000,
      },
    ]);
  });

  it("still returns 200 when rollup recording fails", async () => {
    (SignalRollupsRecordSignalInsert as jest.Mock).mockRejectedValue(
      new Error("rollup unavailable"),
    );

    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody(),
    });

    expect(res.statusCode).toBe(200);
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      "Failed to update metric rollups",
      expect.any(Error),
    );
  });

  // --- Error handling ---
  it("returns 500 when DB insert throws", async () => {
    (DbUtilsNoTelemetryBatchInsert as jest.Mock).mockRejectedValue(
      new Error("deadlock detected"),
    );

    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody(),
    });

    expect(res.statusCode).toBe(500);
  });

  // --- Schema validation ---
  it.each([
    ["resourceMetrics not an array", { resourceMetrics: "nope" }],
    ["scopeMetrics not an array", { resourceMetrics: [{ scopeMetrics: "x" }] }],
    [
      "metrics not an array",
      { resourceMetrics: [{ scopeMetrics: [{ metrics: "x" }] }] },
    ],
  ])("returns 400 for malformed payload (%s)", async (_label, payload) => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload,
    });

    expect(res.statusCode).toBe(400);
    expect(DbUtilsNoTelemetryBatchInsert).not.toHaveBeenCalled();
  });

  // --- Empty payload ---
  it("handles empty resourceMetrics gracefully", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: { resourceMetrics: [] },
    });

    expect(res.statusCode).toBe(200);
    expect(DbUtilsNoTelemetryBatchInsert).not.toHaveBeenCalled();
  });

  it("accepts an empty OTLP payload", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(DbUtilsNoTelemetryBatchInsert).not.toHaveBeenCalled();
  });

  it("accepts a minimal payload without resource or attributes", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: {
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: "min.metric",
                    gauge: { dataPoints: [{ timeUnixNano: 1700000000000000 }] },
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const rows = (DbUtilsNoTelemetryBatchInsert as jest.Mock).mock.calls[0][2];
    expect(rows[0][0]).toBe("min.metric");
    expect(rows[0][5]).toBe("[]"); // attributes column
  });

  it("defaults a missing metric name to an empty string", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([mockMetric({ name: undefined })]),
    });

    expect(res.statusCode).toBe(200);
    const rows = (DbUtilsNoTelemetryBatchInsert as jest.Mock).mock.calls[0][2];
    expect(rows[0][0]).toBe("");
  });

  // --- Content type / body limit ---
  it("returns 415 with protocol guidance for a protobuf payload", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      headers: { "content-type": "application/x-protobuf" },
      payload: Buffer.from([0x0a, 0x00]),
    });

    expect(res.statusCode).toBe(415);
    expect(res.json().message).toContain(
      "OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
    );
    expect(DbUtilsNoTelemetryBatchInsert).not.toHaveBeenCalled();
  });

  it("returns 413 when the payload exceeds the configured body limit", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([mockMetric({ name: "x".repeat(BODY_LIMIT + 1_000) })]),
    });

    expect(res.statusCode).toBe(413);
    expect(DbUtilsNoTelemetryBatchInsert).not.toHaveBeenCalled();
  });

  // --- Metric types ---
  it.each([
    ["gauge", { gauge: { dataPoints: [{}] } }],
    ["sum", { sum: { dataPoints: [{}] } }],
    ["histogram", { histogram: { dataPoints: [{}] } }],
    ["exponentialHistogram", { exponentialHistogram: { dataPoints: [{}] } }],
    ["summary", { summary: { dataPoints: [{}] } }],
    ["unknown", {}],
  ])("detects metric type '%s'", async (expectedType, typeField) => {
    await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([mockMetric(typeField)]),
    });

    const rows = (DbUtilsNoTelemetryBatchInsert as jest.Mock).mock.calls[0][2];
    // type is at index 3
    expect(rows[0][3]).toBe(expectedType);
  });

  // --- Metric time (M3/M9) ---
  const INGESTION_MS = 1_900_000_000_000;
  const INGESTION_NS = INGESTION_MS * 1_000_000;

  const ingestMetric = async (metricPayload: Record<string, unknown>) => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([mockMetric(metricPayload)]),
    });
    expect(res.statusCode).toBe(200);
    const rows = (DbUtilsNoTelemetryBatchInsert as jest.Mock).mock.calls[0][2];
    const [signalType, signalEntries] = (
      SignalRollupsRecordSignalInsert as jest.Mock
    ).mock.calls[0];
    const nameEntries = (SignalRollupsRecordMetricNamesInsert as jest.Mock).mock
      .calls[0][0];
    const rowTime = rows[0][4];
    // Every stored/rollup time must be a finite positive integer safe for a
    // PostgreSQL BIGINT bind.
    for (const value of [
      rowTime,
      signalEntries[0].time,
      nameEntries[0].time,
    ]) {
      expect(typeof value).toBe("number");
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThanOrEqual(9e18);
    }
    expect(signalType).toBe("metrics");
    expect(signalEntries[0].time).toBe(rowTime);
    expect(nameEntries[0].time).toBe(rowTime);
    return rowTime as number;
  };

  beforeEach(() => {
    jest.spyOn(Date, "now").mockReturnValue(INGESTION_MS);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("uses the data point timeUnixNano when present", async () => {
    expect(
      await ingestMetric({
        gauge: { dataPoints: [{ timeUnixNano: 1700000000000000 }] },
      }),
    ).toBe(1700000000000000);
  });

  it("coerces a valid numeric string timeUnixNano to a number", async () => {
    const time = await ingestMetric({
      histogram: { dataPoints: [{ timeUnixNano: "1758297000000000001" }] },
    });
    expect(time).toBe(Number("1758297000000000001"));
    expect(typeof time).toBe("number");
  });

  it("prefers the first data point with a valid timeUnixNano", async () => {
    const time = await ingestMetric({
      sum: {
        dataPoints: [
          { timeUnixNano: "not-a-time" },
          { timeUnixNano: 1700000000000001 },
        ],
      },
    });
    expect(time).toBe(1700000000000001);
  });

  it.each([
    ["abc", "abc"],
    ["empty string", ""],
    ["NaN string", "NaN"],
    ["Infinity string", "Infinity"],
    ["negative", -1],
    ["zero", 0],
    ["float string", "1.5"],
    ["float number", 1700000000000000.5],
    ["above max", "9000000000000000001"],
    ["null", null],
    ["object", {}],
    ["array", [1700000000000000]],
  ])("falls back to ingestion time for malformed timeUnixNano (%s)", async (_label, value) => {
    const time = await ingestMetric({
      gauge: { dataPoints: [{ timeUnixNano: value }] },
    });
    expect(time).toBe(INGESTION_NS);
  });

  it("falls back to ingestion time when no data points are present", async () => {
    expect(await ingestMetric({})).toBe(INGESTION_NS);
  });

  it.each([
    ["gauge", { gauge: { dataPoints: [{ timeUnixNano: "1700000000000002" }] } }],
    ["sum", { sum: { dataPoints: [{ timeUnixNano: "1700000000000002" }] } }],
    [
      "histogram",
      { histogram: { dataPoints: [{ timeUnixNano: "1700000000000002" }] } },
    ],
    [
      "exponentialHistogram",
      {
        exponentialHistogram: {
          dataPoints: [{ timeUnixNano: "1700000000000002" }],
        },
      },
    ],
    [
      "summary",
      { summary: { dataPoints: [{ timeUnixNano: "1700000000000002" }] } },
    ],
  ])("normalizes timeUnixNano for %s metrics", async (_type, payload) => {
    expect(await ingestMetric(payload)).toBe(1700000000000002);
  });

  it("keeps the original rawMetric payload untouched", async () => {
    const raw = {
      gauge: { dataPoints: [{ timeUnixNano: "abc" }] },
    };
    await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([mockMetric(raw)]),
    });
    const rows = (DbUtilsNoTelemetryBatchInsert as jest.Mock).mock.calls[0][2];
    expect(JSON.parse(rows[0][6]).gauge.dataPoints[0].timeUnixNano).toBe("abc");
  });

  it("keeps every batch- and rollup-bound time a safe BIGINT integer for mixed metrics", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody([
        mockMetric({
          name: "valid",
          gauge: { dataPoints: [{ timeUnixNano: "1700000000000000000" }] },
        }),
        mockMetric({
          name: "malformed",
          gauge: { dataPoints: [{ timeUnixNano: "abc" }] },
        }),
        mockMetric({
          name: "above-max",
          gauge: { dataPoints: [{ timeUnixNano: "9000000000000000001" }] },
        }),
        mockMetric({
          name: "float",
          sum: { dataPoints: [{ timeUnixNano: "1.5" }] },
        }),
      ]),
    });
    expect(res.statusCode).toBe(200);

    const rows = (DbUtilsNoTelemetryBatchInsert as jest.Mock).mock.calls[0][2];
    const signalEntries = (
      SignalRollupsRecordSignalInsert as jest.Mock
    ).mock.calls[0][1];
    const nameEntries = (SignalRollupsRecordMetricNamesInsert as jest.Mock).mock
      .calls[0][0];
    expect(rows).toHaveLength(4);
    expect(signalEntries).toHaveLength(4);
    expect(nameEntries).toHaveLength(4);

    const times = [
      ...rows.map((row: unknown[]) => row[4]),
      ...signalEntries.map((entry: { time: number }) => entry.time),
      ...nameEntries.map((entry: { time: number }) => entry.time),
    ];
    for (const value of times) {
      expect(typeof value).toBe("number");
      expect(Number.isFinite(value)).toBe(true);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThanOrEqual(9e18);
    }
    expect(rows[0][4]).toBe(Number("1700000000000000000"));
    expect(signalEntries[0].time).toBe(rows[0][4]);
    expect(nameEntries[0].time).toBe(rows[0][4]);
    for (const index of [1, 2, 3]) {
      expect(rows[index][4]).toBe(INGESTION_NS);
      expect(signalEntries[index].time).toBe(INGESTION_NS);
      expect(nameEntries[index].time).toBe(INGESTION_NS);
    }
  });
});
