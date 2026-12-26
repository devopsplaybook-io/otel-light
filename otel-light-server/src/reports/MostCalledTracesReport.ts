import { SpanStatusCode } from "@opentelemetry/api";
import { Span } from "@opentelemetry/sdk-trace";
import * as fse from "fs-extra";
import * as path from "path";
import { Config } from "../Config";
import { FileUtilsWriteJsonAtomic } from "../FileUtils";
import { OTelLogger, OTelTracer } from "../OTelContext";
import {
  ScheduledJobRegisterCron,
  ScheduledJobRunDelayed,
} from "../ScheduledJobs";
import { DbUtilsGetType } from "../utils-std-ts/DbUtils";
import { DbUtilsNoTelemetryQuerySQL } from "../utils-std-ts/DbUtilsNoTelemetry";
import { TraceGroupReport } from "./TraceGroupReportTypes";
import { BuildTraceGroupReportSeries } from "./TraceGroupReportUtils";

const logger = OTelLogger().createModuleLogger("MostCalledTracesReport");

// ── Module state ───────────────────────────────────────────────────────────────

let reportFilePath: string;
let config: Config;

// ── Public Interface ───────────────────────────────────────────────────────────

export async function MostCalledTracesReportInit(
  context: Span,
  configIn: Config,
): Promise<void> {
  const span = OTelTracer().startSpan("MostCalledTracesReportInit", context);
  config = configIn;
  reportFilePath = path.join(
    configIn.DATA_DIR,
    "cache",
    "mostCalledTracesReport.json",
  );

  logger.info(
    `Most called traces report storage initialized at: ${reportFilePath}`,
  );

  const cronExpr = configIn.MOST_CALLED_TRACES_SCHEDULE_CRON;
  logger.info(`Scheduling most called traces report: ${cronExpr}`);
  ScheduledJobRegisterCron(
    "most-called-traces-report",
    cronExpr,
    configIn.SCHEDULED_JOB_JITTER_MINUTES,
    configIn.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES,
    MostCalledTracesReportGenerate,
  );

  const cached = await MostCalledTracesReportGetCached();
  if (!cached) {
    const delayMinutes = Math.max(
      Number(configIn.MOST_CALLED_TRACES_STARTUP_DELAY_MINUTES) || 0,
      0,
    );
    logger.info(
      `No cached most called traces report found, scheduling initial generation in ${delayMinutes} minute(s)`,
    );
    ScheduledJobRunDelayed(
      "most-called-traces-report",
      delayMinutes * 60 * 1000,
      0,
      configIn.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES,
      MostCalledTracesReportGenerate,
    );
  }
  span.end();
}

export async function MostCalledTracesReportGetCached(): Promise<TraceGroupReport | null> {
  try {
    if (!(await fse.pathExists(reportFilePath))) {
      return null;
    }
    return await fse.readJson(reportFilePath);
  } catch (error) {
    logger.error(
      `Failed to read cached most called traces report: ${error.message}`,
    );
    return null;
  }
}

export async function MostCalledTracesReportGenerate(): Promise<void> {
  const span = OTelTracer().startSpan("MostCalledTracesReportGenerate");
  try {
    logger.info("Generating most called traces report", span);

    const topN = config.STATIC_REPORT_TOP_N;
    const periodDays = config.STATIC_REPORT_PERIOD_DAYS;
    const bucketNs = 86_400_000_000_000; // 1 day in nanoseconds

    const dbType = DbUtilsGetType();

    // Single indexed pass over root spans, grouped by group and daily bucket.
    const querySpan = OTelTracer().startSpan(
      "MostCalledTracesReportQuery",
      span,
    );
    let rows;
    try {
      rows = await DbUtilsNoTelemetryQuerySQL(
        SQL_QUERIES.GROUP_DAILY_COUNT(bucketNs, periodDays, dbType),
        [],
      );
    } catch (err) {
      querySpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      querySpan.end();
    }

    const assembleSpan = OTelTracer().startSpan(
      "MostCalledTracesReportAssemble",
      span,
    );
    let reportSeries;
    try {
      reportSeries = BuildTraceGroupReportSeries(rows || [], topN, "sum");
    } finally {
      assembleSpan.end();
    }

    const report: TraceGroupReport = {
      generatedAt: new Date().toISOString(),
      periodDays,
      topN,
      bucketNs,
      series: reportSeries,
    };

    await FileUtilsWriteJsonAtomic(reportFilePath, report);

    logger.info(
      `Most called traces report generated: ${reportSeries.length} groups (top ${topN}, last ${periodDays} days)`,
      span,
    );
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    logger.error("Error generating most called traces report", err, span);
  }
  span.end();
}

// ── SQL ────────────────────────────────────────────────────────────────────────

const SQL_QUERIES = {
  // One pass over the root spans (idx_traces_root_cover): daily call count
  // per (serviceName, name). The top-N selection and daily series assembly
  // happen in JS on the bounded group x day rows.
  GROUP_DAILY_COUNT: (
    bucketNs: number,
    periodDays: number,
    dbType: string,
  ) => {
    const fromExpr = `CAST( (CAST( (strftime('%s','now') * 1000) AS INTEGER) - ${periodDays * 24 * 60 * 60 * 1000}) * 1000000 AS INTEGER)`;
    const fromPostgres = `(EXTRACT(EPOCH FROM NOW()) * 1000 - ${periodDays * 24 * 60 * 60 * 1000}) * 1000000`;

    if (dbType === "postgres") {
      return `
      SELECT "serviceName", "name",
             (FLOOR("startTime"::decimal / ${bucketNs}) * ${bucketNs})::bigint AS bucket,
             COUNT(*) AS value
      FROM traces
      WHERE "parentSpanId" IS NULL
        AND "startTime" >= ${fromPostgres}
      GROUP BY "serviceName", "name", bucket`;
    }

    return `
    SELECT serviceName, name,
           (CAST(startTime / ${bucketNs} AS INTEGER) * ${bucketNs}) AS bucket,
           COUNT(*) AS value
    FROM traces
    WHERE parentSpanId IS NULL
      AND startTime >= ${fromExpr}
    GROUP BY serviceName, name, bucket`;
  },
};
