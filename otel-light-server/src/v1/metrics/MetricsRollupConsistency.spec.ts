import Fastify from "fastify";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

// ---------------------------------------------------------------------------
// Mocks: only the OTel context is replaced. The DB layer and the rollups stay
// real so the test exercises the actual SQL against a temporary SQLite
// database seeded through the real migrations. This is the regression test for
// the metric rollups drifting from the stored rows when the service name,
// version or metric name exceeds the 2000-char limit.
// ---------------------------------------------------------------------------
jest.mock("../../OTelContext", () => {
  const span = {
    end: jest.fn(),
    setStatus: jest.fn(),
    addEvent: jest.fn(),
    setAttribute: jest.fn(),
    setAttributes: jest.fn(),
  };
  const tracer = { startSpan: () => span };
  const moduleLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  const logger = {
    createModuleLogger: () => moduleLogger,
    initOTel: jest.fn(),
  };
  return {
    OTelTracer: () => tracer,
    OTelLogger: () => logger,
    OTelMeter: () => undefined,
    OTelSetTracer: jest.fn(),
    OTelSetMeter: jest.fn(),
    OTelRequestSpan: () => span,
  };
});

import {
  DbUtilsInit,
  DbUtilsQuerySQL,
  DbUtilsSetOTel,
} from "../../utils-std-ts/DbUtils";
import { DbUtilsNoTelemetrySetLogger } from "../../utils-std-ts/DbUtilsNoTelemetry";
import { OTelLogger, OTelTracer } from "../../OTelContext";
import { SignalUtilsInit } from "../SignalUtils";
import {
  SignalRollupsGetAllCounts,
  SignalRollupsGetMetricNames,
  SignalRollupsReconcile,
} from "../../SignalRollups";
import { MetricsRoutes } from "./MetricsRoutes";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const testSpan = (): Loose => OTelTracer().startSpan("test");

const LONG_NAME = "s".repeat(2_500);
const LONG_VERSION = "v".repeat(2_500);
const LONG_METRIC = "m".repeat(2_500);
const TRUNCATED = (value: string): string => value.substring(0, 2_000);
const METRIC_TIME = 1_700_000_000_000_000;

const buildBody = () => ({
  resourceMetrics: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: LONG_NAME } },
          { key: "service.version", value: { stringValue: LONG_VERSION } },
        ],
      },
      scopeMetrics: [
        {
          scope: {},
          metrics: [
            {
              name: LONG_METRIC,
              gauge: { dataPoints: [{ timeUnixNano: METRIC_TIME }] },
            },
          ],
        },
      ],
    },
  ],
});

describe("Metrics ingestion and rollups agree on long names (sqlite)", () => {
  let fastify: ReturnType<typeof Fastify> | undefined;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "otel-light-metrics-"));
    DbUtilsSetOTel(OTelTracer(), OTelLogger());
    DbUtilsNoTelemetrySetLogger(OTelLogger());
    await DbUtilsInit(
      testSpan(),
      { DATA_DIR: dataDir, DATABASE_TYPE: "sqlite" } as unknown as Parameters<
        typeof DbUtilsInit
      >[1],
      path.join(__dirname, "../../../sql/sqlite"),
    );

    await SignalUtilsInit(testSpan(), {
      OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER: "",
      INGESTION_BODY_LIMIT_BYTES: 1_048_576,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    fastify = Fastify();
    await fastify.register(new MetricsRoutes().getRoutes, {
      prefix: "/v1/metrics",
    });
    await fastify.ready();
  });

  afterAll(async () => {
    if (fastify) await fastify.close();
    await fs.remove(dataDir);
  });

  it("stores and rolls up the same truncated keys, and the recount finds no drift", async () => {
    const res = await fastify!.inject({
      method: "POST",
      url: "/v1/metrics",
      payload: buildBody(),
    });
    expect(res.statusCode).toBe(200);

    const stored = await DbUtilsQuerySQL(
      testSpan(),
      'SELECT "name", "serviceName", "serviceVersion", "keywords" FROM metrics',
      [],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].name).toBe(TRUNCATED(LONG_METRIC));
    expect(stored[0].serviceName).toBe(TRUNCATED(LONG_NAME));
    expect(stored[0].serviceVersion).toBe(TRUNCATED(LONG_VERSION));
    expect(String(stored[0].keywords).length).toBeLessThanOrEqual(4_000);

    const counts = await SignalRollupsGetAllCounts();
    expect(counts).toEqual([
      {
        signalType: "metrics",
        serviceName: TRUNCATED(LONG_NAME),
        serviceVersion: TRUNCATED(LONG_VERSION),
        count: 1,
      },
    ]);

    const metricNames = await SignalRollupsGetMetricNames();
    expect(metricNames).toEqual([
      {
        serviceName: TRUNCATED(LONG_NAME),
        name: TRUNCATED(LONG_METRIC),
        type: "gauge",
        firstSeen: METRIC_TIME,
        lastSeen: METRIC_TIME,
      },
    ]);

    // Incremental counts and the reconcile recount must agree: the rollup keys
    // are byte-identical to the stored row columns.
    const reconcile = await SignalRollupsReconcile(testSpan());
    expect(reconcile).toEqual({
      serviceRowsDrift: 0,
      metricNameRowsDrift: 0,
      repaired: false,
    });
  });
});
