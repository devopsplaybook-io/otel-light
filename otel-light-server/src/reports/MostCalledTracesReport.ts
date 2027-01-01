import { StaticTraceReportCreate } from "./StaticTraceReport";

const report = StaticTraceReportCreate({
  loggerName: "MostCalledTracesReport",
  jobName: "most-called-traces-report",
  label: "Most called traces report",
  spanPrefix: "MostCalledTracesReport",
  storageFileName: "mostCalledTracesReport.json",
  aggregation: "sum",
  getCronExpression: (config) => config.MOST_CALLED_TRACES_SCHEDULE_CRON,
  getStartupDelayMinutes: (config) =>
    config.MOST_CALLED_TRACES_STARTUP_DELAY_MINUTES,
  buildQuery: (bucketNs, periodDays, dbType) =>
    SQL_QUERIES.GROUP_DAILY_COUNT(bucketNs, periodDays, dbType),
});

// ── Public Interface ───────────────────────────────────────────────────────────

export const MostCalledTracesReportInit = report.init;
export const MostCalledTracesReportGetCached = report.getCached;
export const MostCalledTracesReportGenerate = report.generate;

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
