import { StaticTraceReportCreate } from "./StaticTraceReport";

const report = StaticTraceReportCreate({
  loggerName: "LongestTracesReport",
  jobName: "longest-traces-report",
  label: "Longest traces report",
  spanPrefix: "LongestTracesReport",
  storageFileName: "longestTracesReport.json",
  aggregation: "max",
  getCronExpression: (config) => config.STATIC_REPORT_SCHEDULE_CRON,
  getStartupDelayMinutes: (config) =>
    config.LONGEST_TRACES_STARTUP_DELAY_MINUTES,
  buildQuery: (bucketNs, periodDays, dbType) =>
    SQL_QUERIES.GROUP_DAILY_DURATION(bucketNs, periodDays, dbType),
});

// ── Public Interface ───────────────────────────────────────────────────────────

export const LongestTracesReportInit = report.init;
export const LongestTracesReportGetCached = report.getCached;
export const LongestTracesReportGenerate = report.generate;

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
