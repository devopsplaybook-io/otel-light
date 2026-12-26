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

const logger = OTelLogger().createModuleLogger("LongestTracesReport");

// ── Module state ───────────────────────────────────────────────────────────────

let reportFilePath: string;
let config: Config;

// ── Public Interface ───────────────────────────────────────────────────────────

export async function LongestTracesReportInit(
  context: Span,
  configIn: Config,
): Promise<void> {
  const span = OTelTracer().startSpan("LongestTracesReportInit", context);
  config = configIn;
  reportFilePath = path.join(
    configIn.DATA_DIR,
    "cache",
    "longestTracesReport.json",
  );

  logger.info(
    `Longest traces report storage initialized at: ${reportFilePath}`,
  );

  const cronExpr = configIn.STATIC_REPORT_SCHEDULE_CRON;
  logger.info(`Scheduling longest traces report: ${cronExpr}`);
  ScheduledJobRegisterCron(
    "longest-traces-report",
    cronExpr,
    configIn.SCHEDULED_JOB_JITTER_MINUTES,
    configIn.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES,
    LongestTracesReportGenerate,
  );

  const cached = await LongestTracesReportGetCached();
  if (!cached) {
    const delayMinutes = Math.max(
      Number(configIn.LONGEST_TRACES_STARTUP_DELAY_MINUTES) || 0,
      0,
    );
    logger.info(
      `No cached longest traces report found, scheduling initial generation in ${delayMinutes} minute(s)`,
    );
    ScheduledJobRunDelayed(
      "longest-traces-report",
      delayMinutes * 60 * 1000,
      0,
      configIn.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES,
      LongestTracesReportGenerate,
    );
  }
  span.end();
}

export async function LongestTracesReportGetCached(): Promise<TraceGroupReport | null> {
  try {
    if (!(await fse.pathExists(reportFilePath))) {
      return null;
    }
    return await fse.readJson(reportFilePath);
  } catch (error) {
    logger.error(
      `Failed to read cached longest traces report: ${error.message}`,
    );
    return null;
  }
}

export async function LongestTracesReportGenerate(): Promise<void> {
  const span = OTelTracer().startSpan("LongestTracesReportGenerate");
  try {
    logger.info("Generating longest traces report", span);

    const topN = config.STATIC_REPORT_TOP_N;
    const periodDays = config.STATIC_REPORT_PERIOD_DAYS;
    const bucketNs = 86_400_000_000_000; // 1 day in nanoseconds

    const dbType = DbUtilsGetType();

    // Single indexed pass over root spans, grouped by group and daily bucket.
    const querySpan = OTelTracer().startSpan(
      "LongestTracesReportQuery",
      span,
    );
    let rows;
    try {
      rows = await DbUtilsNoTelemetryQuerySQL(
        SQL_QUERIES.GROUP_DAILY_DURATION(bucketNs, periodDays, dbType),
        [],
      );
    } catch (err) {
      querySpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      querySpan.end();
    }

    const assembleSpan = OTelTracer().startSpan(
      "LongestTracesReportAssemble",
      span,
    );
    let reportSeries;
    try {
      reportSeries = BuildTraceGroupReportSeries(rows || [], topN, "max");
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
      `Longest traces report generated: ${reportSeries.length} groups (top ${topN}, last ${periodDays} days)`,
      span,
    );
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    logger.error("Error generating longest traces report", err, span);
  }
  span.end();
}

// ── SQL ────────────────────────────────────────────────────────────────────────

const SQL_QUERIES = {
  // One pass over the root spans (idx_traces_root_cover): daily max duration
  // per (serviceName, name) in seconds. The top-N selection and daily series
  // assembly happen in JS on the bounded group x day rows.
  GROUP_DAILY_DURATION: (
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
             (MAX("endTime" - "startTime")::double precision) / 1000000000.0 AS value
      FROM traces
      WHERE "parentSpanId" IS NULL
        AND "startTime" >= ${fromPostgres}
      GROUP BY "serviceName", "name", bucket`;
    }

    return `
    SELECT serviceName, name,
           (CAST(startTime / ${bucketNs} AS INTEGER) * ${bucketNs}) AS bucket,
           MAX(endTime - startTime) * 1.0 / 1000000000 AS value
    FROM traces
    WHERE parentSpanId IS NULL
      AND startTime >= ${fromExpr}
    GROUP BY serviceName, name, bucket`;
  },
};
