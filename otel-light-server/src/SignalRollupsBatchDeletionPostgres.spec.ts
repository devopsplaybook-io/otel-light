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

jest.mock("./utils-std-ts/DbUtils", () => ({
  DbUtilsGetType: jest.fn(() => "postgres"),
}));

jest.mock("./utils-std-ts/DbUtilsNoTelemetry", () => ({
  DbUtilsNoTelemetryExecSQL: jest.fn(),
  DbUtilsNoTelemetryBatchInsert: jest.fn(),
  DbUtilsNoTelemetryQuerySQL: jest.fn(),
}));

import { DbUtilsGetType } from "./utils-std-ts/DbUtils";
import { DbUtilsNoTelemetryExecSQL } from "./utils-std-ts/DbUtilsNoTelemetry";
import {
  SignalRollupsRecordMetricNameDeletion,
  SignalRollupsRecordSignalDeletion,
} from "./SignalRollups";

const placeholderNumbers = (sql: string): number[] =>
  [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));

describe("Signal rollup batched deletion SQL shape", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (DbUtilsGetType as jest.Mock).mockReturnValue("postgres");
    (DbUtilsNoTelemetryExecSQL as jest.Mock).mockResolvedValue(1);
  });

  it("batches service-count decrements into one PostgreSQL UPDATE ... FROM (VALUES ...) plus delete-empty", async () => {
    await SignalRollupsRecordSignalDeletion("logs", [
      { serviceName: "svc-1", serviceVersion: "1.0", count: 2 },
      { serviceName: "svc-2", serviceVersion: "2.0", count: 3 },
    ]);

    const calls = (DbUtilsNoTelemetryExecSQL as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);

    const [sql, params]: [string, unknown[]] = calls[0];
    expect(sql).toContain(
      'UPDATE signal_service_counts AS s SET "count" = s."count" - d."count"',
    );
    expect(sql).toContain(
      'FROM (VALUES ($1::bigint, $2::text, $3::text, $4::text), ($5::bigint, $6::text, $7::text, $8::text)) AS d("count", "signalType", "serviceName", "serviceVersion")',
    );
    expect(sql).toContain(
      's."signalType" = d."signalType" AND s."serviceName" = d."serviceName" AND s."serviceVersion" = d."serviceVersion"',
    );
    expect(placeholderNumbers(sql)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(params).toEqual([
      2,
      "logs",
      "svc-1",
      "1.0",
      3,
      "logs",
      "svc-2",
      "2.0",
    ]);

    expect(calls[1]).toEqual([
      'DELETE FROM signal_service_counts WHERE "count" <= 0',
      [],
    ]);
  });

  it("chunks service-count decrements at 200 rows with a fresh $1..$N sequence per chunk", async () => {
    const groups = Array.from({ length: 205 }, (_, i) => ({
      serviceName: `chunk-${String(i).padStart(3, "0")}`,
      serviceVersion: "1.0",
      count: i + 1,
    }));

    await SignalRollupsRecordSignalDeletion("logs", groups);

    const calls = (DbUtilsNoTelemetryExecSQL as jest.Mock).mock.calls;
    expect(calls).toHaveLength(3);

    const [firstSql, firstParams]: [string, unknown[]] = calls[0];
    expect((firstSql.match(/::bigint/g) || []).length).toBe(200);
    expect(firstParams).toHaveLength(800);
    expect(placeholderNumbers(firstSql)).toEqual(
      Array.from({ length: 800 }, (_, i) => i + 1),
    );
    expect(firstParams.slice(0, 4)).toEqual([1, "logs", "chunk-000", "1.0"]);
    expect(firstParams.slice(-4)).toEqual([200, "logs", "chunk-199", "1.0"]);

    const [secondSql, secondParams]: [string, unknown[]] = calls[1];
    expect((secondSql.match(/::bigint/g) || []).length).toBe(5);
    expect(secondParams).toHaveLength(20);
    expect(placeholderNumbers(secondSql)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect(secondParams.slice(0, 4)).toEqual([201, "logs", "chunk-200", "1.0"]);
    expect(secondParams.slice(-4)).toEqual([
      205,
      "logs",
      "chunk-204",
      "1.0",
    ]);

    expect(calls[2]).toEqual([
      'DELETE FROM signal_service_counts WHERE "count" <= 0',
      [],
    ]);
  });

  it("aggregates duplicate service keys before building the VALUES rows", async () => {
    await SignalRollupsRecordSignalDeletion("logs", [
      { serviceName: "svc", serviceVersion: "1", count: 2 },
      { serviceName: "svc", serviceVersion: "1", count: 3 },
    ]);

    const calls = (DbUtilsNoTelemetryExecSQL as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);
    const [sql, params]: [string, unknown[]] = calls[0];
    expect((sql.match(/::bigint/g) || []).length).toBe(1);
    expect(params).toEqual([5, "logs", "svc", "1"]);
  });

  it("batches metric-name decrements and chunks past 200 rows", async () => {
    const groups = Array.from({ length: 201 }, (_, i) => ({
      serviceName: `chunk-${String(i).padStart(3, "0")}`,
      name: "requests",
      type: "gauge",
      count: i + 1,
    }));

    await SignalRollupsRecordMetricNameDeletion(groups);

    const calls = (DbUtilsNoTelemetryExecSQL as jest.Mock).mock.calls;
    expect(calls).toHaveLength(3);

    const [firstSql, firstParams]: [string, unknown[]] = calls[0];
    expect(firstSql).toContain(
      'UPDATE signal_metric_names AS m SET "count" = m."count" - d."count"',
    );
    expect(firstSql).toContain(
      'AS d("count", "serviceName", "name", "type")',
    );
    expect(firstSql).toContain(
      'm."serviceName" = d."serviceName" AND m."name" = d."name" AND m."type" = d."type"',
    );
    expect((firstSql.match(/::bigint/g) || []).length).toBe(200);
    expect(firstParams).toHaveLength(800);
    expect(placeholderNumbers(firstSql)).toEqual(
      Array.from({ length: 800 }, (_, i) => i + 1),
    );
    expect(firstParams.slice(0, 4)).toEqual([
      1,
      "chunk-000",
      "requests",
      "gauge",
    ]);

    const [secondSql, secondParams]: [string, unknown[]] = calls[1];
    expect((secondSql.match(/::bigint/g) || []).length).toBe(1);
    expect(secondParams).toHaveLength(4);
    expect(placeholderNumbers(secondSql)).toEqual([1, 2, 3, 4]);
    expect(secondParams).toEqual([201, "chunk-200", "requests", "gauge"]);

    expect(calls[2]).toEqual([
      'DELETE FROM signal_metric_names WHERE "count" <= 0',
      [],
    ]);
  });

  it("uses ? placeholders with matching param counts and multi-row VALUES on sqlite", async () => {
    (DbUtilsGetType as jest.Mock).mockReturnValue("sqlite");

    await SignalRollupsRecordSignalDeletion("logs", [
      { serviceName: "svc-1", serviceVersion: "1.0", count: 2 },
      { serviceName: "svc-2", serviceVersion: "2.0", count: 3 },
    ]);
    await SignalRollupsRecordMetricNameDeletion([
      { serviceName: "svc-1", name: "a", type: "gauge", count: 4 },
      { serviceName: "svc-1", name: "b", type: "summary", count: 5 },
    ]);

    const calls = (DbUtilsNoTelemetryExecSQL as jest.Mock).mock.calls;
    expect(calls).toHaveLength(4);

    const [serviceSql, serviceParams]: [string, unknown[]] = calls[0];
    expect(serviceSql).toContain(
      "WITH deltas(count, signalType, serviceName, serviceVersion) AS (VALUES (?, ?, ?, ?), (?, ?, ?, ?))",
    );
    expect(serviceSql).toContain(
      "UPDATE signal_service_counts SET count = signal_service_counts.count - d.count FROM deltas d",
    );
    expect(serviceSql).toContain(
      "signal_service_counts.signalType = d.signalType AND signal_service_counts.serviceName = d.serviceName AND signal_service_counts.serviceVersion = d.serviceVersion",
    );
    expect((serviceSql.match(/\?/g) || []).length).toBe(serviceParams.length);
    expect(serviceParams).toEqual([
      2,
      "logs",
      "svc-1",
      "1.0",
      3,
      "logs",
      "svc-2",
      "2.0",
    ]);
    expect(calls[1]).toEqual([
      "DELETE FROM signal_service_counts WHERE count <= 0",
      [],
    ]);

    const [namesSql, namesParams]: [string, unknown[]] = calls[2];
    expect(namesSql).toContain(
      "WITH deltas(count, serviceName, name, type) AS (VALUES (?, ?, ?, ?), (?, ?, ?, ?))",
    );
    expect(namesSql).toContain(
      "UPDATE signal_metric_names SET count = signal_metric_names.count - d.count FROM deltas d",
    );
    expect((namesSql.match(/\?/g) || []).length).toBe(namesParams.length);
    expect(namesParams).toEqual([
      4,
      "svc-1",
      "a",
      "gauge",
      5,
      "svc-1",
      "b",
      "summary",
    ]);
    expect(calls[3]).toEqual([
      "DELETE FROM signal_metric_names WHERE count <= 0",
      [],
    ]);
  });

  it("does not run any statement for empty group lists", async () => {
    await SignalRollupsRecordSignalDeletion("logs", []);
    await SignalRollupsRecordMetricNameDeletion([]);
    expect(DbUtilsNoTelemetryExecSQL).not.toHaveBeenCalled();
  });
});
