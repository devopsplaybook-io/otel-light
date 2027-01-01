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

export interface StaticTraceReportDefinition {
  loggerName: string;
  jobName: string;
  label: string;
  spanPrefix: string;
  storageFileName: string;
  aggregation: "max" | "sum";
  getCronExpression: (config: Config) => string;
  getStartupDelayMinutes: (config: Config) => number;
  buildQuery: (bucketNs: number, periodDays: number, dbType: string) => string;
}

export interface StaticTraceReport {
  init(context: Span, configIn: Config): Promise<void>;
  getCached(): Promise<TraceGroupReport | null>;
  generate(): Promise<void>;
}

export function StaticTraceReportCreate(
  definition: StaticTraceReportDefinition,
): StaticTraceReport {
  const logger = OTelLogger().createModuleLogger(definition.loggerName);
  const labelLower = definition.label.toLowerCase();
  let reportFilePath: string;
  let config: Config;

  async function init(context: Span, configIn: Config): Promise<void> {
    const span = OTelTracer().startSpan(
      `${definition.spanPrefix}Init`,
      context,
    );
    try {
      config = configIn;
      reportFilePath = path.join(
        configIn.DATA_DIR,
        "cache",
        definition.storageFileName,
      );

      logger.info(
        `${definition.label} storage initialized at: ${reportFilePath}`,
      );

      const cronExpr = definition.getCronExpression(configIn);
      logger.info(`Scheduling ${labelLower}: ${cronExpr}`);
      ScheduledJobRegisterCron(
        definition.jobName,
        cronExpr,
        configIn.SCHEDULED_JOB_JITTER_MINUTES,
        configIn.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES,
        generate,
      );

      const cached = await getCached();
      if (!cached) {
        const delayMinutes = Math.max(
          Number(definition.getStartupDelayMinutes(configIn)) || 0,
          0,
        );
        logger.info(
          `No cached ${labelLower} found, scheduling initial generation in ${delayMinutes} minute(s)`,
        );
        ScheduledJobRunDelayed(
          definition.jobName,
          delayMinutes * 60 * 1000,
          0,
          configIn.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES,
          generate,
        );
      }
    } finally {
      span.end();
    }
  }

  async function getCached(): Promise<TraceGroupReport | null> {
    try {
      if (!(await fse.pathExists(reportFilePath))) {
        return null;
      }
      return await fse.readJson(reportFilePath);
    } catch (error) {
      logger.error(
        `Failed to read cached ${labelLower}: ${error.message}`,
      );
      return null;
    }
  }

  async function generate(): Promise<void> {
    const span = OTelTracer().startSpan(`${definition.spanPrefix}Generate`);
    try {
      logger.info(`Generating ${labelLower}`, span);

      const topN = config.STATIC_REPORT_TOP_N;
      const periodDays = config.STATIC_REPORT_PERIOD_DAYS;
      const bucketNs = 86_400_000_000_000; // 1 day in nanoseconds

      const dbType = DbUtilsGetType();

      // Single indexed pass over root spans, grouped by group and daily bucket.
      const querySpan = OTelTracer().startSpan(
        `${definition.spanPrefix}Query`,
        span,
      );
      let rows;
      try {
        rows = await DbUtilsNoTelemetryQuerySQL(
          definition.buildQuery(bucketNs, periodDays, dbType),
          [],
        );
      } catch (err) {
        querySpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw err;
      } finally {
        querySpan.end();
      }

      const assembleSpan = OTelTracer().startSpan(
        `${definition.spanPrefix}Assemble`,
        span,
      );
      let reportSeries;
      try {
        reportSeries = BuildTraceGroupReportSeries(
          rows || [],
          topN,
          definition.aggregation,
        );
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
        `${definition.label} generated: ${reportSeries.length} groups (top ${topN}, last ${periodDays} days)`,
        span,
      );
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      logger.error(`Error generating ${labelLower}`, err, span);
      throw err;
    } finally {
      span.end();
    }
  }

  return { init, getCached, generate };
}
