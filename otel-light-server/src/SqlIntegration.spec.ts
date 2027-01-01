import Fastify from "fastify";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import * as util from "util";
import * as zlib from "zlib";

const gunzip = util.promisify(zlib.gunzip);

// ---------------------------------------------------------------------------
// Mocks: only the auth helpers are replaced; the DB layer stays real so the
// tests exercise the actual SQL against a temporary SQLite database seeded
// through the real migrations (catches placeholder/param-order bugs that
// mocked DB tests cannot see).
// ---------------------------------------------------------------------------
jest.mock("@devopsplaybook.io/common-utils", () => {
  const actual = jest.requireActual("@devopsplaybook.io/common-utils");
  return {
    ...actual,
    AuthGetUserSession: jest.fn(),
    AuthHasScope: jest.fn(),
    AuthMustBeAdmin: jest.fn(),
  };
});

// Minimal OTel stubs: spans and loggers do nothing, but the modules under test
// can create and use them freely.
jest.mock("./OTelContext", () => {
  const span = {
    end: jest.fn(),
    setStatus: jest.fn(),
    addEvent: jest.fn(),
    setAttribute: jest.fn(),
    setAttributes: jest.fn(),
  };
  const moduleLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  const tracer = { startSpan: () => span };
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

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------
import {
  AuthGetUserSession,
  AuthHasScope,
  AuthMustBeAdmin,
} from "@devopsplaybook.io/common-utils";
import {
  DbUtilsExecSQL,
  DbUtilsInit,
  DbUtilsQuerySQL,
  DbUtilsSetOTel,
} from "./utils-std-ts/DbUtils";
import {
  DbUtilsNoTelemetryBatchInsert,
  DbUtilsNoTelemetrySetLogger,
} from "./utils-std-ts/DbUtilsNoTelemetry";
import { OTelLogger, OTelTracer } from "./OTelContext";
import { ErrorAlertsEvaluate } from "./alerts/ErrorAlerts";
import { ErrorAlertsRoutes } from "./alerts/ErrorAlertsRoutes";
import { AnalyticsLogsRoutes } from "./analytics/AnalyticsLogsRoutes";
import { AnalyticsMetricsRoutes } from "./analytics/AnalyticsMetricsRoutes";
import { AnalyticsStatsRoutes } from "./analytics/AnalyticsStatsRoutes";
import { AnalyticsTracesRoutes } from "./analytics/AnalyticsTracesRoutes";
import { SettingsRoutes } from "./settings/SettingsRoutes";
import {
  CLEANUP_RUN_STATUS_CATEGORY,
  MaintenanceDeleteOrphanTraces,
  MaintenanceInit,
} from "./Maintenance";
import { MaintenanceFormatRetentionPattern } from "./Maintenance";
import { AnalyticsStatsInit } from "./analytics/AnalyticsStatsCache";
import { SignalUtilsInit } from "./v1/SignalUtils";
import { TracesRoutes } from "./v1/traces/TracesRoutes";
import { LogsRoutes } from "./v1/logs/LogsRoutes";
import { MetricsRoutes } from "./v1/metrics/MetricsRoutes";
import { SignalNormalizationSeverity } from "./SignalNormalization";
import {
  SignalRollupsGetAllCounts,
  SignalRollupsGetMetricNames,
  SignalRollupsGetServicesAndVersions,
  SignalRollupsReconcile,
  SignalRollupsRecordMetricNameDeletion,
  SignalRollupsRecordMetricNamesInsert,
  SignalRollupsRecordSignalDeletion,
  SignalRollupsRecordSignalInsert,
} from "./SignalRollups";
import {
  RecommendationCollectStats,
  RecommendationInit,
} from "./reports/Recommendation";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const testSpan = (): Loose => OTelTracer().startSpan("test");

const runSql = async (sql: string, params: unknown[] = []): Promise<number> =>
  DbUtilsExecSQL(testSpan(), sql, params);

const query = async (sql: string, params: unknown[] = []): Promise<Loose[]> =>
  DbUtilsQuerySQL(testSpan(), sql, params);

const decodeB64Json = async (payload: string): Promise<Loose> =>
  JSON.parse((await gunzip(Buffer.from(payload, "base64"))).toString("utf8"));

const waitFor = async (
  condition: () => Promise<boolean>,
  timeoutMs = 5000,
): Promise<boolean> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
};

const insertLog = (
  serviceName: string,
  serviceVersion: string,
  severity: string,
  time: number,
  logText: string,
  keywords: string,
  recordId: string,
) =>
  runSql(
    'INSERT INTO logs ("serviceName", "serviceVersion", "severity", "time", "logText", "attributes", "keywords", "traceId", "spanId", "recordId") VALUES (?,?,?,?,?,?,?,?,?,?)',
    [
      serviceName,
      serviceVersion,
      severity,
      time,
      logText,
      "[]",
      keywords,
      null,
      null,
      recordId,
    ],
  );

const insertTrace = (
  traceId: string,
  spanId: string,
  parentSpanId: string | null,
  name: string,
  startTime: number,
  endTime: number,
  statusCode: number,
  serviceName = "trace-svc",
  serviceVersion = "1.0",
  keywords = "",
  attributesJson = "[]",
) =>
  runSql(
    'INSERT INTO traces ("traceId", "spanId", "parentSpanId", "name", "serviceName", "serviceVersion", "startTime", "endTime", "statusCode", "attributes", "rawSpan", "keywords") VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      traceId,
      spanId,
      parentSpanId,
      name,
      serviceName,
      serviceVersion,
      startTime,
      endTime,
      statusCode,
      attributesJson,
      "{}",
      keywords ||
        `${serviceName}:${serviceVersion} ${name} ${traceId} ${spanId} ${parentSpanId}`.toLowerCase(),
    ],
  );

const insertMetric = (
  name: string,
  serviceName: string,
  serviceVersion: string,
  type: string,
  time: number,
  attributesJson = "[]",
) =>
  runSql(
    'INSERT INTO metrics ("name", "serviceName", "serviceVersion", "type", "time", "attributes", "rawMetric", "keywords") VALUES (?,?,?,?,?,?,?,?)',
    [name, serviceName, serviceVersion, type, time, attributesJson, "{}", name],
  );

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------
describe("SQL-level integration (sqlite)", () => {
  let fastify: ReturnType<typeof Fastify>;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "otel-light-sql-"));
    DbUtilsSetOTel(OTelTracer(), OTelLogger());
    DbUtilsNoTelemetrySetLogger(OTelLogger());
    await DbUtilsInit(
      testSpan(),
      { DATA_DIR: dataDir, DATABASE_TYPE: "sqlite" } as unknown as Parameters<
        typeof DbUtilsInit
      >[1],
      path.join(__dirname, "../sql/sqlite"),
    );

    await SignalUtilsInit(testSpan(), {
      OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER: "",
      INGESTION_BODY_LIMIT_BYTES: 1_048_576,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    fastify = Fastify();
    await fastify.register(new TracesRoutes().getRoutes, {
      prefix: "/v1/traces",
    });
    await fastify.register(new LogsRoutes().getRoutes, {
      prefix: "/v1/logs",
    });
    await fastify.register(new AnalyticsTracesRoutes().getRoutes, {
      prefix: "/api/analytics/traces",
    });
    await fastify.register(new AnalyticsLogsRoutes().getRoutes, {
      prefix: "/api/analytics/logs",
    });
    await fastify.register(new AnalyticsMetricsRoutes().getRoutes, {
      prefix: "/api/analytics/metrics",
    });
    await fastify.register(new AnalyticsStatsRoutes().getRoutes, {
      prefix: "/api/analytics",
    });
    await fastify.register(new MetricsRoutes().getRoutes, {
      prefix: "/v1/metrics",
    });
    await fastify.register(new SettingsRoutes().getRoutes, {
      prefix: "/api/settings",
    });
    await fastify.register(new ErrorAlertsRoutes().getRoutes, {
      prefix: "/api/alerts",
    });
    await fastify.ready();
  });

  afterAll(async () => {
    await fastify.close();
    await fs.remove(dataDir);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (AuthGetUserSession as jest.Mock).mockResolvedValue({
      isAuthenticated: true,
      user: { id: "test", role: "admin", scopes: ["traces", "metrics", "logs"] },
    });
    (AuthHasScope as jest.Mock).mockResolvedValue(undefined);
    (AuthMustBeAdmin as jest.Mock).mockResolvedValue(undefined);
  });

  // =========================================================================
  // Migrations
  // =========================================================================
  describe("Database migrations", () => {
    it("applies all migrations up to version 20 and creates the rollup, saved-view, alert and token tables", async () => {
      const versionRows = await query(
        "SELECT MAX(value) AS maxVersion FROM metadata WHERE type = 'db_version'",
        [],
      );
      expect(Number(versionRows[0].maxVersion)).toBe(20);

      const tableRows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
        [],
      );
      const tableNames = tableRows.map((row) => row.name);
      expect(tableNames).toEqual(
        expect.arrayContaining([
          "traces",
          "metrics",
          "logs",
          "settings",
          "signal_service_counts",
          "signal_metric_names",
          "maintenance_state",
          "saved_views",
          "alert_rule_state",
          "alert_events",
          "users_login_codes",
        ]),
      );

      const indexRows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_settings_category'",
        [],
      );
      expect(indexRows.length).toBe(1);

      const spanIndexRows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_traces_traceid_spanid'",
        [],
      );
      expect(spanIndexRows.length).toBe(1);

      const savedViewIndexRows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_saved_views_%'",
        [],
      );
      expect(savedViewIndexRows.map((row) => row.name).sort()).toEqual([
        "idx_saved_views_shared",
        "idx_saved_views_user",
      ]);

      const allIndexRows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'index'",
        [],
      );
      const allIndexNames = allIndexRows.map((row) => row.name);
      expect(allIndexNames).toEqual(
        expect.arrayContaining([
          "idx_traces_root_cover",
          "idx_traces_root_by_traceid",
          "idx_traces_trace_aggregates",
          "idx_traces_time_trace_status",
          "idx_metrics_service_covering",
        ]),
      );
      // Superseded indexes are dropped by init-0020.
      expect(allIndexNames).not.toContain("idx_traces_stats_summary");
      expect(allIndexNames).not.toContain("idx_traces_rootspan_time");
      expect(allIndexNames).not.toContain("idx_traces_traceid_starttime");

      const loginCodeIndexRows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'users_login_codes_%'",
        [],
      );
      expect(loginCodeIndexRows.map((row) => row.name).sort()).toEqual([
        "users_login_codes_code_hash",
        "users_login_codes_status_expires",
      ]);

      const tokenColumns = await query(
        "SELECT name FROM pragma_table_info('users_api_tokens')",
        [],
      );
      expect(tokenColumns.map((row) => row.name)).toEqual(
        expect.arrayContaining(["expiresAt", "lastUsedAt"]),
      );
    });
  });

  // =========================================================================
  // Maintenance (runs first so the initial recount sees the seeded raw rows)
  // =========================================================================
  describe("Maintenance end-to-end", () => {
    it("recounts rollups, applies retention, compresses duplicates and writes the watermark", async () => {
      const nowNs = Date.now() * 1_000_000;
      const oldTraceStart = nowNs - 48 * 3600 * 1_000_000_000;
      const freshTraceStart = nowNs - 60 * 1_000_000_000;
      const metricBase =
        Math.floor((nowNs - 2 * 3600 * 1_000_000_000) / 60_000_000_000) *
          60_000_000_000 +
        20_000_000_000;

      await insertTrace(
        "maint-tr-old",
        "s-old-1",
        null,
        "old-op",
        oldTraceStart,
        oldTraceStart + 1_000_000_000,
        0,
        "maint-svc",
        "1.0",
        "maint-svc:1.0 maint-svc 1.0 old-op maint-tr-old maintcleanup",
      );
      await insertTrace(
        "maint-tr-fresh",
        "s-fresh-1",
        null,
        "fresh-op",
        freshTraceStart,
        freshTraceStart + 1_000_000_000,
        0,
        "maint-svc",
      );
      // Three duplicate metric points (same name/service/minute bucket).
      for (const offset of [0, 1_000_000_000, 2_000_000_000]) {
        await insertMetric(
          "dup-metric",
          "maint-svc",
          "1.0",
          "gauge",
          metricBase + offset,
        );
      }
      // Same name/service/version/bucket but three distinct series (different
      // type or resource attributes): compression must keep one row per
      // series instead of collapsing them into one.
      const seriesAttributesA =
        '[{"key":"route","value":{"stringValue":"/a"}}]';
      const seriesAttributesB =
        '[{"key":"route","value":{"stringValue":"/b"}}]';
      for (const type of ["sum", "gauge"]) {
        for (const offset of [0, 1_000_000_000]) {
          await insertMetric(
            "series-metric",
            "maint-svc",
            "1.0",
            type,
            metricBase + offset,
            seriesAttributesA,
          );
        }
      }
      for (const offset of [0, 1_000_000_000]) {
        await insertMetric(
          "series-metric",
          "maint-svc",
          "1.0",
          "sum",
          metricBase + offset,
          seriesAttributesB,
        );
      }
      // Two old traces carrying the scoped-pattern keyword; only the one
      // belonging to the rule's service may be deleted.
      await insertTrace(
        "sco-tr-old",
        "s-old-2",
        null,
        "scoped-op",
        oldTraceStart,
        oldTraceStart + 1_000_000_000,
        0,
        "scoped-svc",
        "1.0",
        "scoped-svc:1.0 sco-tr-old cleanme-scoped",
      );
      await insertTrace(
        "sco-tr-keep",
        "s-keep-1",
        null,
        "keep-op",
        oldTraceStart,
        oldTraceStart + 1_000_000_000,
        0,
        "sco-keep-svc",
        "1.0",
        "sco-keep-svc:1.0 sco-tr-keep cleanme-scoped",
      );
      await insertLog(
        "scoped-log-svc",
        "1.0",
        "info",
        oldTraceStart,
        "sl1",
        "scoped-log-svc:1.0 cleanme-log",
        "rec-scoped-1",
      );
      await insertLog(
        "sco-keep-log-svc",
        "1.0",
        "info",
        oldTraceStart,
        "sl2",
        "sco-keep-log-svc:1.0 cleanme-log",
        "rec-scoped-2",
      );
      // LIKE metacharacters in a pattern must stay literal: the rule pattern
      // contains a real `%`, so only the trace with a literal `%` matches.
      await insertTrace(
        "esc-tr-old",
        "s-esc-1",
        null,
        "escape-op",
        oldTraceStart,
        oldTraceStart + 1_000_000_000,
        0,
        "escape-svc",
        "1.0",
        "escape-svc:1.0 esc-tr-old escapepct%100",
      );
      await insertTrace(
        "esc-tr-keep",
        "s-esc-2",
        null,
        "escape-op",
        oldTraceStart,
        oldTraceStart + 1_000_000_000,
        0,
        "escape-svc",
        "1.0",
        "escape-svc:1.0 esc-tr-keep escapepctX100",
      );
      // Orphan-cleanup regression: a trace whose root started before the 24h
      // lookback but still has a recent child must be kept (long-running or
      // backfilled root). A true orphan (no root anywhere, latest span past
      // the 1h grace) must be deleted. A rootless trace whose latest span is
      // inside the grace window must be kept (its root may still arrive).
      const orphanService = "orphan-svc";
      const nsPerHour = 3_600 * 1_000_000_000;
      await insertTrace(
        "long-tr",
        "long-tr-child",
        "long-tr-root",
        "long-op",
        nowNs - 2 * nsPerHour,
        nowNs - 2 * nsPerHour + 1_000_000_000,
        0,
        orphanService,
        "1.0",
        "orphan-svc:1.0 long-tr-child",
      );
      await insertTrace(
        "long-tr",
        "long-tr-root",
        null,
        "long-op",
        nowNs - 30 * nsPerHour,
        nowNs - 30 * nsPerHour + 1_000_000_000,
        0,
        orphanService,
        "1.0",
        "orphan-svc:1.0 long-tr-root",
      );
      await insertTrace(
        "orph-tr",
        "orph-tr-1",
        "ghost",
        "orph-op",
        nowNs - 3 * nsPerHour,
        nowNs - 3 * nsPerHour + 1_000_000_000,
        0,
        orphanService,
        "1.0",
        "orphan-svc:1.0 orph-tr-1",
      );
      await insertTrace(
        "orph-tr",
        "orph-tr-2",
        "ghost",
        "orph-op",
        nowNs - 2 * nsPerHour,
        nowNs - 2 * nsPerHour + 1_000_000_000,
        0,
        orphanService,
        "1.0",
        "orphan-svc:1.0 orph-tr-2",
      );
      await insertTrace(
        "grace-tr",
        "grace-tr-a",
        "ghost",
        "grace-op",
        nowNs - 30 * 60 * 1_000_000_000,
        nowNs - 30 * 60 * 1_000_000_000 + 1_000_000_000,
        0,
        orphanService,
        "1.0",
        "orphan-svc:1.0 grace-tr-a",
      );
      await runSql("INSERT INTO settings (category, content) VALUES (?, ?)", [
        "signal-cleanup-rules",
        JSON.stringify({
          deleteRules: [
            { signalType: "traces", pattern: "maintcleanup", periodHours: 24 },
            {
              signalType: "traces",
              pattern: "cleanme-scoped",
              periodHours: 24,
              serviceName: "scoped-svc",
            },
            { signalType: "traces", pattern: "escapepct%100", periodHours: 24 },
            // No matching service: exercises the metrics delta builder with a
            // serviceName without deleting anything.
            {
              signalType: "metrics",
              pattern: "cleanme-metric",
              periodHours: 24,
              serviceName: "no-such-service",
            },
            {
              signalType: "logs",
              pattern: "cleanme-log",
              periodHours: 24,
              serviceName: "scoped-log-svc",
            },
          ],
        }),
      ]);

      await MaintenanceInit(testSpan(), {
        MAINTENANCE_FREQUENCY_HOURS: 1,
        MAINTENANCE_ORPHAN_LOOKBACK_HOURS: 24,
        METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS: 1,
        METRICS_COMPRESS_HOUR_THRESHOLD_DAYS: 30,
      } as unknown as Parameters<typeof MaintenanceInit>[1]);

      const done = await waitFor(async () => {
        const rows = await query(
          "SELECT stateValue FROM maintenance_state WHERE stateKey = ?",
          ["metrics-compress-minute-hwm"],
        );
        return rows.length > 0;
      });
      expect(done).toBe(true);

      // Retention: the 48h-old unscoped trace was deleted, the fresh one kept;
      // the scoped rule deleted only its service's trace (sco-tr-keep stays);
      // the literal `%` pattern matched only esc-tr-old (not esc-tr-keep).
      // Orphan cleanup kept long-tr (root before the lookback, recent child)
      // and grace-tr (inside the 1h grace) and deleted the true orphan orph-tr.
      const traceIds = (
        await query("SELECT traceId FROM traces ORDER BY traceId", [])
      ).map((row) => row.traceId);
      expect(traceIds).toEqual([
        "esc-tr-keep",
        "grace-tr",
        "long-tr",
        "long-tr",
        "maint-tr-fresh",
        "sco-tr-keep",
      ]);

      // Orphan cleanup is exact: 5 orphan-svc spans seeded, the 2 true-orphan
      // rows deleted, the long-running (2) and grace-protected (1) kept. Raw
      // rows and the rollup decrement must agree (a buggy delete would leave 1).
      const orphanRaw = await query(
        "SELECT COUNT(*) AS c FROM traces WHERE serviceName = ?",
        ["orphan-svc"],
      );
      expect(Number(orphanRaw[0].c)).toBe(3);
      const orphanRollup = (await SignalRollupsGetAllCounts()).find(
        (row) => row.signalType === "traces" && row.serviceName === "orphan-svc",
      );
      expect(orphanRollup?.count).toBe(3);

      // Compression keeps one row per series (name/service/version/type/
      // attributes) per minute bucket: dup-metric collapses 3 -> 1, while the
      // three distinct series-metric series survive.
      const metricCount = await query(
        "SELECT COUNT(*) AS c FROM metrics WHERE serviceName = ?",
        ["maint-svc"],
      );
      expect(Number(metricCount[0].c)).toBe(4);

      // Rollups decremented accordingly: traces 2 -> 1, metrics 9 -> 4.
      const counts = await SignalRollupsGetAllCounts();
      const tracesRollup = counts.find(
        (row) => row.signalType === "traces" && row.serviceName === "maint-svc",
      );
      expect(tracesRollup?.count).toBe(1);
      const metricsRollup = counts.find(
        (row) => row.signalType === "metrics" && row.serviceName === "maint-svc",
      );
      expect(metricsRollup?.count).toBe(4);

      // Metric-name rollup decremented as well (3 -> 1 and 6 -> 3).
      const nameRows = await query(
        "SELECT count FROM signal_metric_names WHERE serviceName = ? AND name = ?",
        ["maint-svc", "dup-metric"],
      );
      expect(Number(nameRows[0].count)).toBe(1);
      // The name rollup is keyed by (service, name, type): the two sum
      // series survive next to the gauge one, so their counts sum to 3.
      const seriesNameRows = await query(
        "SELECT type, count FROM signal_metric_names WHERE serviceName = ? AND name = ? ORDER BY type",
        ["maint-svc", "series-metric"],
      );
      expect(
        seriesNameRows.map((row) => [row.type, Number(row.count)]),
      ).toEqual([
        ["gauge", 1],
        ["sum", 2],
      ]);
      const seriesRows = await query(
        "SELECT type, attributes, COUNT(*) AS c FROM metrics WHERE serviceName = ? AND name = ? GROUP BY type, attributes ORDER BY type, attributes",
        ["maint-svc", "series-metric"],
      );
      expect(
        seriesRows.map((row) => [row.type, row.attributes, Number(row.c)]),
      ).toEqual([
        ["gauge", seriesAttributesA, 1],
        ["sum", seriesAttributesA, 1],
        ["sum", seriesAttributesB, 1],
      ]);

      // Scoped rules: the serviceName filter must be applied to both the
      // delta query and the delete, and a scoped rule must not abort the
      // remaining ones (regression: a params/placeholders mismatch threw on
      // the first serviceName rule and skipped every rule after it).
      const scopedLogCount = await query(
        "SELECT COUNT(*) AS c FROM logs WHERE serviceName = ?",
        ["scoped-log-svc"],
      );
      expect(Number(scopedLogCount[0].c)).toBe(0);
      const keepLogCount = await query(
        "SELECT COUNT(*) AS c FROM logs WHERE serviceName = ?",
        ["sco-keep-log-svc"],
      );
      expect(Number(keepLogCount[0].c)).toBe(1);

      const scopedRollups = await SignalRollupsGetAllCounts();
      expect(
        scopedRollups.find(
          (row) =>
            row.signalType === "traces" && row.serviceName === "scoped-svc",
        ),
      ).toBeUndefined();
      expect(
        scopedRollups.find(
          (row) =>
            row.signalType === "logs" && row.serviceName === "scoped-log-svc",
        ),
      ).toBeUndefined();
      expect(
        scopedRollups.find(
          (row) =>
            row.signalType === "traces" && row.serviceName === "sco-keep-svc",
        )?.count,
      ).toBe(1);

      // The per-rule run summary is persisted for the settings UI.
      const statusRows = await query(
        "SELECT content FROM settings WHERE category = ?",
        [CLEANUP_RUN_STATUS_CATEGORY],
      );
      expect(statusRows).toHaveLength(1);
      const status = JSON.parse(statusRows[0].content);
      expect(Number.isFinite(Date.parse(status.runAt))).toBe(true);
      expect(
        status.rules.map((rule: Loose) => [
          rule.status,
          rule.deletedRows,
        ]),
      ).toEqual([
        ["deleted", 1],
        ["deleted", 1],
        ["deleted", 1],
        ["deleted", 0],
        ["deleted", 1],
      ]);
      expect(status.rules[0].key).toBe(
        JSON.stringify(["traces", "maintcleanup", ""]),
      );
    });
  });

  // =========================================================================
  // Retention pattern escaping (L22)
  // =========================================================================
  describe("Maintenance orphan batching", () => {
    it("deletes more than one batch of orphan traces and decrements the rollup", async () => {
      const batchService = "orphan-batch-svc";
      const total = 2050;
      const startBase =
        Date.now() * 1_000_000 - 3 * 3_600_000_000_000; // inside lookback, past grace
      await runSql("BEGIN");
      try {
        for (let i = 0; i < total; i++) {
          await insertTrace(
            `ob-${i}`,
            `ob-${i}-span`,
            "ghost",
            "ob-op",
            startBase,
            startBase + 1_000_000,
            0,
            batchService,
          );
        }
        await runSql("COMMIT");
      } catch (err) {
        await runSql("ROLLBACK");
        throw err;
      }
      await runSql(
        'INSERT INTO signal_service_counts ("signalType", "serviceName", "serviceVersion", "count", "firstSeen", "lastSeen") VALUES (?,?,?,?,?,?)',
        ["traces", batchService, "1.0", total, startBase, startBase],
      );

      await MaintenanceDeleteOrphanTraces(testSpan());

      const remaining = await query(
        "SELECT COUNT(*) AS c FROM traces WHERE serviceName = ?",
        [batchService],
      );
      expect(Number(remaining[0].c)).toBe(0);
      const rollup = (await SignalRollupsGetAllCounts()).find(
        (row) =>
          row.signalType === "traces" && row.serviceName === batchService,
      );
      expect(rollup).toBeUndefined();
    });
  });

  describe("MaintenanceFormatRetentionPattern", () => {
    it("keeps only * as a wildcard and escapes LIKE metacharacters", () => {
      expect(MaintenanceFormatRetentionPattern("maintcleanup")).toBe(
        "%maintcleanup%",
      );
      expect(MaintenanceFormatRetentionPattern("a*b")).toBe("%a%b%");
    });

    it("escapes %, _ and \\ and lowercases the pattern", () => {
      expect(MaintenanceFormatRetentionPattern("A%B_C\\D*")).toBe(
        "%a\\%b\\_c\\\\d%%",
      );
    });
  });

  // =========================================================================
  // Analytics logs API
  // =========================================================================
  describe("Analytics logs API", () => {
    // 5 minutes ago; all rows share timestamp T except rec-d.
    const T = Date.now() * 1_000_000 - 300_000_000_000;
    const to = T + 10_000_000_000;

    beforeAll(async () => {
      await insertLog(
        "log-svc",
        "1.0",
        "ERROR",
        T,
        "a",
        "log-svc:1.0 log-svc 1.0 error",
        "rec-a",
      );
      await insertLog(
        "log-svc",
        "1.0",
        "INFO",
        T,
        "b",
        "log-svc:1.0 log-svc 1.0 info",
        "rec-b",
      );
      await insertLog(
        "log-svc",
        "1.0",
        "INFO",
        T,
        "c",
        "log-svc:1.0 log-svc 1.0 info",
        "rec-c",
      );
      await insertLog(
        "log-svc",
        "1.0",
        "INFO",
        T + 1_000_000_000,
        "d",
        "log-svc:1.0 log-svc 1.0 info",
        "rec-d",
      );
    });

    it("returns logs ordered by time DESC, recordId DESC", async () => {
      // serviceName-scoped so other describe blocks' seed data stays invisible
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs?from=0&to=${to}&serviceName=log-svc`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.compressed).toBe(true);
      const logs = await decodeB64Json(body.logs);
      expect(logs.map((log: Loose) => log.recordId)).toEqual([
        "rec-d",
        "rec-c",
        "rec-b",
        "rec-a",
      ]);
      expect(logs[0].serviceName).toBe("log-svc");
      expect(logs[0].attributes).toEqual([]);
    });

    it("uses the composite before cursor without skipping equal timestamps", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs?from=0&to=${to}&serviceName=log-svc&before=${T}&beforeRecordId=rec-c`,
      });
      expect(res.statusCode).toBe(200);
      const logs = await decodeB64Json(res.json().logs);
      expect(logs.map((log: Loose) => log.recordId)).toEqual([
        "rec-b",
        "rec-a",
      ]);
    });

    it("uses the composite after cursor for refresh including equal timestamps", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs?from=0&to=${to}&serviceName=log-svc&afterTime=${T}&afterRecordId=rec-a`,
      });
      expect(res.statusCode).toBe(200);
      const logs = await decodeB64Json(res.json().logs);
      expect(logs.map((log: Loose) => log.recordId)).toEqual([
        "rec-d",
        "rec-c",
        "rec-b",
      ]);
    });

    it("accepts a valid offset", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs?from=0&to=${to}&serviceName=log-svc&offset=1`,
      });
      expect(res.statusCode).toBe(200);
      const logs = await decodeB64Json(res.json().logs);
      expect(logs.map((log: Loose) => log.recordId)).toEqual([
        "rec-c",
        "rec-b",
        "rec-a",
      ]);
    });

    it.each(["-1", "abc", "1.5", "(SELECT 1)", "1000001"])(
      "rejects an invalid offset %p with 400",
      async (offset) => {
        const res = await fastify.inject({
          method: "GET",
          url: `/api/analytics/logs?from=0&to=${to}&serviceName=log-svc&offset=${encodeURIComponent(offset)}`,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe("Invalid offset");
      },
    );
  });

  // =========================================================================
  // Analytics traces API
  // =========================================================================
  describe("Analytics traces API", () => {
    // 10 minutes ago; tr-a and tr-b share the same startTime.
    const T2 = Date.now() * 1_000_000 - 600_000_000_000;
    const from = T2 - 1_000_000_000;
    const to = T2 + 200_000_000_000;

    beforeAll(async () => {
      await insertTrace(
        "tr-a",
        "s-a1",
        null,
        "op-a",
        T2,
        T2 + 50_000_000_000,
        0,
      );
      await insertTrace(
        "tr-a",
        "s-a2",
        "s-a1",
        "op-a-child",
        T2 + 1_000_000_000,
        T2 + 2_000_000_000,
        2,
      );
      await insertTrace(
        "tr-b",
        "s-b1",
        null,
        "op-b",
        T2,
        T2 + 30_000_000_000,
        0,
      );
      await insertTrace(
        "tr-c",
        "s-c1",
        null,
        "op-c",
        T2 + 100_000_000_000,
        T2 + 150_000_000_000,
        0,
      );
    });

    it("lists traces ordered by startTime DESC, traceId DESC with aggregates", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const traces = await decodeB64Json(body.traces);
      expect(traces.map((trace: Loose) => trace.traceId)).toEqual([
        "tr-c",
        "tr-b",
        "tr-a",
      ]);
      const traceA = traces.find((trace: Loose) => trace.traceId === "tr-a");
      expect(traceA.spanCount).toBe(2);
      expect(traceA.nbErrors).toBe(1);
      const traceB = traces.find((trace: Loose) => trace.traceId === "tr-b");
      expect(traceB.spanCount).toBe(1);
      expect(traceB.nbErrors).toBe(0);
    });

    it("uses the composite before cursor without skipping equal start times", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&before=${T2}&beforeTraceId=tr-b`,
      });
      expect(res.statusCode).toBe(200);
      const traces = await decodeB64Json(res.json().traces);
      expect(traces.map((trace: Loose) => trace.traceId)).toEqual(["tr-a"]);
    });

    it("uses the composite after cursor for refresh including equal start times", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&afterTime=${T2}&afterTraceId=tr-a`,
      });
      expect(res.statusCode).toBe(200);
      const traces = await decodeB64Json(res.json().traces);
      expect(traces.map((trace: Loose) => trace.traceId)).toEqual([
        "tr-c",
        "tr-b",
      ]);
    });

    it("filters to traces having an error span when errorsOnly is set", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&errorsOnly=true`,
      });
      expect(res.statusCode).toBe(200);
      const traces = await decodeB64Json(res.json().traces);
      expect(traces.map((trace: Loose) => trace.traceId)).toEqual(["tr-a"]);
    });

    it("filters by exact root span name and combines with the other filters", async () => {
      const byName = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&serviceName=trace-svc&name=op-a`,
      });
      expect(byName.statusCode).toBe(200);
      expect(
        (await decodeB64Json(byName.json().traces)).map(
          (trace: Loose) => trace.traceId,
        ),
      ).toEqual(["tr-a"]);

      const byKeywords = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&serviceName=trace-svc&keywords=op-a`,
      });
      expect(byKeywords.statusCode).toBe(200);
      expect(
        (await decodeB64Json(byKeywords.json().traces)).map(
          (trace: Loose) => trace.traceId,
        ),
      ).toEqual(["tr-a"]);

      const noErrorMatch = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&serviceName=trace-svc&name=op-b&errorsOnly=true`,
      });
      expect(noErrorMatch.statusCode).toBe(200);
      expect(await decodeB64Json(noErrorMatch.json().traces)).toEqual([]);
    });

    it.each(["-1", "abc", "1.5", "(SELECT 1)", "1000001"])(
      "rejects an invalid offset %p with 400",
      async (offset) => {
        const res = await fastify.inject({
          method: "GET",
          url: `/api/analytics/traces?from=${from}&to=${to}&offset=${encodeURIComponent(offset)}`,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe("Invalid offset");
      },
    );

    it("accepts a valid offset", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&offset=1`,
      });
      expect(res.statusCode).toBe(200);
      const traces = await decodeB64Json(res.json().traces);
      expect(traces.map((trace: Loose) => trace.traceId)).toEqual([
        "tr-b",
        "tr-a",
      ]);
    });

    it("returns the spans of a trace ordered by start time", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/tr-a/spans",
      });
      expect(res.statusCode).toBe(200);
      const spans = res.json().spans;
      expect(spans.map((span: Loose) => span.spanId)).toEqual([
        "s-a1",
        "s-a2",
      ]);
      // L9: no duplicated attribute payload, raw JSON is still available.
      for (const span of spans) {
        expect(span).not.toHaveProperty("attributes");
        expect(span).not.toHaveProperty("keywords");
        expect(typeof span.rawSpan).toBe("object");
      }
    });
  });

  // =========================================================================
  // Analytics logs stats (regression: sqlite placeholder order)
  // =========================================================================
  describe("Analytics logs stats", () => {
    // Fixed past timestamp far above any other seeded row (year ~2033) so the
    // stats queries cannot see rows from the other test groups.
    const t0 = 2_000_000_000_000_000_000;
    const bucketNs = 3_600_000_000_000;

    beforeAll(async () => {
      await insertLog(
        "stats-svc",
        "1.0",
        "ERROR",
        t0,
        "s1",
        "stats-svc:1.0 stats-svc 1.0 statstoken error",
        "stats-a",
      );
      await insertLog(
        "stats-svc",
        "1.0",
        "INFO",
        t0,
        "s2",
        "stats-svc:1.0 stats-svc 1.0 statstoken info",
        "stats-b",
      );
      await insertLog(
        "stats-svc",
        "1.0",
        "INFO",
        t0 + bucketNs,
        "s3",
        "stats-svc:1.0 stats-svc 1.0 statstoken info",
        "stats-c",
      );
    });

    it("aggregates buckets with the requested bucket size", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${t0}&to=${t0 + bucketNs}&bucketNs=${bucketNs}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const b0 = Math.floor(t0 / bucketNs) * bucketNs;
      expect(body.totalCount).toBe(3);
      expect(body.severityCounts).toEqual({ ERROR: 1, INFO: 2 });
      expect(body.buckets).toEqual([
        { bucket: b0, severities: { ERROR: 1, INFO: 1 } },
        { bucket: b0 + bucketNs, severities: { INFO: 1 } },
      ]);
    });

    it("applies the severity filter", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${t0}&severity=ERROR&bucketNs=${bucketNs}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.totalCount).toBe(1);
      expect(body.severityCounts).toEqual({ ERROR: 1 });
    });

    it("applies the keywords filter", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${t0}&keywords=STATSTOKEN&bucketNs=${bucketNs}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.totalCount).toBe(3);
    });
  });

  describe("Analytics logs stats bounds", () => {
    const nowNs = Date.now() * 1_000_000;
    const HOUR_NS = 3_600_000_000_000;
    const defaultWindowService = "default-window-svc";

    beforeAll(async () => {
      await insertLog(
        defaultWindowService,
        "1.0",
        "INFO",
        nowNs - 48 * HOUR_NS,
        "old",
        `${defaultWindowService}:1.0 default-window old`,
        "default-window-old",
      );
      await insertLog(
        defaultWindowService,
        "1.0",
        "INFO",
        nowNs - HOUR_NS,
        "recent",
        `${defaultWindowService}:1.0 default-window recent`,
        "default-window-recent",
      );
    });

    it.each(["1", "0", "-1", "abc", "1.5"])(
      "rejects an invalid bucket width %p with 400",
      async (bucketNs) => {
        const res = await fastify.inject({
          method: "GET",
          url: `/api/analytics/logs/stats?bucketNs=${encodeURIComponent(bucketNs)}`,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe("Invalid bucketNs");
      },
    );

    it("rejects a bucket count above the maximum with 400", async () => {
      const from = nowNs - 24 * HOUR_NS;
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${from}&to=${nowNs}&bucketNs=1000000000`,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("Bucket range too large");
    });

    it("accepts a 1 h window with a 1 h bucket", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${nowNs - HOUR_NS}&to=${nowNs}&bucketNs=${HOUR_NS}`,
      });
      expect(res.statusCode).toBe(200);
    });

    it("defaults the window to the last 24 h", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?serviceName=${defaultWindowService}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().totalCount).toBe(1);
      expect(res.json().severityCounts).toEqual({ INFO: 1 });
    });
  });

  // =========================================================================
  // Analytics traces stats
  // =========================================================================
  describe("Analytics LIKE literal filters", () => {
    const T5 = Date.now() * 1_000_000 - 7_200_000_000_000;
    const from = T5 - 1_000_000_000;
    const to = T5 + 1_000_000_000;
    const logService = "like-log-svc";
    const traceService = "like-trace-svc";

    beforeAll(async () => {
      await insertLog(
        logService,
        "1.0",
        "INFO",
        T5,
        "a",
        `${logService}:1.0 lit%eral`,
        "like-a",
      );
      await insertLog(
        logService,
        "1.0",
        "INFO",
        T5,
        "b",
        `${logService}:1.0 litXeral`,
        "like-b",
      );
      await insertLog(
        logService,
        "1.0",
        "INFO",
        T5,
        "c",
        `${logService}:1.0 under_score`,
        "like-c",
      );
      await insertLog(
        logService,
        "1.0",
        "INFO",
        T5,
        "d",
        `${logService}:1.0 underXscore`,
        "like-d",
      );
      await insertTrace(
        "lt-a",
        "lt-a1",
        null,
        "op-lit%eral",
        T5,
        T5 + 1_000_000_000,
        0,
        traceService,
        "1.0",
        `${traceService}:1.0 lit%eral lt-a`,
      );
      await insertTrace(
        "lt-b",
        "lt-b1",
        null,
        "op-litXeral",
        T5,
        T5 + 1_000_000_000,
        0,
        traceService,
        "1.0",
        `${traceService}:1.0 litXeral lt-b`,
      );
      await insertTrace(
        "lt-c",
        "lt-c1",
        null,
        "op-under_score",
        T5,
        T5 + 1_000_000_000,
        0,
        traceService,
        "1.0",
        `${traceService}:1.0 under_score lt-c`,
      );
      await insertTrace(
        "lt-d",
        "lt-d1",
        null,
        "op-underXscore",
        T5,
        T5 + 1_000_000_000,
        0,
        traceService,
        "1.0",
        `${traceService}:1.0 underXscore lt-d`,
      );
    });

    it("treats % literally in the logs list and logs stats", async () => {
      const list = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs?from=${from}&to=${to}&serviceName=${logService}&keywords=${encodeURIComponent("lit%eral")}`,
      });
      expect(list.statusCode).toBe(200);
      expect(
        (await decodeB64Json(list.json().logs)).map(
          (log: Loose) => log.recordId,
        ),
      ).toEqual(["like-a"]);

      const stats = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${from}&to=${to}&serviceName=${logService}&keywords=${encodeURIComponent("lit%eral")}`,
      });
      expect(stats.statusCode).toBe(200);
      expect(stats.json().totalCount).toBe(1);
    });

    it("treats _ literally in the logs list and logs stats", async () => {
      const list = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs?from=${from}&to=${to}&serviceName=${logService}&keywords=${encodeURIComponent("under_score")}`,
      });
      expect(list.statusCode).toBe(200);
      expect(
        (await decodeB64Json(list.json().logs)).map(
          (log: Loose) => log.recordId,
        ),
      ).toEqual(["like-c"]);

      const stats = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${from}&to=${to}&serviceName=${logService}&keywords=${encodeURIComponent("under_score")}`,
      });
      expect(stats.statusCode).toBe(200);
      expect(stats.json().totalCount).toBe(1);
    });

    it("treats % and _ literally in the traces list and traces stats", async () => {
      const listPercent = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&serviceName=${traceService}&keywords=${encodeURIComponent("lit%eral")}`,
      });
      expect(listPercent.statusCode).toBe(200);
      expect(
        (await decodeB64Json(listPercent.json().traces)).map(
          (trace: Loose) => trace.traceId,
        ),
      ).toEqual(["lt-a"]);

      const listUnderscore = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${from}&to=${to}&serviceName=${traceService}&keywords=${encodeURIComponent("under_score")}`,
      });
      expect(listUnderscore.statusCode).toBe(200);
      expect(
        (await decodeB64Json(listUnderscore.json().traces)).map(
          (trace: Loose) => trace.traceId,
        ),
      ).toEqual(["lt-c"]);

      const stats = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${from}&to=${to}&serviceName=${traceService}&keywords=${encodeURIComponent("lit%eral")}`,
      });
      expect(stats.statusCode).toBe(200);
      expect(
        (await decodeB64Json(stats.json().groups)).map(
          (group: Loose) => group.name,
        ),
      ).toEqual(["op-lit%eral"]);

      const statsUnderscore = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${from}&to=${to}&serviceName=${traceService}&keywords=${encodeURIComponent("under_score")}`,
      });
      expect(statsUnderscore.statusCode).toBe(200);
      expect(
        (await decodeB64Json(statsUnderscore.json().groups)).map(
          (group: Loose) => group.name,
        ),
      ).toEqual(["op-under_score"]);
    });
  });

  // =========================================================================
  // Analytics traces stats
  // =========================================================================
  describe("Analytics traces stats", () => {
    const T3 = Date.now() * 1_000_000 - 900_000_000_000;
    const from = T3 - 1_000_000_000;
    const to = T3 + 200_000_000_000;

    beforeAll(async () => {
      await insertTrace(
        "st-a",
        "st-a1",
        null,
        "st-op-a",
        T3,
        T3 + 10_000_000_000,
        0,
        "stats-trace-svc",
      );
      await insertTrace(
        "st-a",
        "st-a2",
        "st-a1",
        "st-op-a-child",
        T3 + 1_000_000_000,
        T3 + 2_000_000_000,
        2,
        "stats-trace-svc",
      );
      await insertTrace(
        "st-b",
        "st-b1",
        null,
        "st-op-b",
        T3 + 50_000_000_000,
        T3 + 60_000_000_000,
        0,
        "stats-trace-svc",
      );
    });

    it("groups root traces by name with span and error aggregates", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${from}&to=${to}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.compressed).toBe(true);
      const groups = await decodeB64Json(body.groups);
      const groupA = groups.find((group: Loose) => group.name === "st-op-a");
      expect(groupA).toMatchObject({
        serviceName: "stats-trace-svc",
        traceCount: 1,
        avgSpanCount: 2,
        nbErrors: 1,
      });
      const groupB = groups.find((group: Loose) => group.name === "st-op-b");
      expect(groupB).toMatchObject({
        traceCount: 1,
        avgSpanCount: 1,
        nbErrors: 0,
      });
    });

    it("computes P90/P95 equal to the full-trace duration for single-trace groups", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${from}&to=${to}`,
      });
      expect(res.statusCode).toBe(200);
      const groups = await decodeB64Json(res.json().groups);
      const groupA = groups.find((group: Loose) => group.name === "st-op-a");
      // st-a spans T3 → T3+10s (the child span does not extend the trace).
      expect(groupA.avgDuration).toBe(10_000_000_000);
      expect(groupA.p90).toBe(10_000_000_000);
      expect(groupA.p95).toBe(10_000_000_000);
      const groupB = groups.find((group: Loose) => group.name === "st-op-b");
      // st-b spans T3+50s → T3+60s.
      expect(groupB.avgDuration).toBe(10_000_000_000);
      expect(groupB.p90).toBe(10_000_000_000);
      expect(groupB.p95).toBe(10_000_000_000);
    });

    it("applies keywords and errorsOnly filters to the groups", async () => {
      const byKeywords = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${from}&to=${to}&serviceName=stats-trace-svc&keywords=st-op-a`,
      });
      expect(byKeywords.statusCode).toBe(200);
      const keywordGroups = await decodeB64Json(byKeywords.json().groups);
      expect(keywordGroups.map((group: Loose) => group.name)).toEqual([
        "st-op-a",
      ]);

      const byErrors = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${from}&to=${to}&serviceName=stats-trace-svc&errorsOnly=true`,
      });
      expect(byErrors.statusCode).toBe(200);
      const errorGroups = await decodeB64Json(byErrors.json().groups);
      expect(errorGroups.map((group: Loose) => group.name)).toEqual([
        "st-op-a",
      ]);
      expect(errorGroups[0].nbErrors).toBe(1);
    });

    it("computes percentiles over several traces", async () => {
      for (let i = 1; i <= 10; i++) {
        const startTime = T3 + i * 1_000_000_000;
        await insertTrace(
          `st-pct-${i}`,
          `st-pct-${i}-root`,
          null,
          "st-op-pct",
          startTime,
          startTime + i * 1_000_000_000,
          0,
          "stats-trace-svc",
        );
      }
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${from}&to=${to}`,
      });
      expect(res.statusCode).toBe(200);
      const groups = await decodeB64Json(res.json().groups);
      const group = groups.find((group: Loose) => group.name === "st-op-pct");
      expect(group.traceCount).toBe(10);
      // Sorted durations 1s..10s: P90 index = ceil(0.9*10)-1 = 8 → 9s,
      // P95 index = ceil(0.95*10)-1 = 9 → 10s.
      expect(group.p90).toBe(9_000_000_000);
      expect(group.p95).toBe(10_000_000_000);
      expect(group.p90).toBeGreaterThan(group.avgDuration - 1_000_000_000);
    });
  });

  // =========================================================================
  // Analytics traces stats: bounded, deterministic and cached (M8)
  // =========================================================================
  describe("Analytics traces stats determinism and cache", () => {
    const MINUTE_NS = 60_000_000_000;
    const windowEnd =
      Math.floor((Date.now() * 1_000_000) / MINUTE_NS) * MINUTE_NS -
      3_600_000_000_000; // now - 1h, minute-aligned
    const windowStart = windowEnd - 25 * MINUTE_NS;
    const benchService = "bench-stats-svc";
    const latencyService = "bench-latency-svc";
    const statsUrl = (serviceName: string, extra = "") =>
      `/api/analytics/traces/stats?from=${windowStart}&to=${windowEnd}&serviceName=${serviceName}${extra}`;

    beforeAll(async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 5,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      for (let i = 1; i <= 100; i++) {
        const startTime = windowStart + i * 1_000_000_000;
        await insertTrace(
          `bench-${i}`,
          `bench-${i}-root`,
          null,
          "bench-op",
          startTime,
          startTime + i * 1_000_000_000,
          0,
          benchService,
        );
      }
    });

    afterAll(async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 20000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
    });

    it("returns identical percentiles for identical requests", async () => {
      const res1 = await fastify.inject({ method: "GET", url: statsUrl(benchService) });
      const res2 = await fastify.inject({ method: "GET", url: statsUrl(benchService) });
      expect(res1.statusCode).toBe(200);
      expect(res2.statusCode).toBe(200);
      const group1 = (await decodeB64Json(res1.json().groups))[0];
      const group2 = (await decodeB64Json(res2.json().groups))[0];
      expect(group1.traceCount).toBe(100);
      expect(group1.p90).toBeDefined();
      expect(group1.p95).toBeDefined();
      expect(group2.p90).toBe(group1.p90);
      expect(group2.p95).toBe(group1.p95);
    });

    it("omits percentiles when includePercentiles=false", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: statsUrl(benchService, "&includePercentiles=false"),
      });
      expect(res.statusCode).toBe(200);
      const group = (await decodeB64Json(res.json().groups))[0];
      expect(group.traceCount).toBe(100);
      expect(group).not.toHaveProperty("p90");
      expect(group).not.toHaveProperty("p95");
    });

    it("serves repeated requests from the cache and clears it when disabled", async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 60,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 5,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      const first = await fastify.inject({
        method: "GET",
        url: statsUrl(benchService),
      });
      const firstGroup = (await decodeB64Json(first.json().groups))[0];
      expect(firstGroup.traceCount).toBe(100);

      // New data inside the same window: the cached response must not change
      // before the TTL expires.
      for (let i = 101; i <= 110; i++) {
        const startTime = windowStart + i * 1_000_000_000;
        await insertTrace(
          `bench-${i}`,
          `bench-${i}-root`,
          null,
          "bench-op",
          startTime,
          startTime + 1_000_000_000,
          0,
          benchService,
        );
      }
      const cached = await fastify.inject({
        method: "GET",
        url: statsUrl(benchService),
      });
      const cachedGroup = (await decodeB64Json(cached.json().groups))[0];
      expect(cachedGroup.traceCount).toBe(100);

      // Disabling the cache (TTL 0) makes the new traces visible immediately.
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 5,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      const fresh = await fastify.inject({
        method: "GET",
        url: statsUrl(benchService),
      });
      const freshGroup = (await decodeB64Json(fresh.json().groups))[0];
      expect(freshGroup.traceCount).toBe(110);
    });

    it("keeps keywords and errorsOnly in the cache key", async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 60,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 5,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      try {
        const filtered = await fastify.inject({
          method: "GET",
          url: statsUrl(benchService, "&keywords=does-not-exist"),
        });
        expect(filtered.statusCode).toBe(200);
        expect(await decodeB64Json(filtered.json().groups)).toEqual([]);

        const unfiltered = await fastify.inject({
          method: "GET",
          url: statsUrl(benchService),
        });
        expect(unfiltered.statusCode).toBe(200);
        const unfilteredGroups = await decodeB64Json(unfiltered.json().groups);
        expect(unfilteredGroups[0].traceCount).toBe(110);

        const errorsOnly = await fastify.inject({
          method: "GET",
          url: statsUrl(benchService, "&errorsOnly=true"),
        });
        expect(errorsOnly.statusCode).toBe(200);
        expect(await decodeB64Json(errorsOnly.json().groups)).toEqual([]);
      } finally {
        await AnalyticsStatsInit(testSpan(), {
          ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
          ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
          ANALYTICS_STATS_SAMPLE_CAP: 5,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
      }
    });

    it("stays bounded in time on a large table", async () => {
      const rows = [];
      for (let i = 0; i < 5000; i++) {
        const startTime = windowStart + i * 1_000_000;
        const endTime = startTime + ((i % 100) + 1) * 1_000_000;
        rows.push([
          `bench-lat-${i}`,
          `bench-lat-${i}-root`,
          null,
          "bench-lat-op",
          latencyService,
          "1.0",
          startTime,
          endTime,
          0,
          "[]",
          "{}",
          `${latencyService}:1.0 bench-lat-${i}`,
        ]);
      }
      await DbUtilsNoTelemetryBatchInsert(
        'INTO traces ("traceId", "spanId", "parentSpanId", "name", "serviceName", "serviceVersion", "startTime", "endTime", "statusCode", "attributes", "rawSpan", "keywords")',
        12,
        rows,
      );
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 100,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      const startedAt = Date.now();
      const res = await fastify.inject({
        method: "GET",
        url: statsUrl(latencyService),
      });
      const elapsedMs = Date.now() - startedAt;
      expect(res.statusCode).toBe(200);
      const group = (await decodeB64Json(res.json().groups))[0];
      expect(group.traceCount).toBe(5000);
      expect(group.p90).toBeDefined();
      expect(elapsedMs).toBeLessThan(5000);

      // The root-span summary must stay well under the Home budget.
      const summaryStartedAt = Date.now();
      const summaryRes = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/summary?from=${windowStart}&to=${windowEnd}&serviceName=${latencyService}&includePercentiles=false`,
      });
      const summaryElapsedMs = Date.now() - summaryStartedAt;
      expect(summaryRes.statusCode).toBe(200);
      const summaryGroups = await decodeB64Json(summaryRes.json().groups);
      expect(summaryGroups[0].traceCount).toBe(5000);
      expect(summaryElapsedMs).toBeLessThan(2000);
    });
  });

  // =========================================================================
  // Analytics traces summary: root-span-only aggregate for Home + Aggregated
  // =========================================================================
  describe("Analytics traces summary", () => {
    const MINUTE_NS = 60_000_000_000;
    const summaryEnd =
      Math.floor((Date.now() * 1_000_000) / MINUTE_NS) * MINUTE_NS -
      2 * 3_600_000_000_000;
    const summaryStart = summaryEnd - 60 * MINUTE_NS;
    const summaryService = "summary-svc";
    const summaryOtherService = "summary-other-svc";
    const summaryUrl = (extra = "") =>
      `/api/analytics/traces/summary?from=${summaryStart}&to=${summaryEnd}${extra}`;

    beforeAll(async () => {
      // Root OK with an error child: root-only nbErrors stays 0 (the
      // /traces/stats any-span semantics would count 1).
      await insertTrace(
        "sm-a",
        "sm-a-root",
        null,
        "sm-op-a",
        summaryStart + 1_000_000_000,
        summaryStart + 11_000_000_000,
        0,
        summaryService,
      );
      await insertTrace(
        "sm-a",
        "sm-a-child",
        "sm-a-root",
        "sm-op-a-child",
        summaryStart + 2_000_000_000,
        summaryStart + 3_000_000_000,
        2,
        summaryService,
      );
      // Root error, 4s.
      await insertTrace(
        "sm-b",
        "sm-b-root",
        null,
        "sm-op-b",
        summaryStart + 65_000_000_000,
        summaryStart + 69_000_000_000,
        2,
        summaryService,
      );
      // Second OK trace in the sm-op-a group (2s): avg becomes (10+2)/2.
      await insertTrace(
        "sm-c",
        "sm-c-root",
        null,
        "sm-op-a",
        summaryStart + 30_000_000_000,
        summaryStart + 32_000_000_000,
        0,
        summaryService,
      );
      // Same name in another service/version for the filters.
      await insertTrace(
        "sm-d",
        "sm-d-root",
        null,
        "sm-op-a",
        summaryStart + 40_000_000_000,
        summaryStart + 41_000_000_000,
        0,
        summaryOtherService,
        "2.0",
      );
    });

    afterAll(async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 20000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
    });

    it("groups root spans and counts root-span errors only", async () => {
      const res = await fastify.inject({ method: "GET", url: summaryUrl() });
      expect(res.statusCode).toBe(200);
      expect(res.json().compressed).toBe(true);
      const groups = await decodeB64Json(res.json().groups);

      const groupA = groups.find(
        (g: Loose) =>
          g.name === "sm-op-a" && g.serviceName === summaryService,
      );
      expect(groupA).toMatchObject({
        serviceVersion: "1.0",
        traceCount: 2,
        nbErrors: 0,
      });
      expect(groupA.avgDuration).toBe(6_000_000_000);

      const groupB = groups.find(
        (g: Loose) =>
          g.name === "sm-op-b" && g.serviceName === summaryService,
      );
      expect(groupB).toMatchObject({ traceCount: 1, nbErrors: 1 });
      expect(groupB.avgDuration).toBe(4_000_000_000);

      // Root-only: no all-spans join, no avgSpanCount.
      expect(groupA).not.toHaveProperty("avgSpanCount");
    });

    it("applies service, version, exact-name, keywords, errorsOnly and window filters", async () => {
      const byService = await decodeB64Json(
        (
          await fastify.inject({
            method: "GET",
            url: summaryUrl(`&serviceName=${summaryOtherService}`),
          })
        ).json().groups,
      );
      expect(
        byService.map((g: Loose) => [g.serviceName, g.serviceVersion]),
      ).toEqual([[summaryOtherService, "2.0"]]);

      const byVersion = await decodeB64Json(
        (
          await fastify.inject({
            method: "GET",
            url: summaryUrl("&serviceVersion=2.0"),
          })
        ).json().groups,
      );
      expect(byVersion.map((g: Loose) => g.serviceName)).toEqual([
        summaryOtherService,
      ]);

      const byName = await decodeB64Json(
        (
          await fastify.inject({
            method: "GET",
            url: summaryUrl("&name=sm-op-b"),
          })
        ).json().groups,
      );
      expect(byName.map((g: Loose) => g.name)).toEqual(["sm-op-b"]);

      const byKeywords = await decodeB64Json(
        (
          await fastify.inject({
            method: "GET",
            url: summaryUrl("&keywords=sm-op-b"),
          })
        ).json().groups,
      );
      expect(byKeywords.map((g: Loose) => g.name)).toEqual(["sm-op-b"]);

      // errorsOnly keeps the list semantics (any span of the trace is an
      // error): the sm-op-a trace with an error child is selected too, while
      // its nbErrors stays root-only (0).
      const byErrors = await decodeB64Json(
        (
          await fastify.inject({
            method: "GET",
            url: summaryUrl(
              `&serviceName=${summaryService}&errorsOnly=true`,
            ),
          })
        ).json().groups,
      );
      expect(
        byErrors.map((g: Loose) => [g.name, g.nbErrors]).sort(),
      ).toEqual([
        ["sm-op-a", 0],
        ["sm-op-b", 1],
      ]);

      // Minute-rounded window isolates the sm-op-b minute (T+60s..T+120s).
      const narrowFrom = summaryStart + 61_000_000_000;
      const narrowTo = summaryStart + 119_000_000_000;
      const byWindow = await decodeB64Json(
        (
          await fastify.inject({
            method: "GET",
            url: `/api/analytics/traces/summary?from=${narrowFrom}&to=${narrowTo}`,
          })
        ).json().groups,
      );
      expect(byWindow.map((g: Loose) => g.name)).toEqual(["sm-op-b"]);
    });

    it("omits percentiles when includePercentiles=false", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: summaryUrl("&includePercentiles=false"),
      });
      expect(res.statusCode).toBe(200);
      const groups = await decodeB64Json(res.json().groups);
      const groupA = groups.find(
        (g: Loose) =>
          g.name === "sm-op-a" && g.serviceName === summaryService,
      );
      expect(groupA.traceCount).toBe(2);
      expect(groupA.avgDuration).toBe(6_000_000_000);
      expect(groupA).not.toHaveProperty("p90");
      expect(groupA).not.toHaveProperty("p95");
    });

    it("returns deterministic sampled percentiles", async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 20000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      const first = await fastify.inject({ method: "GET", url: summaryUrl() });
      const second = await fastify.inject({ method: "GET", url: summaryUrl() });
      const firstGroups = await decodeB64Json(first.json().groups);
      const secondGroups = await decodeB64Json(second.json().groups);
      expect(secondGroups).toEqual(firstGroups);

      const groupA = firstGroups.find(
        (g: Loose) =>
          g.name === "sm-op-a" && g.serviceName === summaryService,
      );
      // Durations 2s and 10s: p90 index = ceil(1.8)-1 = 1 → 10s,
      // p95 index = ceil(1.9)-1 = 1 → 10s.
      expect(groupA.p90).toBe(10_000_000_000);
      expect(groupA.p95).toBe(10_000_000_000);
    });

    it("serves repeated requests from the cache and refreshes when disabled", async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 60,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 20000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      try {
        const first = await fastify.inject({
          method: "GET",
          url: summaryUrl("&serviceName=summary-cache-svc"),
        });
        expect(first.statusCode).toBe(200);
        await insertTrace(
          "sm-cache-1",
          "sm-cache-1-root",
          null,
          "sm-cache-op",
          summaryStart + 5_000_000_000,
          summaryStart + 6_000_000_000,
          0,
          "summary-cache-svc",
        );
        const cached = await fastify.inject({
          method: "GET",
          url: summaryUrl("&serviceName=summary-cache-svc"),
        });
        expect(await decodeB64Json(cached.json().groups)).toEqual(
          await decodeB64Json(first.json().groups),
        );

        await AnalyticsStatsInit(testSpan(), {
          ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
          ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
          ANALYTICS_STATS_SAMPLE_CAP: 20000,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        const fresh = await fastify.inject({
          method: "GET",
          url: summaryUrl("&serviceName=summary-cache-svc"),
        });
        const freshGroups = await decodeB64Json(fresh.json().groups);
        expect(freshGroups).toHaveLength(1);
        expect(freshGroups[0].traceCount).toBe(1);
      } finally {
        await AnalyticsStatsInit(testSpan(), {
          ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
          ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
          ANALYTICS_STATS_SAMPLE_CAP: 20000,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
      }
    });

    it("returns an empty group list for an empty window", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/summary?from=${summaryStart - 10 * MINUTE_NS}&to=${summaryStart - 5 * MINUTE_NS}&serviceName=${summaryService}`,
      });
      expect(res.statusCode).toBe(200);
      expect(await decodeB64Json(res.json().groups)).toEqual([]);
    });
  });

  // =========================================================================
  // Settings API
  // =========================================================================
  describe("Settings API", () => {
    it("upserts a settings category atomically", async () => {
      let res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/unit-test-cat",
        payload: { content: { a: 1 } },
      });
      expect(res.statusCode).toBe(201);

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/unit-test-cat",
        payload: { content: { a: 2, b: 3 } },
      });
      expect(res.statusCode).toBe(201);

      const getRes = await fastify.inject({
        method: "GET",
        url: "/api/settings/unit-test-cat",
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().settings.content).toEqual({ a: 2, b: 3 });

      const rows = await query(
        "SELECT category FROM settings WHERE category = ?",
        ["unit-test-cat"],
      );
      expect(rows.length).toBe(1);
    });

    it("rejects a PUT without a content object", async () => {
      let res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/unit-test-cat",
        payload: {},
      });
      expect(res.statusCode).toBe(400);

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/unit-test-cat",
        payload: { content: "not-an-object" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects cleanup rules with a non-positive periodHours and persists nothing", async () => {
      const sentinel = {
        deleteRules: [
          { signalType: "traces", periodHours: 1, pattern: "put-validation-sentinel" },
        ],
      };
      let res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: { content: sentinel },
      });
      expect(res.statusCode).toBe(201);

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: {
          content: {
            deleteRules: [{ signalType: "logs", periodHours: 0, pattern: "x" }],
          },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("periodHours");

      const getRes = await fastify.inject({
        method: "GET",
        url: "/api/settings/signal-cleanup-rules",
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().settings.content).toEqual(sentinel);
    });

    it("rejects cleanup rules with an empty pattern, an unknown signalType or a non-string serviceName", async () => {
      let res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: {
          content: { deleteRules: [{ signalType: "logs", periodHours: 1, pattern: " " }] },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("pattern");

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: {
          content: { deleteRules: [{ signalType: "nope", periodHours: 1, pattern: "x" }] },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("signalType");

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: {
          content: {
            deleteRules: [
              { signalType: "logs", periodHours: 1, pattern: "x", serviceName: 42 },
            ],
          },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("serviceName");

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: {
          content: {
            deleteRules: [
              { signalType: "logs", periodHours: 1, pattern: "x", serviceName: "  " },
            ],
          },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("serviceName");
    });

    it("rejects a cleanup-rules PUT without deleteRules", async () => {
      const res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: { content: { unrelated: true } },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("deleteRules");
    });

    it("accepts valid cleanup rules and round-trips the content", async () => {
      const content = {
        deleteRules: [
          { signalType: "logs", periodHours: 720, pattern: "noise-*" },
          { signalType: "traces", periodHours: 48, pattern: "health", serviceName: "svc-a" },
          // Legacy "all services" rule with an empty serviceName must round-trip.
          { signalType: "metrics", periodHours: 24, pattern: "all-*", serviceName: "" },
        ],
      };
      const putRes = await fastify.inject({
        method: "PUT",
        url: "/api/settings/signal-cleanup-rules",
        payload: { content },
      });
      expect(putRes.statusCode).toBe(201);

      const getRes = await fastify.inject({
        method: "GET",
        url: "/api/settings/signal-cleanup-rules",
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().settings.content).toEqual(content);
    });
  });

  // =========================================================================
  // Error alert rules API
  // =========================================================================
  describe("Error alert rules API", () => {
    it("rejects invalid rules and persists nothing", async () => {
      const sentinel = {
        alertRules: [
          { id: "ea-sentinel", serviceName: "", threshold: 1, periodHours: 1, enabled: true },
        ],
      };
      let res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: { content: sentinel },
      });
      expect(res.statusCode).toBe(201);

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: { alertRules: [{ id: "x", threshold: -1, periodHours: 1, enabled: true }] },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("threshold");

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: { alertRules: [{ id: "x", threshold: 0, periodHours: 0, enabled: true }] },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("periodHours");

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: { alertRules: [{ threshold: 0, periodHours: 1, enabled: true }] },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("id");

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: { alertRules: [{ id: "x", threshold: 0, periodHours: 1, enabled: "yes" }] },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("enabled");

      const getRes = await fastify.inject({
        method: "GET",
        url: "/api/settings/error-alert-rules",
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().settings.content).toEqual(sentinel);
    });

    it("rejects a non-string serviceName and an oversized id", async () => {
      let res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: { alertRules: [{ id: "x", serviceName: 42, threshold: 0, periodHours: 1, enabled: true }] },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("serviceName");

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: {
            alertRules: [{ id: "x".repeat(81), threshold: 0, periodHours: 1, enabled: true }],
          },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("id");
    });

    it("accepts valid rules and round-trips the content", async () => {
      const content = {
        alertRules: [
          { id: "ea-valid-1", serviceName: "", threshold: 10, periodHours: 24, enabled: true },
          { id: "ea-valid-2", serviceName: "svc-a", threshold: 0, periodHours: 1, enabled: false },
        ],
      };
      const putRes = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: { content },
      });
      expect(putRes.statusCode).toBe(201);

      const getRes = await fastify.inject({
        method: "GET",
        url: "/api/settings/error-alert-rules",
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().settings.content).toEqual(content);
    });

    it("rejects duplicate rule and maintenance window ids", async () => {
      const sentinel = {
        alertRules: [
          { id: "ea-dup-sentinel", serviceName: "", threshold: 1, periodHours: 1, enabled: true },
        ],
      };
      let res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: { content: sentinel },
      });
      expect(res.statusCode).toBe(201);

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: {
            alertRules: [
              { id: "dup-1", serviceName: "", threshold: 1, periodHours: 1, enabled: true },
              { id: "dup-1", serviceName: "", threshold: 2, periodHours: 1, enabled: true },
            ],
          },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('duplicate id "dup-1"');

      res = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: {
            alertRules: [],
            maintenanceWindows: [
              {
                id: "wdup",
                start: "2026-11-19T00:00:00.000Z",
                end: "2026-11-19T01:00:00.000Z",
                enabled: true,
              },
              {
                id: "wdup",
                start: "2026-11-19T02:00:00.000Z",
                end: "2026-11-19T03:00:00.000Z",
                enabled: true,
              },
            ],
          },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('Maintenance window 2: duplicate id "wdup"');

      const getRes = await fastify.inject({
        method: "GET",
        url: "/api/settings/error-alert-rules",
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().settings.content).toEqual(sentinel);
    });

    it("validates the alerting 2.0 rule types and maintenance windows", async () => {
      const invalidContents: { content: unknown; token: string }[] = [
        {
          content: {
            alertRules: [
              { id: "hb", type: "heartbeat", serviceName: "", periodHours: 1, enabled: true },
            ],
          },
          token: "serviceName is required for heartbeat rules",
        },
        {
          content: {
            alertRules: [
              { id: "mt", type: "metric-threshold", serviceName: "", metricName: "", threshold: 1, periodHours: 1, enabled: true },
            ],
          },
          token: "metricName",
        },
        {
          content: {
            alertRules: [
              { id: "tr", type: "trace-errors", mode: "error-rate", threshold: 150, periodHours: 1, enabled: true },
            ],
          },
          token: "between 0 and 100",
        },
        {
          content: {
            alertRules: [
              { id: "lc", type: "log-count", threshold: 1, periodHours: 1, enabled: true, severities: ["LOUD"] },
            ],
          },
          token: "severities",
        },
        {
          content: {
            alertRules: [],
            maintenanceWindows: [
              {
                id: "mw",
                start: "2026-11-19T10:00:00.000Z",
                end: "2026-11-19T09:00:00.000Z",
              },
            ],
          },
          token: "start must be before end",
        },
      ];
      for (const entry of invalidContents) {
        const res = await fastify.inject({
          method: "PUT",
          url: "/api/settings/error-alert-rules",
          payload: { content: entry.content },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toContain(entry.token);
      }

      const valid = {
        alertRules: [
          {
            id: "type-log",
            type: "log-count",
            serviceName: "svc-a",
            threshold: 1,
            periodHours: 1,
            enabled: true,
            severity: "critical",
            severities: ["ERROR", "FATAL"],
            repeatIntervalMinutes: 30,
            notifyOnRecovery: false,
          },
          {
            id: "type-metric",
            type: "metric-threshold",
            serviceName: "",
            metricName: "cpu.usage",
            aggregation: "avg",
            comparison: ">=",
            threshold: 90,
            periodHours: 2,
            enabled: true,
          },
          {
            id: "type-trace",
            type: "trace-errors",
            serviceName: "",
            mode: "error-count",
            threshold: 5,
            periodHours: 1,
            enabled: false,
          },
          {
            id: "type-heartbeat",
            type: "heartbeat",
            serviceName: "svc-a",
            signalType: "metrics",
            metricName: "cpu.usage",
            periodHours: 1,
            enabled: true,
          },
        ],
        maintenanceWindows: [
          {
            id: "mw-1",
            ruleId: "",
            serviceName: "svc-a",
            start: "2026-11-19T09:00:00.000Z",
            end: "2026-11-19T10:00:00.000Z",
            enabled: true,
          },
        ],
      };
      const putRes = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: { content: valid },
      });
      expect(putRes.statusCode).toBe(201);
      const getRes = await fastify.inject({
        method: "GET",
        url: "/api/settings/error-alert-rules",
      });
      expect(getRes.json().settings.content).toEqual(valid);
    });
  });

  // =========================================================================
  // Error alerts evaluation end-to-end (real logs table + maintenance_state)
  // =========================================================================
  describe("Error alerts evaluation end-to-end", () => {
    it("counts errors per rule and writes outcomes into maintenance_state", async () => {
      const nowNs = Date.now() * 1_000_000;
      await insertLog(
        "svc-alerts", "1.0", "ERROR", nowNs - 60_000_000_000, "e1",
        "svc-alerts:1.0 alerttest", "ea-log-1",
      );
      await insertLog(
        "svc-alerts", "1.0", "ERROR", nowNs - 50_000_000_000, "e2",
        "svc-alerts:1.0 alerttest", "ea-log-2",
      );
      await insertLog(
        "svc-alerts", "1.0", "ERROR", nowNs - 40_000_000_000, "e3",
        "svc-alerts:1.0 alerttest", "ea-log-3",
      );
      await insertLog(
        "svc-alerts", "1.0", "INFO", nowNs - 30_000_000_000, "i1",
        "svc-alerts:1.0 alerttest", "ea-log-4",
      );
      // Outside the 1h window: must not be counted.
      await insertLog(
        "svc-alerts", "1.0", "ERROR", nowNs - 3 * 3_600_000_000_000, "e-old",
        "svc-alerts:1.0 alerttest", "ea-log-5",
      );

      const putRes = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: {
            alertRules: [
              { id: "ea-e2e-svc", serviceName: "svc-alerts", threshold: 2, periodHours: 1, enabled: true },
              { id: "ea-e2e-all", serviceName: "", threshold: 1000, periodHours: 1, enabled: true },
              { id: "ea-e2e-off", serviceName: "svc-alerts", threshold: 0, periodHours: 1, enabled: false },
            ],
          },
        },
      });
      expect(putRes.statusCode).toBe(201);

      await ErrorAlertsEvaluate();

      const rows = await query(
        "SELECT stateKey, stateValue FROM maintenance_state WHERE stateKey LIKE ?",
        ["error-alert-outcome-%"],
      );
      const outcomes: Record<string, Loose> = {};
      for (const row of rows) {
        outcomes[row.stateKey] = JSON.parse(row.stateValue);
      }
      // Notifications are not configured in this test context: the breach is
      // recorded but marked not notified (graceful degradation, never silent).
      expect(outcomes["error-alert-outcome-ea-e2e-svc"]).toMatchObject({
        count: 3,
        threshold: 2,
        breached: true,
        notified: false,
        error: "notifications disabled",
      });
      expect(outcomes["error-alert-outcome-ea-e2e-all"].breached).toBe(false);
      expect(
        outcomes["error-alert-outcome-ea-e2e-all"].count,
      ).toBeGreaterThanOrEqual(3);
      // Disabled rules keep no outcome.
      expect(outcomes["error-alert-outcome-ea-e2e-off"]).toBeUndefined();
      expect(rows.length).toBe(2);
    });
  });

  // =========================================================================
  // Alerting 2.0 end-to-end: every rule type, maintenance windows and history
  // =========================================================================
  describe("Alerting 2.0 evaluation end-to-end", () => {
    it("evaluates every rule type, suppresses muted rules and records history", async () => {
      const nowNs = Date.now() * 1_000_000;
      const nowMs = nowNs / 1_000_000;
      const service = "alert-multi-svc";

      // log-count: one FATAL inside the window, one INFO that must not count.
      await insertLog(service, "1.0", "FATAL", nowNs - 60_000_000_000, "f1", `alert ${service}`, "multi-log-1");
      await insertLog(service, "1.0", "INFO", nowNs - 50_000_000_000, "i1", `alert ${service}`, "multi-log-2");
      // metric-threshold: one gauge sample above the threshold.
      const metricTime = nowNs - 30_000_000_000;
      await runSql(
        'INSERT INTO metrics ("name", "serviceName", "serviceVersion", "type", "time", "attributes", "rawMetric", "keywords") VALUES (?,?,?,?,?,?,?,?)',
        [
          "cpu.usage",
          service,
          "1.0",
          "gauge",
          metricTime,
          "[]",
          JSON.stringify({
            gauge: {
              dataPoints: [{ timeUnixNano: String(metricTime), asDouble: 91.5 }],
            },
          }),
          "cpu.usage",
        ],
      );
      // trace-errors: 1 errored trace out of 2 -> 50% error rate.
      await insertTrace("multi-t1", "multi-s1", null, "alert-op", nowNs - 40_000_000_000, nowNs - 39_000_000_000, 2, service);
      await insertTrace("multi-t2", "multi-s2", null, "alert-op", nowNs - 41_000_000_000, nowNs - 40_000_000_000, 0, service);

      const putRes = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: {
            alertRules: [
              {
                id: "multi-log",
                type: "log-count",
                serviceName: service,
                threshold: 0,
                periodHours: 1,
                enabled: true,
                severity: "critical",
                severities: ["FATAL"],
              },
              {
                id: "multi-metric",
                type: "metric-threshold",
                serviceName: service,
                metricName: "cpu.usage",
                aggregation: "last",
                comparison: ">=",
                threshold: 90,
                periodHours: 1,
                enabled: true,
              },
              {
                id: "multi-trace",
                type: "trace-errors",
                serviceName: service,
                mode: "error-rate",
                threshold: 10,
                periodHours: 1,
                enabled: true,
              },
              {
                id: "multi-heartbeat",
                type: "heartbeat",
                serviceName: "alert-missing-svc",
                signalType: "logs",
                periodHours: 1,
                enabled: true,
              },
              {
                id: "multi-heartbeat-ok",
                type: "heartbeat",
                serviceName: service,
                signalType: "metrics",
                periodHours: 1,
                enabled: true,
              },
            ],
            maintenanceWindows: [
              {
                id: "multi-window",
                ruleId: "multi-metric",
                serviceName: "",
                start: new Date(nowMs - 3_600_000).toISOString(),
                end: new Date(nowMs + 3_600_000).toISOString(),
                enabled: true,
              },
            ],
          },
        },
      });
      expect(putRes.statusCode).toBe(201);

      await ErrorAlertsEvaluate();

      const events = await query(
        "SELECT * FROM alert_events WHERE ruleId LIKE ? ORDER BY eventTime ASC, id ASC",
        ["multi-%"],
      );
      const statusesOf = (ruleId: string) =>
        events
          .filter((event) => event.ruleId === ruleId)
          .map((event) => event.status)
          .sort();
      expect(statusesOf("multi-log")).toEqual(["error", "fired"]);
      expect(statusesOf("multi-metric")).toEqual(["fired", "suppressed"]);
      expect(statusesOf("multi-trace")).toEqual(["error", "fired"]);
      expect(statusesOf("multi-heartbeat")).toEqual(["error", "fired"]);
      expect(statusesOf("multi-heartbeat-ok")).toEqual([]);
      expect(events.length).toBe(8);

      const logEvent = events.find(
        (event) => event.ruleId === "multi-log" && event.status === "fired",
      );
      expect(logEvent).toMatchObject({
        ruleType: "log-count",
        serviceName: service,
        severity: "critical",
        observedValue: 1,
        thresholdValue: 0,
        signalType: "logs",
        signalPath: "/logs",
      });
      expect(logEvent.signalQuery).toBe(
        `from=3600&serviceName=${service}&severity=FATAL`,
      );

      const metricEvent = events.find(
        (event) => event.ruleId === "multi-metric" && event.status === "suppressed",
      );
      expect(metricEvent).toMatchObject({
        ruleType: "metric-threshold",
        observedValue: 91.5,
        thresholdValue: 90,
        signalType: "metrics",
        signalPath: "/metrics",
      });
      expect(metricEvent.signalQuery).toBe(
        `from=3600&serviceName=${service}&keywords=cpu.usage`,
      );

      const traceEvent = events.find(
        (event) => event.ruleId === "multi-trace" && event.status === "fired",
      );
      expect(traceEvent).toMatchObject({
        ruleType: "trace-errors",
        observedValue: 50,
        signalType: "traces",
        signalPath: "/traces",
      });
      expect(traceEvent.signalQuery).toBe(
        `from=3600&serviceName=${service}&errorsOnly=true`,
      );

      const heartbeatEvent = events.find(
        (event) => event.ruleId === "multi-heartbeat",
      );
      expect(heartbeatEvent).toMatchObject({
        ruleType: "heartbeat",
        observedValue: 0,
        signalType: "logs",
        signalPath: "/logs",
      });
      expect(events.some((event) => event.status === "notified")).toBe(false);

      const stateRows = await query(
        "SELECT ruleId, stateValue FROM alert_rule_state",
      );
      expect(stateRows.length).toBe(5);
      const states: Record<string, Loose> = {};
      for (const row of stateRows) {
        states[row.ruleId] = JSON.parse(row.stateValue);
      }
      expect(states["multi-metric"]).toMatchObject({ breached: true, suppressed: true });
      expect(states["multi-trace"]).toMatchObject({ breached: true, value: 50 });
      expect(states["multi-heartbeat"]).toMatchObject({ breached: true, value: 0 });
      expect(states["multi-heartbeat-ok"]).toMatchObject({ breached: false });

      const outcomeRows = await query(
        "SELECT stateKey, stateValue FROM maintenance_state WHERE stateKey LIKE ?",
        ["error-alert-outcome-%"],
      );
      const outcomes: Record<string, Loose> = {};
      for (const row of outcomeRows) {
        outcomes[row.stateKey] = JSON.parse(row.stateValue);
      }
      expect(Object.keys(outcomes).sort()).toEqual(
        [
          "error-alert-outcome-multi-heartbeat",
          "error-alert-outcome-multi-heartbeat-ok",
          "error-alert-outcome-multi-log",
          "error-alert-outcome-multi-metric",
          "error-alert-outcome-multi-trace",
        ].sort(),
      );
      expect(outcomes["error-alert-outcome-multi-metric"]).toMatchObject({
        count: 91.5,
        threshold: 90,
        breached: true,
      });

      const statusRes = await fastify.inject({
        method: "GET",
        url: "/api/alerts/status",
      });
      expect(statusRes.statusCode).toBe(200);
      const status = statusRes.json();
      expect(status.notificationsEnabled).toBe(false);
      expect(status.evaluations["multi-metric"]).toMatchObject({
        ruleType: "metric-threshold",
        value: 91.5,
        breached: true,
        suppressed: true,
      });
      expect(status.evaluations["multi-heartbeat-ok"].breached).toBe(false);

      const historyRes = await fastify.inject({
        method: "GET",
        url: "/api/alerts/history?ruleId=multi-metric",
      });
      expect(historyRes.statusCode).toBe(200);
      const history = historyRes.json();
      expect(history.hasMore).toBe(false);
      expect(history.events.map((event: Loose) => event.status).sort()).toEqual([
        "fired",
        "suppressed",
      ]);
      expect(
        history.events.every((event: Loose) => event.ruleId === "multi-metric"),
      ).toBe(true);

      const filteredRes = await fastify.inject({
        method: "GET",
        url: "/api/alerts/history?serviceName=alert-multi-svc&status=suppressed",
      });
      expect(filteredRes.statusCode).toBe(200);
      expect(filteredRes.json().events).toHaveLength(1);
      expect(filteredRes.json().events[0].ruleId).toBe("multi-metric");

      const pagedRes = await fastify.inject({
        method: "GET",
        url: "/api/alerts/history?ruleId=multi-metric&limit=1",
      });
      expect(pagedRes.statusCode).toBe(200);
      expect(pagedRes.json().events).toHaveLength(1);
      expect(pagedRes.json().hasMore).toBe(true);
    });

    it("normalizes date-only history filters to UTC days", async () => {
      const insertEvent = (id: string, eventTime: string) =>
        runSql(
          'INSERT INTO alert_events (id, ruleId, ruleName, ruleType, serviceName, status, severity, observedValue, thresholdValue, message, signalType, signalPath, signalQuery, eventTime, notifiedAt, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [
            id,
            "history-date-rule",
            "history date rule",
            "log-count",
            "history-date-svc",
            "fired",
            "warning",
            1,
            0,
            "fired",
            "logs",
            "/logs",
            "",
            eventTime,
            null,
            null,
          ],
        );
      await insertEvent("history-date-1", "2026-11-19T12:00:00.000Z");
      await insertEvent("history-date-2", "2026-11-20T12:00:00.000Z");

      const dayRes = await fastify.inject({
        method: "GET",
        url:
          "/api/alerts/history?ruleId=history-date-rule" +
          "&from=2026-11-19&to=2026-11-19",
      });

      expect(dayRes.statusCode).toBe(200);
      const ids = dayRes
        .json()
        .events.map((event: Loose) => event.id)
        .sort();
      expect(ids).toEqual(["history-date-1"]);
    });
  });

  // =========================================================================
  // Signal rollups (module-level, against the real tables)
  // =========================================================================
  describe("Signal rollups", () => {
    it("accumulates insert entries and tracks last seen", async () => {
      await SignalRollupsRecordSignalInsert("logs", [
        { serviceName: "rollup-svc", serviceVersion: "9.9", time: 1000 },
      ]);
      await SignalRollupsRecordSignalInsert("logs", [
        { serviceName: "rollup-svc", serviceVersion: "9.9", time: 2000 },
        { serviceName: "rollup-svc", serviceVersion: "9.9", time: 3000 },
      ]);

      const counts = await SignalRollupsGetAllCounts();
      const row = counts.find(
        (entry) =>
          entry.signalType === "logs" && entry.serviceName === "rollup-svc",
      );
      expect(row?.count).toBe(3);

      const { services, serviceVersions } =
        await SignalRollupsGetServicesAndVersions();
      expect(services).toContain("rollup-svc");
      const version = serviceVersions.find(
        (entry) => entry.serviceName === "rollup-svc",
      );
      expect(version?.serviceVersion).toBe("9.9");
      expect(version?.lastSeen).toBe(3000);
    });

    it("decrements and drops a rollup row when the count reaches zero", async () => {
      await SignalRollupsRecordSignalDeletion("logs", [
        { serviceName: "rollup-svc", serviceVersion: "9.9", count: 2 },
      ]);
      let counts = await SignalRollupsGetAllCounts();
      expect(
        counts.find(
          (entry) =>
            entry.signalType === "logs" && entry.serviceName === "rollup-svc",
        )?.count,
      ).toBe(1);

      await SignalRollupsRecordSignalDeletion("logs", [
        { serviceName: "rollup-svc", serviceVersion: "9.9", count: 1 },
      ]);
      counts = await SignalRollupsGetAllCounts();
      expect(
        counts.find(
          (entry) =>
            entry.signalType === "logs" && entry.serviceName === "rollup-svc",
        ),
      ).toBeUndefined();
    });

    it("tracks metric names with first/last seen and drops them once deleted", async () => {
      await SignalRollupsRecordMetricNamesInsert([
        { serviceName: "rollup-svc", name: "requests", type: "gauge", time: 500 },
        { serviceName: "rollup-svc", name: "requests", type: "gauge", time: 900 },
        {
          serviceName: "rollup-svc",
          name: "latency",
          type: "histogram",
          time: 700,
        },
      ]);

      let names = await SignalRollupsGetMetricNames();
      const requests = names.find((entry) => entry.name === "requests");
      expect(requests).toMatchObject({
        serviceName: "rollup-svc",
        type: "gauge",
        firstSeen: 500,
        lastSeen: 900,
      });
      expect(names.find((entry) => entry.name === "latency")).toBeDefined();

      await SignalRollupsRecordMetricNameDeletion([
        { serviceName: "rollup-svc", name: "requests", type: "gauge", count: 2 },
      ]);
      names = await SignalRollupsGetMetricNames();
      expect(names.find((entry) => entry.name === "requests")).toBeUndefined();
      expect(names.find((entry) => entry.name === "latency")).toBeDefined();
    });

    it("lists metric-only services but not their versions", async () => {
      await SignalRollupsRecordSignalInsert("metrics", [
        { serviceName: "metric-only-svc", serviceVersion: "1.0", time: 5 },
      ]);
      const { services, serviceVersions } =
        await SignalRollupsGetServicesAndVersions();
      expect(services).toContain("metric-only-svc");
      expect(
        serviceVersions.find(
          (entry) => entry.serviceName === "metric-only-svc",
        ),
      ).toBeUndefined();
    });
  });

  // =========================================================================
  // OTLP ingestion end-to-end (idempotency, partial success)
  // =========================================================================
  describe("Trace ingestion", () => {
    const traceBatch = (serviceName: string, spans: unknown[]) => ({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: serviceName } },
              { key: "service.version", value: { stringValue: "1.0" } },
            ],
          },
          scopeSpans: [{ spans }],
        },
      ],
    });

    const span = (traceId: string, spanId: string, overrides = {}) => ({
      traceId,
      spanId,
      name: "op",
      startTimeUnixNano: "1750000000000000000",
      endTimeUnixNano: "1750000000000100000",
      status: { code: 0 },
      ...overrides,
    });

    it("does not duplicate spans or rollups when a batch is replayed", async () => {
      const payload = traceBatch("replay-svc", [
        span("replay-trace", "replay-root"),
        span("replay-trace", "replay-child", { parentSpanId: "replay-root" }),
      ]);

      const first = await fastify.inject({
        method: "POST",
        url: "/v1/traces",
        payload,
      });
      const second = await fastify.inject({
        method: "POST",
        url: "/v1/traces",
        payload,
      });

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);

      const rows = await query(
        "SELECT COUNT(*) AS c FROM traces WHERE serviceName = ?",
        ["replay-svc"],
      );
      expect(Number(rows[0].c)).toBe(2);

      const counts = await SignalRollupsGetAllCounts();
      const rollup = counts.find(
        (entry) =>
          entry.signalType === "traces" && entry.serviceName === "replay-svc",
      );
      expect(rollup?.count).toBe(2);
    });

    it("stores valid spans and reports rejected ones as partial success", async () => {
      const payload = traceBatch("partial-svc", [
        span("partial-trace", "partial-root"),
        span("partial-trace", ""),
      ]);

      const res = await fastify.inject({
        method: "POST",
        url: "/v1/traces",
        payload,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().partialSuccess.rejectedSpans).toBe("1");

      const rows = await query(
        "SELECT COUNT(*) AS c FROM traces WHERE serviceName = ?",
        ["partial-svc"],
      );
      expect(Number(rows[0].c)).toBe(1);
    });

    it("normalizes oversized ids and rejects invalid times without a 500", async () => {
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/traces",
        payload: traceBatch("limits-svc", [
          span("t".repeat(60), "s".repeat(60)),
          span("bad-time-trace", "bad-time-span", {
            startTimeUnixNano: "abc",
          }),
        ]),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().partialSuccess.rejectedSpans).toBe("1");

      const rows = await query(
        "SELECT traceId, spanId FROM traces WHERE serviceName = ?",
        ["limits-svc"],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].traceId).toBe("t".repeat(50));
      expect(rows[0].spanId).toBe("s".repeat(50));
    });
  });

  // =========================================================================
  // Log ingestion end-to-end (severity normalization, hardening)
  // =========================================================================
  describe("Log ingestion severity end-to-end", () => {
    const logBatch = (serviceName: string, logRecords: unknown[]) => ({
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: serviceName } },
            ],
          },
          scopeLogs: [{ logRecords }],
        },
      ],
    });

    const logRecord = (overrides = {}) => ({
      timeUnixNano: String(Date.now() * 1_000_000 - 120_000_000_000),
      body: { stringValue: "sev-op" },
      attributes: [],
      ...overrides,
    });

    const SERVICE = "sev-ingest-svc";

    beforeAll(async () => {
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/logs",
        payload: logBatch(SERVICE, [
          logRecord({ severityText: "ERROR" }),
          logRecord({ severityText: "warn" }),
          logRecord({ severityText: undefined, severityNumber: 13 }),
          logRecord({ severityText: "INFO" }),
        ]),
      });
      expect(res.statusCode).toBe(200);
    });

    it("stores canonical uppercase severity", async () => {
      const rows = await query(
        "SELECT severity, COUNT(*) AS c FROM logs WHERE serviceName = ? GROUP BY severity ORDER BY severity",
        [SERVICE],
      );
      expect(
        rows.map((row: Loose) => [row.severity, Number(row.c)]),
      ).toEqual([
        ["ERROR", 1],
        ["INFO", 1],
        ["WARN", 2],
      ]);
    });

    it.each(["ERROR", "error", "Error"])(
      "filters ingested logs by severity=%p",
      async (filter) => {
        const res = await fastify.inject({
          method: "GET",
          url: `/api/analytics/logs?from=0&serviceName=${SERVICE}&severity=${filter}`,
        });
        expect(res.statusCode).toBe(200);
        const logs = await decodeB64Json(res.json().logs);
        expect(logs).toHaveLength(1);
        expect(logs[0].severity).toBe("ERROR");
      },
    );

    it("agrees with logs stats labels and the severity filter", async () => {
      const nowNs = Date.now() * 1_000_000;
      const fromNs = nowNs - 24 * 3_600_000_000_000;
      const all = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${fromNs}&to=${nowNs}&serviceName=${SERVICE}`,
      });
      expect(all.statusCode).toBe(200);
      expect(all.json().severityCounts).toEqual({ ERROR: 1, INFO: 1, WARN: 2 });

      const filtered = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?from=${fromNs}&to=${nowNs}&serviceName=${SERVICE}&severity=ERROR`,
      });
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json().totalCount).toBe(1);
      expect(filtered.json().severityCounts).toEqual({ ERROR: 1 });
    });

    it("counts the same ERROR rows in error alerts", async () => {
      const putRes = await fastify.inject({
        method: "PUT",
        url: "/api/settings/error-alert-rules",
        payload: {
          content: {
            alertRules: [
              {
                id: "severity-ingest-rule",
                serviceName: SERVICE,
                threshold: 0,
                periodHours: 1,
                enabled: true,
              },
            ],
          },
        },
      });
      expect(putRes.statusCode).toBe(201);

      await ErrorAlertsEvaluate();

      const rows = await query(
        "SELECT stateValue FROM maintenance_state WHERE stateKey = ?",
        ["error-alert-outcome-severity-ingest-rule"],
      );
      expect(JSON.parse(rows[0].stateValue)).toMatchObject({
        count: 1,
        breached: true,
      });
    });
  });

  describe("Log ingestion hardening", () => {
    const logBatch = (serviceName: string, logRecords: unknown[]) => ({
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: serviceName } },
            ],
          },
          scopeLogs: [{ logRecords }],
        },
      ],
    });

    it("rejects only the invalid-time record and reports partial success", async () => {
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/logs",
        payload: logBatch("hardening-svc", [
          { timeUnixNano: "abc", body: { stringValue: "bad" } },
          {
            timeUnixNano: "1750000000000000000",
            severityText: "INFO",
            body: { stringValue: "good" },
          },
        ]),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        partialSuccess: {
          rejectedLogRecords: "1",
          errorMessage: expect.any(String),
        },
      });
      const rows = await query(
        "SELECT logText FROM logs WHERE serviceName = ?",
        ["hardening-svc"],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].logText).toBe("good");
    });

    it("stores values within the column widths without a 500", async () => {
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/logs",
        payload: logBatch("hardening-limits-svc", [
          {
            timeUnixNano: "1750000000000000000",
            traceId: "t".repeat(60),
            spanId: "s".repeat(60),
            severityText: "x".repeat(60),
            body: { stringValue: "y".repeat(70_000) },
          },
        ]),
      });

      expect(res.statusCode).toBe(200);
      const rows = await query(
        "SELECT LENGTH(traceId) AS traceLen, LENGTH(spanId) AS spanLen, LENGTH(severity) AS sevLen, LENGTH(logText) AS textLen FROM logs WHERE serviceName = ?",
        ["hardening-limits-svc"],
      );
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].traceLen)).toBe(50);
      expect(Number(rows[0].spanLen)).toBe(50);
      expect(Number(rows[0].sevLen)).toBe(50);
      expect(Number(rows[0].textLen)).toBe(65_536);
    });
  });

  // =========================================================================
  // Severity backfill migration (idempotent, identical for both dialects)
  // =========================================================================
  describe("Severity backfill migration", () => {
    it("keeps the SQLite and PostgreSQL init-0013 files byte-identical", () => {
      const sqliteSql = fs.readFileSync(
        path.join(__dirname, "../sql/sqlite/init-0013.sql"),
        "utf8",
      );
      const postgresSql = fs.readFileSync(
        path.join(__dirname, "../sql/postgres/init-0013.sql"),
        "utf8",
      );
      expect(postgresSql).toBe(sqliteSql);
    });

    it("canonicalizes legacy rows and is idempotent", async () => {
      const legacyValues = [
        "error",
        " warning ",
        "Warning2",
        "CRITICAL",
        "emerg",
        "notice",
        "warn2",
        "custom",
        "x".repeat(60),
        "",
      ];
      for (let index = 0; index < legacyValues.length; index++) {
        await insertLog(
          "backfill-svc",
          "1.0",
          legacyValues[index],
          1_750_000_000_000_000_000,
          `legacy-${index}`,
          "backfill-svc",
          `bf-${String(index).padStart(2, "0")}`,
        );
      }

      const sql = fs
        .readFileSync(
          path.join(__dirname, "../sql/sqlite/init-0013.sql"),
          "utf8",
        )
        .split("\n")
        .map((line) => line.replace(/--.*$/, ""))
        .join("\n");
      const statements = sql
        .split(";")
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0);
      expect(statements.length).toBeGreaterThan(0);

      const runBackfill = async () => {
        for (const statement of statements) {
          await runSql(statement);
        }
      };
      const readSeverities = async () => {
        const rows = await query(
          'SELECT severity FROM logs WHERE "serviceName" = ? ORDER BY recordId',
          ["backfill-svc"],
        );
        return rows.map((row: Loose) => row.severity);
      };

      await runBackfill();
      const expected = legacyValues.map((value) =>
        SignalNormalizationSeverity(value),
      );
      expect(await readSeverities()).toEqual(expected);

      await runBackfill();
      expect(await readSeverities()).toEqual(expected);
    });
  });

  // =========================================================================
  // Restart: migrations re-run on an up-to-date database
  // =========================================================================
  describe("Restart with an up-to-date database", () => {
    it("does not re-apply migrations on the second boot and keeps the data", async () => {
      const logsBefore = await query("SELECT COUNT(*) AS c FROM logs", []);
      expect(Number(logsBefore[0].c)).toBeGreaterThan(0);
      const statesBefore = await query(
        "SELECT COUNT(*) AS c FROM alert_rule_state",
        [],
      );
      const eventsBefore = await query(
        "SELECT COUNT(*) AS c FROM alert_events",
        [],
      );
      expect(Number(statesBefore[0].c)).toBeGreaterThan(0);
      expect(Number(eventsBefore[0].c)).toBeGreaterThan(0);
      const versionsBefore = await query(
        "SELECT COUNT(*) AS c, MAX(CAST(value AS INTEGER)) AS v FROM metadata WHERE type = 'db_version'",
        [],
      );
      expect(Number(versionsBefore[0].v)).toBe(20);

      // Migrations are logged through the shared module logger mock.
      const migrationLogger = OTelLogger().createModuleLogger("RestartProbe");
      const migrationInfo = migrationLogger.info as unknown as jest.Mock;
      migrationInfo.mockClear();

      await DbUtilsInit(
        testSpan(),
        { DATA_DIR: dataDir, DATABASE_TYPE: "sqlite" } as unknown as Parameters<
          typeof DbUtilsInit
        >[1],
        path.join(__dirname, "../sql/sqlite"),
      );

      const logsAfter = await query("SELECT COUNT(*) AS c FROM logs", []);
      expect(Number(logsAfter[0].c)).toBe(Number(logsBefore[0].c));
      const statesAfter = await query(
        "SELECT COUNT(*) AS c FROM alert_rule_state",
        [],
      );
      const eventsAfter = await query(
        "SELECT COUNT(*) AS c FROM alert_events",
        [],
      );
      // Alert state and history survive a restart untouched.
      expect(Number(statesAfter[0].c)).toBe(Number(statesBefore[0].c));
      expect(Number(eventsAfter[0].c)).toBe(Number(eventsBefore[0].c));
      const versionsAfter = await query(
        "SELECT COUNT(*) AS c, MAX(CAST(value AS INTEGER)) AS v FROM metadata WHERE type = 'db_version'",
        [],
      );
      // Neither the version rows nor their maximum changed: no init file was
      // re-executed on an up-to-date database.
      expect(Number(versionsAfter[0].c)).toBe(Number(versionsBefore[0].c));
      expect(Number(versionsAfter[0].v)).toBe(20);
      const migrationInfoCalls = migrationInfo.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .filter((message) => message.includes("Loading init file"));
      expect(migrationInfoCalls).toEqual([]);
    });
  });

  // =========================================================================
  // Signal rollup reconciliation (M4)
  // =========================================================================
  describe("Signal rollup reconciliation", () => {
    // Last on purpose: it recounts every rollup from the raw tables, which is
    // exactly what earlier blocks have drifted on purpose (raw inserts).
    it("repairs drift, then reports consistency on the next run", async () => {
      const reconTime = 2_100_000_000_000_000_000;
      await insertTrace(
        "recon-trace",
        "recon-root",
        null,
        "recon-op",
        reconTime,
        reconTime + 1_000_000_000,
        0,
        "recon-svc",
      );
      await runSql(
        'INSERT INTO signal_service_counts ("signalType", "serviceName", "serviceVersion", "count", "firstSeen", "lastSeen") VALUES (?,?,?,?,?,?) ON CONFLICT ("signalType", "serviceName", "serviceVersion") DO UPDATE SET "count" = excluded."count"',
        ["traces", "recon-svc", "1.0", 5, reconTime, reconTime],
      );

      const first = await SignalRollupsReconcile(testSpan());
      expect(first.repaired).toBe(true);
      expect(first.serviceRowsDrift).toBeGreaterThan(0);
      expect(first.metricNameRowsDrift).toBeGreaterThanOrEqual(0);

      const counts = await SignalRollupsGetAllCounts();
      expect(
        counts.find(
          (row) =>
            row.signalType === "traces" && row.serviceName === "recon-svc",
        )?.count,
      ).toBe(1);

      const second = await SignalRollupsReconcile(testSpan());
      expect(second).toEqual({
        serviceRowsDrift: 0,
        metricNameRowsDrift: 0,
        repaired: false,
      });
    });

    it("reconciles counts only and ignores firstSeen/lastSeen drift", async () => {
      await runSql(
        'UPDATE signal_service_counts SET "firstSeen" = ?, "lastSeen" = ? WHERE "signalType" = ? AND "serviceName" = ? AND "serviceVersion" = ?',
        [1, 1, "traces", "recon-svc", "1.0"],
      );
      const result = await SignalRollupsReconcile(testSpan());
      expect(result).toEqual({
        serviceRowsDrift: 0,
        metricNameRowsDrift: 0,
        repaired: false,
      });
    });
  });

  // =========================================================================
  // LLM recommendation statistics (M7): bounded sampling, safe status parsing
  // =========================================================================
  describe("Recommendation statistics", () => {
    const recService = "rec-stats-svc";
    const recStart = 2_200_000_000_000_000_000;
    const hourNs = 3_600_000_000_000;
    const recEnd = recStart + hourNs;

    const statusAttribute = (value: Record<string, unknown>): string =>
      JSON.stringify([
        { key: "http.status_code", value: { ...value } },
      ]);

    beforeAll(async () => {
      await RecommendationInit(testSpan(), {
        DATA_DIR: dataDir,
        LLM_API_KEY: "",
        LLM_RECOMMENDATION_SAMPLE_CAP: 1,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      await insertTrace(
        "rec-tr-1",
        "rec-root-1",
        null,
        "GET /orders",
        recStart,
        recStart + 100_000_000,
        0,
        recService,
        "1.0",
        "",
        statusAttribute({ intValue: 200 }),
      );
      await insertTrace(
        "rec-tr-2",
        "rec-root-2",
        null,
        "GET /orders",
        recStart + 10_000_000,
        recStart + 150_000_000,
        0,
        recService,
        "1.0",
        "",
        statusAttribute({ stringValue: "503" }),
      );
      // Non-numeric status attribute: skipped, never fatal.
      await insertTrace(
        "rec-tr-3",
        "rec-root-3",
        null,
        "GET /orders",
        recStart + 20_000_000,
        recStart + 250_000_000,
        0,
        recService,
        "1.0",
        "",
        statusAttribute({ stringValue: "abc" }),
      );
      // Root without any http.status_code attribute: filtered out by the
      // attribute prefilter before JSON parsing.
      await insertTrace(
        "rec-tr-4",
        "rec-root-4",
        null,
        "GET /orders",
        recStart + 30_000_000,
        recStart + 350_000_000,
        0,
        recService,
        "1.0",
        "",
        JSON.stringify([{ key: "other", value: { stringValue: "x" } }]),
      );
    });

    it("builds the HTTP breakdown from int and string values, skipping invalid codes", async () => {
      const stats = await RecommendationCollectStats(
        testSpan(),
        recStart,
        recEnd,
        1,
      );

      const breakdown = stats.traces.httpStatusBreakdown.filter(
        (entry) => entry.serviceName === recService,
      );
      expect(
        breakdown
          .map((entry) => [entry.statusRange, entry.count])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual([
        ["2xx", 1],
        ["5xx", 1],
      ]);

      const top = stats.traces.topByCount.find(
        (entry) => entry.name === "GET /orders",
      );
      expect(top?.count).toBe(4);
      expect(top?.errorCount).toBe(0);
      // The service travels with each top entry so the web UI can link back
      // to the matching traces.
      expect(top?.serviceName).toBe(recService);
      expect(stats.services).toContain(recService);
    });

    it("produces identical percentiles for identical data", async () => {
      const first = await RecommendationCollectStats(
        testSpan(),
        recStart,
        recEnd,
        1,
      );
      const second = await RecommendationCollectStats(
        testSpan(),
        recStart,
        recEnd,
        1,
      );

      const firstTop = first.traces.topByCount.find(
        (entry) => entry.name === "GET /orders",
      );
      const secondTop = second.traces.topByCount.find(
        (entry) => entry.name === "GET /orders",
      );
      expect(firstTop).toBeDefined();
      expect(secondTop).toEqual(firstTop);
      expect(secondTop?.p50DurationMs).toBe(firstTop?.p50DurationMs);
      expect(secondTop?.p95DurationMs).toBe(firstTop?.p95DurationMs);
      expect(secondTop?.p99DurationMs).toBe(firstTop?.p99DurationMs);
    });

    it("counts FATAL as error logs and root spans only for trace totals", async () => {
      const extraStart = recStart + 10 * hourNs;
      const extraEnd = extraStart + hourNs;
      const rootAttributes = JSON.stringify([
        { key: "http.status_code", value: { intValue: 500 } },
      ]);
      // Two root spans: one OK, one ERROR.
      await insertTrace(
        "rec-extra-1",
        "rec-extra-root-1",
        null,
        "GET /extra",
        extraStart + 1_000_000,
        extraStart + 101_000_000,
        0,
        recService,
        "1.0",
        "",
        rootAttributes,
      );
      await insertTrace(
        "rec-extra-2",
        "rec-extra-root-2",
        null,
        "GET /extra",
        extraStart + 2_000_000,
        extraStart + 302_000_000,
        2,
        recService,
        "1.0",
        "",
        rootAttributes,
      );
      // Child spans must never inflate trace totals, rankings or services.
      await insertTrace(
        "rec-extra-2",
        "rec-extra-child-1",
        "rec-extra-root-2",
        "child-op",
        extraStart + 10_000_000,
        extraStart + 20_000_000,
        2,
        recService,
        "1.0",
      );
      await insertTrace(
        "rec-extra-3",
        "rec-extra-child-2",
        "rec-extra-root-3",
        "orphan-child",
        extraStart + 30_000_000,
        extraStart + 40_000_000,
        2,
        "ghost-child-svc",
        "1.0",
      );

      await insertLog(
        "rec-logs-svc",
        "1.0",
        "WARN",
        extraStart + 1_000_000,
        "warn message",
        "rec-logs-svc 1.0 warn message",
        "rec-log-warn",
      );
      await insertLog(
        "rec-logs-svc",
        "1.0",
        "ERROR",
        extraStart + 2_000_000,
        "error message",
        "rec-logs-svc 1.0 error message",
        "rec-log-error",
      );
      await insertLog(
        "rec-logs-svc",
        "1.0",
        "FATAL",
        extraStart + 3_000_000,
        "fatal message",
        "rec-logs-svc 1.0 fatal message",
        "rec-log-fatal",
      );

      const stats = await RecommendationCollectStats(
        testSpan(),
        extraStart,
        extraEnd,
        1,
      );

      expect(stats.logs.total).toBe(3);
      expect(stats.logs.errors).toBe(2);
      const logSvc = stats.logs.perService.find(
        (entry) => entry.serviceName === "rec-logs-svc",
      );
      expect(logSvc?.errors).toBe(2);
      expect(
        stats.logs.topErrorMessages.map((entry) => entry.message).sort(),
      ).toEqual(["error message", "fatal message"]);

      expect(stats.traces.total).toBe(2);
      expect(stats.traces.errorCount).toBe(1);
      const traceSvc = stats.traces.perService.find(
        (entry) => entry.serviceName === recService,
      );
      expect(traceSvc).toEqual({
        serviceName: recService,
        count: 2,
        errorCount: 1,
      });
      expect(
        stats.traces.perService.find(
          (entry) => entry.serviceName === "ghost-child-svc",
        ),
      ).toBeUndefined();
      const top = stats.traces.topByCount.find(
        (entry) => entry.name === "GET /extra",
      );
      expect(top?.count).toBe(2);
      expect(top?.errorCount).toBe(1);
      expect(
        stats.traces.topByCount.find((entry) => entry.name === "child-op"),
      ).toBeUndefined();
      expect(stats.services).not.toContain("ghost-child-svc");
    });
  });

  // =========================================================================
  // Analytics input validation (M8, real SQLite routes)
  // =========================================================================
  describe("Analytics input validation (M8)", () => {
    const validationService = "validation-svc";
    const validationTime = Date.now() * 1_000_000;

    beforeAll(async () => {
      await insertLog(
        validationService,
        "1.0",
        "INFO",
        validationTime,
        "valid-log",
        `${validationService}:1.0 ${validationService} 1.0 valid-log`,
        "val-rec-1",
      );
      await insertTrace(
        "val-trace",
        "val-root",
        null,
        "val-op",
        validationTime,
        validationTime + 1_000_000,
        0,
        validationService,
        "1.0",
        `${validationService}:1.0 val-op`,
      );
      await DbUtilsNoTelemetryBatchInsert(
        'INTO metrics ("name", "serviceName", "serviceVersion", "type", "time", "attributes", "rawMetric", "keywords")',
        8,
        [
          [
            "validation-metric",
            validationService,
            "1.0",
            "gauge",
            validationTime,
            "[]",
            JSON.stringify({ name: "validation-metric" }),
            `${validationService}:1.0 validation-metric`,
          ],
        ],
      );
    });

    it("rejects invalid from/to on every analytics route without changing the DB", async () => {
      const urls = [
        "/api/analytics/logs?from=abc",
        "/api/analytics/logs/export?from=abc",
        "/api/analytics/traces?from=abc",
        "/api/analytics/traces/export?from=abc",
        "/api/analytics/metrics?from=abc",
        "/api/analytics/metrics/names?from=abc",
        "/api/analytics/traces/stats?from=abc",
        "/api/analytics/traces/summary?to=12x",
        "/api/analytics/logs/stats?from=abc",
      ];
      for (const url of urls) {
        const res = await fastify.inject({ method: "GET", url });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: "Invalid from/to" });
      }
      const repeated = await fastify.inject({
        method: "GET",
        url: "/api/analytics/logs?from=1&from=2",
      });
      expect(repeated.statusCode).toBe(400);
      expect(repeated.json()).toEqual({ error: "Invalid from/to" });

      const counts = await query(
        'SELECT (SELECT COUNT(*) FROM logs WHERE "serviceName" = ?) AS logs, (SELECT COUNT(*) FROM traces WHERE "serviceName" = ?) AS traces, (SELECT COUNT(*) FROM metrics WHERE "serviceName" = ?) AS metrics',
        [validationService, validationService, validationService],
      );
      expect(counts[0]).toEqual({ logs: 1, traces: 1, metrics: 1 });
    });

    it("rejects invalid cursor and offset parameters", async () => {
      const cases: [string, string][] = [
        ["/api/analytics/logs?afterTime=abc", "Invalid afterTime"],
        ["/api/analytics/logs?before=abc", "Invalid before"],
        ["/api/analytics/logs?offset=abc", "Invalid offset"],
        ["/api/analytics/traces?afterTime=abc", "Invalid afterTime"],
        ["/api/analytics/traces?before=abc", "Invalid before"],
        ["/api/analytics/traces?offset=-1", "Invalid offset"],
        ["/api/analytics/metrics?afterTime=abc", "Invalid afterTime"],
        ["/api/analytics/metrics?beforeTime=abc", "Invalid beforeTime"],
      ];
      for (const [url, error] of cases) {
        const res = await fastify.inject({ method: "GET", url });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error });
      }
    });

    it("still serves valid numeric from/to values", async () => {
      const from = validationTime - 1_000_000;
      const to = validationTime + 1_000_000;
      const query = `from=${from}&to=${to}&serviceName=${validationService}`;

      const logs = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs?${query}`,
      });
      expect(logs.statusCode).toBe(200);
      const logRows = await decodeB64Json(logs.json().logs);
      expect(logRows.map((row: Loose) => row.recordId)).toContain("val-rec-1");

      const traces = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?${query}`,
      });
      expect(traces.statusCode).toBe(200);
      const traceRows = await decodeB64Json(traces.json().traces);
      expect(traceRows.map((row: Loose) => row.traceId)).toContain(
        "val-trace",
      );

      const metrics = await fastify.inject({
        method: "GET",
        url: `/api/analytics/metrics?${query}`,
      });
      expect(metrics.statusCode).toBe(200);
      const metricRows = await decodeB64Json(metrics.json().metrics);
      expect(metricRows.map((row: Loose) => row.name)).toContain(
        "validation-metric",
      );

      const logsStats = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/stats?${query}`,
      });
      expect(logsStats.statusCode).toBe(200);
      expect(logsStats.json().totalCount).toBeGreaterThanOrEqual(1);

      for (const endpoint of ["stats", "summary"]) {
        const res = await fastify.inject({
          method: "GET",
          url: `/api/analytics/traces/${endpoint}?${query}`,
        });
        expect(res.statusCode).toBe(200);
        const groups = await decodeB64Json(res.json().groups);
        expect(groups.map((group: Loose) => group.name)).toContain("val-op");
      }

      const names = await fastify.inject({
        method: "GET",
        url: `/api/analytics/metrics/names?from=${from}&to=${to}`,
      });
      expect(names.statusCode).toBe(200);

      const logsExport = await fastify.inject({
        method: "GET",
        url: `/api/analytics/logs/export?format=jsonl&${query}`,
      });
      expect(logsExport.statusCode).toBe(200);
      expect(logsExport.body).toContain("valid-log");

      const tracesExport = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/export?format=jsonl&${query}`,
      });
      expect(tracesExport.statusCode).toBe(200);
      expect(tracesExport.body).toContain("val-trace");
    });
  });

  // =========================================================================
  // Analytics detail endpoints: bounded, deterministic pagination (L12)
  // =========================================================================
  describe("Analytics detail endpoints (L12)", () => {
    const detailBase = 1_700_000_000_000_000_000;

    beforeAll(async () => {
      const spanRows = [];
      for (let i = 1; i <= 1005; i++) {
        const suffix = String(i).padStart(4, "0");
        spanRows.push([
          "detail-trace",
          `detail-span-${suffix}`,
          null,
          `detail-op-${suffix}`,
          "detail-svc",
          "1.0",
          detailBase + i * 1000,
          detailBase + i * 1000 + 500,
          0,
          "[]",
          "{}",
          "",
        ]);
      }
      await DbUtilsNoTelemetryBatchInsert(
        'INTO traces ("traceId", "spanId", "parentSpanId", "name", "serviceName", "serviceVersion", "startTime", "endTime", "statusCode", "attributes", "rawSpan", "keywords")',
        12,
        spanRows,
      );

      const logRows = [];
      for (let i = 1; i <= 1005; i++) {
        const suffix = String(i).padStart(4, "0");
        logRows.push([
          "detail-svc",
          "1.0",
          "INFO",
          detailBase + i * 1000,
          `detail-log-${suffix}`,
          "[]",
          "",
          "detail-trace",
          `detail-span-${suffix}`,
          `detail-rec-${suffix}`,
        ]);
      }
      await DbUtilsNoTelemetryBatchInsert(
        'INTO logs ("serviceName", "serviceVersion", "severity", "time", "logText", "attributes", "keywords", "traceId", "spanId", "recordId")',
        10,
        logRows,
      );
    });

    it("caps /spans at 1000 rows by default, reports hasMore and paginates in order", async () => {
      const first = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/detail-trace/spans",
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().spans).toHaveLength(1000);
      expect(first.json().hasMore).toBe(true);
      expect(first.json().spans[0].spanId).toBe("detail-span-0001");
      expect(first.json().spans[999].spanId).toBe("detail-span-1000");

      const second = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/detail-trace/spans?offset=1000&limit=1000",
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().spans).toHaveLength(5);
      expect(second.json().hasMore).toBe(false);
      expect(second.json().spans[0].spanId).toBe("detail-span-1001");
      expect(second.json().spans[4].spanId).toBe("detail-span-1005");

      const middle = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/detail-trace/spans?limit=10&offset=5",
      });
      expect(middle.statusCode).toBe(200);
      expect(middle.json().spans).toHaveLength(10);
      expect(middle.json().hasMore).toBe(true);
      expect(middle.json().spans[0].spanId).toBe("detail-span-0006");
      expect(middle.json().spans[9].spanId).toBe("detail-span-0015");
    });

    it("caps /logs at 1000 rows by default with deterministic ordering", async () => {
      const first = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/detail-trace/logs",
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().logs).toHaveLength(1000);
      expect(first.json().hasMore).toBe(true);
      expect(first.json().logs[0].recordId).toBe("detail-rec-0001");
      expect(first.json().logs[999].recordId).toBe("detail-rec-1000");

      const second = await fastify.inject({
        method: "GET",
        url: "/api/analytics/traces/detail-trace/logs?offset=1000&limit=1000",
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().logs).toHaveLength(5);
      expect(second.json().hasMore).toBe(false);
      expect(second.json().logs[0].recordId).toBe("detail-rec-1001");
      expect(second.json().logs[4].recordId).toBe("detail-rec-1005");
    });

    it("rejects invalid limit/offset on real detail routes", async () => {
      for (const [qs, error] of [
        ["limit=abc", "Invalid limit"],
        ["offset=abc", "Invalid offset"],
      ]) {
        const res = await fastify.inject({
          method: "GET",
          url: `/api/analytics/traces/detail-trace/logs?${qs}`,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error });
      }
    });
  });

  // =========================================================================
  // Metrics ingestion time normalization (M9, real SQLite end-to-end)
  // =========================================================================
  describe("Metrics ingestion time normalization (M9)", () => {
    const m9Service = "m9-svc";

    it("stores normalized/fallback times, serves them and includes them in rollups", async () => {
      const payload = {
        resourceMetrics: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: m9Service } },
                { key: "service.version", value: { stringValue: "1.0" } },
              ],
            },
            scopeMetrics: [
              {
                scope: {},
                metrics: [
                  {
                    name: "m9-valid",
                    gauge: {
                      dataPoints: [
                        { timeUnixNano: "1700000000000000000" },
                      ],
                    },
                  },
                  {
                    name: "m9-bad",
                    gauge: { dataPoints: [{ timeUnixNano: "abc" }] },
                  },
                  {
                    name: "m9-huge",
                    gauge: {
                      dataPoints: [
                        { timeUnixNano: "9000000000000000001" },
                      ],
                    },
                  },
                  {
                    name: "m9-float",
                    gauge: { dataPoints: [{ timeUnixNano: "1.5" }] },
                  },
                ],
              },
            ],
          },
        ],
      };

      const before = Date.now() * 1_000_000;
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/metrics",
        payload,
      });
      const after = Date.now() * 1_000_000;
      expect(res.statusCode).toBe(200);

      const rows = await query(
        'SELECT "name", "time", typeof("time") AS "timeType", "rawMetric" FROM metrics WHERE "serviceName" = ? ORDER BY "name"',
        [m9Service],
      );
      expect(rows.map((row: Loose) => row.name)).toEqual([
        "m9-bad",
        "m9-float",
        "m9-huge",
        "m9-valid",
      ]);
      const storedTimes: Record<string, number> = {};
      for (const row of rows) {
        expect(row.timeType).toBe("integer");
        const value = Number(row.time);
        expect(Number.isFinite(value)).toBe(true);
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThan(0);
        expect(value).toBeLessThanOrEqual(9e18);
        storedTimes[row.name] = value;
      }
      expect(storedTimes["m9-valid"]).toBe(1700000000000000000);
      for (const name of ["m9-bad", "m9-float", "m9-huge"]) {
        expect(storedTimes[name]).toBeGreaterThanOrEqual(before);
        expect(storedTimes[name]).toBeLessThanOrEqual(after);
      }
      const badRow = rows.find((row: Loose) => row.name === "m9-bad");
      expect(
        JSON.parse(badRow.rawMetric).gauge.dataPoints[0].timeUnixNano,
      ).toBe("abc");

      const analytics = await fastify.inject({
        method: "GET",
        url: `/api/analytics/metrics?serviceName=${m9Service}&from=0&to=9000000000000000000`,
      });
      expect(analytics.statusCode).toBe(200);
      const metrics = await decodeB64Json(analytics.json().metrics);
      expect(metrics).toHaveLength(4);
      for (const metric of metrics) {
        expect(metric.time).toBe(storedTimes[metric.name]);
      }

      const counts = await SignalRollupsGetAllCounts();
      expect(
        counts.find(
          (entry) =>
            entry.signalType === "metrics" &&
            entry.serviceName === m9Service &&
            entry.serviceVersion === "1.0",
        )?.count,
      ).toBe(4);

      const names = (await SignalRollupsGetMetricNames()).filter(
        (entry) => entry.serviceName === m9Service,
      );
      expect(names).toHaveLength(4);
      for (const entry of names) {
        expect(Number.isInteger(entry.firstSeen)).toBe(true);
        expect(Number.isInteger(entry.lastSeen)).toBe(true);
        expect(entry.firstSeen).toBeGreaterThan(0);
        expect(entry.lastSeen).toBeLessThanOrEqual(9e18);
        expect(entry.firstSeen).toBe(storedTimes[entry.name]);
        expect(entry.lastSeen).toBe(storedTimes[entry.name]);
      }
      expect(
        names.find((entry) => entry.name === "m9-valid")?.firstSeen,
      ).toBe(1700000000000000000);
    });
  });

  // =========================================================================
  // Canonical roots for multi-root traces (M14/H2, real SQLite)
  // =========================================================================
  describe("Canonical roots for multi-root traces (M14)", () => {
    const MINUTE_NS = 60_000_000_000;
    const mrEnd =
      Math.floor((Date.now() * 1_000_000) / MINUTE_NS) * MINUTE_NS -
      5 * 3_600_000_000_000;
    const mrStart = mrEnd - 60 * MINUTE_NS;
    const sec = (offset: number) => mrStart + offset * 1_000_000_000;

    beforeAll(async () => {
      await AnalyticsStatsInit(testSpan(), {
        ANALYTICS_STATS_CACHE_TTL_SECONDS: 0,
        ANALYTICS_STATS_CACHE_MAX_ENTRIES: 100,
        ANALYTICS_STATS_SAMPLE_CAP: 20000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      // mr-1: two roots in different services plus an error child.
      await insertTrace(
        "mr-1",
        "mr-1-root-a",
        null,
        "mr-op-early",
        sec(10),
        sec(20),
        0,
        "mr-svc-a",
        "1.0",
      );
      await insertTrace(
        "mr-1",
        "mr-1-root-b",
        null,
        "mr-op-late",
        sec(15),
        sec(45),
        2,
        "mr-svc-b",
        "2.0",
      );
      await insertTrace(
        "mr-1",
        "mr-1-child",
        "mr-1-root-a",
        "mr-child",
        sec(16),
        sec(18),
        2,
        "mr-svc-a",
        "1.0",
      );

      // mr-2: two roots with identical startTime; smaller spanId wins.
      await insertTrace(
        "mr-2",
        "mr-2-root-b",
        null,
        "mr-op-tie-late",
        sec(30),
        sec(37),
        0,
        "mr-svc-b",
        "2.0",
      );
      await insertTrace(
        "mr-2",
        "mr-2-root-a",
        null,
        "mr-op-tie-early",
        sec(30),
        sec(35),
        0,
        "mr-svc-a",
        "1.0",
      );

      // mr-3: filters can match only the second root and pick it.
      await insertTrace(
        "mr-3",
        "mr-3-root-a",
        null,
        "mr-op-filter-first",
        sec(40),
        sec(50),
        0,
        "mr-svc-a",
        "1.0",
      );
      await insertTrace(
        "mr-3",
        "mr-3-root-b",
        null,
        "mr-op-filter-second",
        sec(45),
        sec(55),
        0,
        "mr-svc-b",
        "2.0",
      );
      await insertTrace(
        "mr-3",
        "mr-3-child",
        "mr-3-root-b",
        "mr-child",
        sec(46),
        sec(48),
        2,
        "mr-svc-b",
        "2.0",
      );
    });

    it("lists each multi-root trace once with fields from the canonical root", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?from=${mrStart}&to=${mrEnd}&serviceName=mr-svc-a`,
      });
      expect(res.statusCode).toBe(200);
      const traces = await decodeB64Json(res.json().traces);
      expect(traces.map((trace: Loose) => trace.traceId).sort()).toEqual([
        "mr-1",
        "mr-2",
        "mr-3",
      ]);
      const mr1 = traces.find((trace: Loose) => trace.traceId === "mr-1");
      expect(mr1).toMatchObject({
        name: "mr-op-early",
        serviceName: "mr-svc-a",
        serviceVersion: "1.0",
        spanCount: 3,
        nbErrors: 2,
      });
      const mr2 = traces.find((trace: Loose) => trace.traceId === "mr-2");
      expect(mr2).toMatchObject({
        name: "mr-op-tie-early",
        serviceName: "mr-svc-a",
        serviceVersion: "1.0",
        spanCount: 2,
        nbErrors: 0,
      });
    });

    it("exports each multi-root trace once", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/export?format=jsonl&from=${mrStart}&to=${mrEnd}&serviceName=mr-svc-a`,
      });
      expect(res.statusCode).toBe(200);
      const lines = res.body
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines.map((line: Loose) => line.traceId).sort()).toEqual([
        "mr-1",
        "mr-2",
        "mr-3",
      ]);
      const mr1 = lines.find((line: Loose) => line.traceId === "mr-1");
      expect(mr1).toMatchObject({
        name: "mr-op-early",
        serviceName: "mr-svc-a",
        spanCount: 3,
        nbErrors: 2,
      });
    });

    it("counts a multi-root trace once in /traces/stats and samples it once", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?from=${mrStart}&to=${mrEnd}&serviceName=mr-svc-a`,
      });
      expect(res.statusCode).toBe(200);
      const groups = await decodeB64Json(res.json().groups);
      expect(groups).toHaveLength(3);
      const mr1 = groups.find(
        (group: Loose) => group.name === "mr-op-early",
      );
      expect(mr1).toMatchObject({
        serviceName: "mr-svc-a",
        serviceVersion: "1.0",
        traceCount: 1,
        avgSpanCount: 3,
        nbErrors: 2,
        avgDuration: 35_000_000_000,
        p90: 35_000_000_000,
        p95: 35_000_000_000,
      });
      const mr2 = groups.find(
        (group: Loose) => group.name === "mr-op-tie-early",
      );
      expect(mr2).toMatchObject({
        traceCount: 1,
        avgSpanCount: 2,
        nbErrors: 0,
        avgDuration: 7_000_000_000,
      });
      expect(
        groups.find((group: Loose) => group.name === "mr-op-late"),
      ).toBeUndefined();
      expect(
        groups.find((group: Loose) => group.name === "mr-op-tie-late"),
      ).toBeUndefined();
    });

    it("counts a multi-root trace once in /traces/summary with root-span fields", async () => {
      const res = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/summary?from=${mrStart}&to=${mrEnd}&serviceName=mr-svc-a`,
      });
      expect(res.statusCode).toBe(200);
      const groups = await decodeB64Json(res.json().groups);
      expect(groups).toHaveLength(3);
      const mr1 = groups.find(
        (group: Loose) => group.name === "mr-op-early",
      );
      expect(mr1).toMatchObject({
        serviceName: "mr-svc-a",
        traceCount: 1,
        nbErrors: 0,
        avgDuration: 10_000_000_000,
        p90: 10_000_000_000,
        p95: 10_000_000_000,
      });
      expect(mr1).not.toHaveProperty("avgSpanCount");
      const mr2 = groups.find(
        (group: Loose) => group.name === "mr-op-tie-early",
      );
      expect(mr2).toMatchObject({
        traceCount: 1,
        avgDuration: 5_000_000_000,
      });
      expect(
        groups.find((group: Loose) => group.name === "mr-op-late"),
      ).toBeUndefined();
      expect(
        groups.find((group: Loose) => group.name === "mr-op-tie-late"),
      ).toBeUndefined();
    });

    it("picks the matched root when filters match only the second root", async () => {
      const filterQuery = `from=${mrStart}&to=${mrEnd}&serviceName=mr-svc-b&name=mr-op-filter-second`;

      const list = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces?${filterQuery}`,
      });
      expect(list.statusCode).toBe(200);
      const traces = await decodeB64Json(list.json().traces);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        traceId: "mr-3",
        name: "mr-op-filter-second",
        serviceName: "mr-svc-b",
        serviceVersion: "2.0",
        spanCount: 3,
        nbErrors: 1,
      });

      const stats = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/stats?${filterQuery}`,
      });
      expect(stats.statusCode).toBe(200);
      const statGroups = await decodeB64Json(stats.json().groups);
      expect(statGroups).toHaveLength(1);
      expect(statGroups[0]).toMatchObject({
        name: "mr-op-filter-second",
        serviceName: "mr-svc-b",
        serviceVersion: "2.0",
        traceCount: 1,
        avgSpanCount: 3,
        nbErrors: 1,
        avgDuration: 15_000_000_000,
        p90: 15_000_000_000,
        p95: 15_000_000_000,
      });

      const summary = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/summary?${filterQuery}`,
      });
      expect(summary.statusCode).toBe(200);
      const summaryGroups = await decodeB64Json(summary.json().groups);
      expect(summaryGroups).toHaveLength(1);
      expect(summaryGroups[0]).toMatchObject({
        name: "mr-op-filter-second",
        serviceName: "mr-svc-b",
        traceCount: 1,
        nbErrors: 0,
        avgDuration: 10_000_000_000,
      });

      const exported = await fastify.inject({
        method: "GET",
        url: `/api/analytics/traces/export?format=jsonl&${filterQuery}`,
      });
      expect(exported.statusCode).toBe(200);
      const exportLines = exported.body
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(exportLines).toHaveLength(1);
      expect(exportLines[0]).toMatchObject({
        traceId: "mr-3",
        name: "mr-op-filter-second",
        serviceName: "mr-svc-b",
      });
    });
  });
});
