jest.mock("../OTelContext", () => {
  const span = {
    end: jest.fn(),
    setStatus: jest.fn(),
    addEvent: jest.fn(),
    setAttribute: jest.fn(),
    setAttributes: jest.fn(),
  };
  const moduleLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return {
    OTelLogger: () => ({ createModuleLogger: () => moduleLogger }),
    OTelTracer: () => ({ startSpan: () => span }),
  };
});

jest.mock("../ScheduledJobs", () => ({
  ScheduledJobRegisterCron: jest.fn(),
  ScheduledJobRunDelayed: jest.fn(),
}));

import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { OTelLogger, OTelTracer } from "../OTelContext";
import {
  DbUtilsExecSQL,
  DbUtilsInit,
  DbUtilsSetOTel,
} from "../utils-std-ts/DbUtils";
import { DbUtilsNoTelemetrySetLogger } from "../utils-std-ts/DbUtilsNoTelemetry";
import {
  MostCalledTracesReportGenerate,
  MostCalledTracesReportGetCached,
  MostCalledTracesReportInit,
} from "./MostCalledTracesReport";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const testSpan = (): Loose => OTelTracer().startSpan("test");

const insertRootTrace = (
  traceId: string,
  serviceName: string,
  name: string,
  startTime: number,
) =>
  DbUtilsExecSQL(
    testSpan(),
    'INSERT INTO traces ("traceId", "spanId", "parentSpanId", "name", "serviceName", "serviceVersion", "startTime", "endTime", "statusCode", "attributes", "rawSpan", "keywords") VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      traceId,
      `${traceId}-root`,
      null,
      name,
      serviceName,
      "1.0",
      startTime,
      startTime + 1_000_000_000,
      0,
      "[]",
      "{}",
      `${serviceName}:1.0 ${name}`,
    ],
  );

describe("Most called traces report", () => {
  let dataDir: string;
  const dayNs = 86_400_000_000_000;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "otel-light-mostcalled-"));
    DbUtilsSetOTel(OTelTracer(), OTelLogger());
    DbUtilsNoTelemetrySetLogger(OTelLogger());
    await DbUtilsInit(
      testSpan(),
      { DATA_DIR: dataDir, DATABASE_TYPE: "sqlite" } as unknown as Parameters<
        typeof DbUtilsInit
      >[1],
      path.join(__dirname, "../../sql/sqlite"),
    );
    await MostCalledTracesReportInit(testSpan(), {
      DATA_DIR: dataDir,
      MOST_CALLED_TRACES_SCHEDULE_CRON: "0 0 1 1 *",
      STATIC_REPORT_TOP_N: 2,
      STATIC_REPORT_PERIOD_DAYS: 30,
      MOST_CALLED_TRACES_STARTUP_DELAY_MINUTES: 0,
      SCHEDULED_JOB_JITTER_MINUTES: 5,
      SCHEDULED_JOB_OVERLAP_WAIT_MINUTES: 30,
    } as unknown as Parameters<typeof MostCalledTracesReportInit>[1]);
  });

  afterAll(async () => {
    await fs.remove(dataDir);
  });

  it("writes an empty series when there are no traces", async () => {
    await MostCalledTracesReportGenerate();
    const report = await MostCalledTracesReportGetCached();
    expect(report).not.toBeNull();
    expect(report?.series).toEqual([]);
  });

  it("selects the top N groups by period count and builds daily buckets", async () => {
    const nowNs = Date.now() * 1_000_000;
    const t1 = nowNs - 3_600_000_000_000; // within the last day
    const t2 = t1 - dayNs; // one day earlier
    // svc-a: 2 calls in the newer bucket + 1 in the older bucket = 3 total
    await insertRootTrace("mc-a1", "mc-svc-a", "opA", t1);
    await insertRootTrace("mc-a2", "mc-svc-a", "opA", t1);
    await insertRootTrace("mc-a3", "mc-svc-a", "opA", t2);
    // svc-b: 3 calls in the newer bucket = 3 total (tie on metric: svc-a first)
    await insertRootTrace("mc-b1", "mc-svc-b", "opB", t1);
    await insertRootTrace("mc-b2", "mc-svc-b", "opB", t1);
    await insertRootTrace("mc-b3", "mc-svc-b", "opB", t1);
    // svc-c: 1 call, excluded by topN = 2
    await insertRootTrace("mc-c1", "mc-svc-c", "opC", t1);

    await MostCalledTracesReportGenerate();
    const report = await MostCalledTracesReportGetCached();
    expect(report).not.toBeNull();
    expect(report?.series.map((s) => `${s.serviceName}/${s.name}`)).toEqual([
      "mc-svc-a/opA",
      "mc-svc-b/opB",
    ]);
    expect(report?.series[0].dataPoints.map((p) => p.value)).toEqual([1, 2]);
    expect(
      report!.series[0].dataPoints[1].bucket -
        report!.series[0].dataPoints[0].bucket,
    ).toBe(dayNs);
    expect(report?.series[1].dataPoints).toHaveLength(1);
    expect(report?.series[1].dataPoints[0].value).toBe(3);
  });
});
