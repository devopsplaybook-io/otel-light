import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

jest.mock("./OTelContext", () => {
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
import {
  SignalRollupsRecordMetricNameDeletion,
  SignalRollupsRecordSignalDeletion,
} from "./SignalRollups";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const testSpan = (): Loose => OTelTracer().startSpan("test");

const runSql = async (sql: string, params: unknown[] = []): Promise<number> =>
  DbUtilsExecSQL(testSpan(), sql, params);

const query = async (sql: string, params: unknown[] = []): Promise<Loose[]> =>
  DbUtilsQuerySQL(testSpan(), sql, params);

const insertServiceCount = (
  signalType: string,
  serviceName: string,
  serviceVersion: string,
  count: number,
) =>
  runSql(
    'INSERT INTO signal_service_counts ("signalType", "serviceName", "serviceVersion", "count", "firstSeen", "lastSeen") VALUES (?,?,?,?,?,?)',
    [signalType, serviceName, serviceVersion, count, 1, 1],
  );

const insertMetricName = (
  serviceName: string,
  name: string,
  type: string,
  count: number,
) =>
  runSql(
    'INSERT INTO signal_metric_names ("serviceName", "name", "type", "count", "firstSeen", "lastSeen") VALUES (?,?,?,?,?,?)',
    [serviceName, name, type, count, 1, 1],
  );

describe("Signal rollup batched deletion (real sqlite)", () => {
  let dataDir: string;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "otel-light-rollups-"));
    DbUtilsSetOTel(OTelTracer(), OTelLogger());
    DbUtilsNoTelemetrySetLogger(OTelLogger());
    await DbUtilsInit(
      testSpan(),
      { DATA_DIR: dataDir, DATABASE_TYPE: "sqlite" } as unknown as Parameters<
        typeof DbUtilsInit
      >[1],
      path.join(__dirname, "../sql/sqlite"),
    );
  });

  afterAll(async () => {
    await fs.remove(dataDir);
  });

  beforeEach(async () => {
    await runSql("DELETE FROM signal_service_counts");
    await runSql("DELETE FROM signal_metric_names");
  });

  it("decrements multiple service groups across signal types and deletes <= 0", async () => {
    await insertServiceCount("logs", "bd-svc-a", "1.0", 5);
    await insertServiceCount("logs", "bd-svc-a", "2.0", 3);
    await insertServiceCount("traces", "bd-svc-a", "1.0", 4);
    await insertServiceCount("metrics", "bd-svc-a", "1.0", 2);

    await SignalRollupsRecordSignalDeletion("logs", [
      { serviceName: "bd-svc-a", serviceVersion: "1.0", count: 2 },
      { serviceName: "bd-svc-a", serviceVersion: "2.0", count: 4 },
    ]);
    await SignalRollupsRecordSignalDeletion("traces", [
      { serviceName: "bd-svc-a", serviceVersion: "1.0", count: 4 },
    ]);
    await SignalRollupsRecordSignalDeletion("metrics", [
      { serviceName: "bd-svc-a", serviceVersion: "1.0", count: 1 },
    ]);

    const rows = await query(
      'SELECT "signalType", "serviceName", "serviceVersion", "count" FROM signal_service_counts ORDER BY "signalType", "serviceVersion"',
    );
    expect(rows).toEqual([
      { signalType: "logs", serviceName: "bd-svc-a", serviceVersion: "1.0", count: 3 },
      { signalType: "metrics", serviceName: "bd-svc-a", serviceVersion: "1.0", count: 1 },
    ]);
  });

  it("decrements multiple metric names and deletes <= 0", async () => {
    await insertMetricName("bd-svc-a", "requests", "gauge", 5);
    await insertMetricName("bd-svc-a", "requests", "summary", 4);
    await insertMetricName("bd-svc-a", "latency", "histogram", 2);

    await SignalRollupsRecordMetricNameDeletion([
      { serviceName: "bd-svc-a", name: "requests", type: "gauge", count: 5 },
      { serviceName: "bd-svc-a", name: "latency", type: "histogram", count: 1 },
    ]);

    const rows = await query(
      'SELECT "serviceName", "name", "type", "count" FROM signal_metric_names ORDER BY "name", "type"',
    );
    expect(rows).toEqual([
      { serviceName: "bd-svc-a", name: "latency", type: "histogram", count: 1 },
      { serviceName: "bd-svc-a", name: "requests", type: "summary", count: 4 },
    ]);
  });

  it("sums duplicate-key groups before subtracting", async () => {
    await insertServiceCount("logs", "bd-dup-svc", "1.0", 10);
    await insertMetricName("bd-dup-svc", "dup-metric", "gauge", 10);

    await SignalRollupsRecordSignalDeletion("logs", [
      { serviceName: "bd-dup-svc", serviceVersion: "1.0", count: 2 },
      { serviceName: "bd-dup-svc", serviceVersion: "1.0", count: 3 },
      { serviceName: "bd-dup-svc", serviceVersion: "1.0", count: 1 },
    ]);
    await SignalRollupsRecordMetricNameDeletion([
      { serviceName: "bd-dup-svc", name: "dup-metric", type: "gauge", count: 4 },
      { serviceName: "bd-dup-svc", name: "dup-metric", type: "gauge", count: 6 },
    ]);

    const services = await query(
      'SELECT "count" FROM signal_service_counts WHERE "serviceName" = ?',
      ["bd-dup-svc"],
    );
    expect(services).toEqual([{ count: 4 }]);
    const names = await query(
      'SELECT "count" FROM signal_metric_names WHERE "serviceName" = ?',
      ["bd-dup-svc"],
    );
    expect(names).toEqual([]);
  });

  it("handles more than one deletion chunk of service groups and metric names", async () => {
    const groupCount = 205;
    const serviceRows = [];
    const nameRows = [];
    for (let i = 0; i < groupCount; i++) {
      const suffix = String(i).padStart(3, "0");
      serviceRows.push(["logs", `bd-chunk-${suffix}`, "1.0", 5, 1, 1]);
      nameRows.push([`bd-chunk-${suffix}`, "chunk-metric", "gauge", 5, 1, 1]);
    }
    await DbUtilsNoTelemetryBatchInsert(
      'INTO signal_service_counts ("signalType", "serviceName", "serviceVersion", "count", "firstSeen", "lastSeen")',
      6,
      serviceRows,
    );
    await DbUtilsNoTelemetryBatchInsert(
      'INTO signal_metric_names ("serviceName", "name", "type", "count", "firstSeen", "lastSeen")',
      6,
      nameRows,
    );

    const serviceDeltas = Array.from({ length: groupCount }, (_, i) => ({
      serviceName: `bd-chunk-${String(i).padStart(3, "0")}`,
      serviceVersion: "1.0",
      count: i % 2 === 0 ? 5 : 2,
    }));
    const nameDeltas = Array.from({ length: groupCount }, (_, i) => ({
      serviceName: `bd-chunk-${String(i).padStart(3, "0")}`,
      name: "chunk-metric",
      type: "gauge",
      count: i % 2 === 0 ? 5 : 2,
    }));

    await SignalRollupsRecordSignalDeletion("logs", serviceDeltas);
    await SignalRollupsRecordMetricNameDeletion(nameDeltas);

    // Even indexes (103 of 205) are deleted; the 102 odd indexes remain at 3.
    const serviceRemaining = await query(
      'SELECT "count" FROM signal_service_counts WHERE "serviceName" LIKE ?',
      ["bd-chunk-%"],
    );
    expect(serviceRemaining).toHaveLength(102);
    expect(serviceRemaining.every((row: Loose) => row.count === 3)).toBe(true);

    const nameRemaining = await query(
      'SELECT "count" FROM signal_metric_names WHERE "serviceName" LIKE ?',
      ["bd-chunk-%"],
    );
    expect(nameRemaining).toHaveLength(102);
    expect(nameRemaining.every((row: Loose) => row.count === 3)).toBe(true);
  });

  it("does nothing for empty group lists", async () => {
    await insertServiceCount("logs", "bd-empty-svc", "1.0", 2);
    await insertMetricName("bd-empty-svc", "m", "gauge", 2);

    await SignalRollupsRecordSignalDeletion("logs", []);
    await SignalRollupsRecordMetricNameDeletion([]);

    expect(
      await query(
        'SELECT "count" FROM signal_service_counts WHERE "serviceName" = ?',
        ["bd-empty-svc"],
      ),
    ).toEqual([{ count: 2 }]);
    expect(
      await query(
        'SELECT "count" FROM signal_metric_names WHERE "serviceName" = ?',
        ["bd-empty-svc"],
      ),
    ).toEqual([{ count: 2 }]);
  });
});
