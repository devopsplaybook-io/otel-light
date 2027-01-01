import { FastifyInstance } from "fastify";
import { AuthHasScope } from "@devopsplaybook.io/common-utils";
import { DbUtilsNoTelemetryQuerySQL } from "../utils-std-ts/DbUtilsNoTelemetry";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  AnalyticsRequestAbortWatcher,
  AnalyticsUtilsCompressJson,
  AnalyticsUtilsGetDefaultFromTime24h,
  AnalyticsUtilsGetSQLVariable,
  AnalyticsUtilsValidateTimeParams,
} from "./AnalyticsUtils";
import {
  AnalyticsStatsCacheBuildKey,
  AnalyticsStatsCacheGet,
  AnalyticsStatsCacheSet,
  AnalyticsStatsGetSampleCap,
} from "./AnalyticsStatsCache";
import { DbUtilsGetType } from "../utils-std-ts/DbUtils";
import { OTelRequestSpan, OTelTracer } from "../OTelContext";
import { Span } from "@opentelemetry/sdk-trace";
import {
  AnalyticsFiltersAttributesSql,
  AnalyticsFiltersDurationSql,
  AnalyticsFiltersFingerprint,
  AnalyticsFiltersKeywordsSql,
  AnalyticsFiltersParse,
  AnalyticsRequestFilters,
} from "./AnalyticsFilters";

const DEFAULT_LOGS_STATS_BUCKET_NS = 3600 * 1_000_000_000;
const MIN_LOGS_STATS_BUCKET_NS = 1_000_000_000;
const MAX_LOGS_STATS_BUCKETS = 1000;
const MINUTE_NS = 60 * 1_000_000_000;

// Minute-rounded windows keep repeated dashboard loads (a moving `from`) on
// the same deterministic SQL and on the same cache entry.
function roundTimeDownToMinute(
  value: string | number | undefined,
): string | number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return value;
  }
  return Math.floor(value / MINUTE_NS) * MINUTE_NS;
}

function roundTimeUpToMinute(
  value: string | number | undefined,
): string | number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return value;
  }
  return Math.ceil(value / MINUTE_NS) * MINUTE_NS;
}

interface TracesRootsQuery {
  from?: number;
  to?: number;
  keywords?: string;
  attr?: string | string[];
  errorsOnly?: string;
  status?: string;
  durationMin?: string | number;
  durationMax?: string | number;
  serviceName?: string;
  serviceVersion?: string;
  name?: string;
  includePercentiles?: string;
}

interface TracesRootsFilter {
  rootsWhere: string;
  fromTime: string | number | undefined;
  toTime: string | number | undefined;
  serviceName: string;
  serviceVersion: string;
  keywords: string;
  name: string;
  errorsOnly: boolean;
  includePercentiles: boolean;
  filters: AnalyticsRequestFilters;
}

// Shared root-span WHERE builder for /traces/stats and /traces/summary: the
// window (minute-rounded), the exact filters and the any-span error EXISTS
// have identical semantics on both endpoints. Bound parameters are appended
// to `rootsParams` in textual order.
function buildTracesRootsFilter(
  dbType: string,
  query: TracesRootsQuery,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rootsParams: any[],
): TracesRootsFilter | { error: string } {
  const q = (ident: string) =>
    dbType === "postgres" ? `"${ident}"` : ident;
  let rootsWhere = `${q("parentSpanId")} IS NULL`;

  const includePercentiles = !["false", "0", "no"].includes(
    String(query.includePercentiles ?? "true").trim().toLowerCase(),
  );
  const name = String(query.name ?? "").trim();
  const errorsOnly = query.errorsOnly === "true";
  const parsedFilters = AnalyticsFiltersParse(
    query as unknown as Record<string, unknown>,
    { traces: true },
  );
  if (parsedFilters.error) {
    return { error: parsedFilters.error };
  }
  const filters = parsedFilters.filters;

  // Default window: bound the aggregation scan unless the caller asked for an
  // explicit range (the web UI always sends `from`). Windows are rounded to
  // whole minutes so repeated loads are deterministic and share a cache entry.
  const timeParams = AnalyticsUtilsValidateTimeParams(query.from, query.to);
  if ("error" in timeParams) {
    return { error: timeParams.error };
  }
  const fromTime = roundTimeDownToMinute(
    timeParams.from ?? AnalyticsUtilsGetDefaultFromTime24h(),
  );
  const toTime =
    timeParams.to !== undefined
      ? roundTimeUpToMinute(timeParams.to)
      : undefined;

  rootsWhere +=
    ` AND ${q("startTime")} >= ` +
    AnalyticsUtilsGetSQLVariable(dbType, rootsParams.length + 1);
  rootsParams.push(fromTime);

  if (toTime !== undefined) {
    rootsWhere +=
      ` AND ${q("startTime")} <= ` +
      AnalyticsUtilsGetSQLVariable(dbType, rootsParams.length + 1);
    rootsParams.push(toTime);
  }
  if (filters.serviceName) {
    rootsWhere +=
      ` AND ${q("serviceName")} = ` +
      AnalyticsUtilsGetSQLVariable(dbType, rootsParams.length + 1);
    rootsParams.push(filters.serviceName);
  }
  if (filters.serviceVersion) {
    rootsWhere +=
      ` AND ${q("serviceVersion")} = ` +
      AnalyticsUtilsGetSQLVariable(dbType, rootsParams.length + 1);
    rootsParams.push(filters.serviceVersion);
  }
  if (name) {
    rootsWhere +=
      ` AND ${q("name")} = ` +
      AnalyticsUtilsGetSQLVariable(dbType, rootsParams.length + 1);
    rootsParams.push(name);
  }
  const filterCtx = {
    dbType,
    params: rootsParams,
    varAt: (index: number) => AnalyticsUtilsGetSQLVariable(dbType, index),
  };
  rootsWhere += AnalyticsFiltersKeywordsSql(
    filterCtx,
    q("keywords"),
    filters.keywords,
  );
  rootsWhere += AnalyticsFiltersAttributesSql(
    filterCtx,
    `traces.${q("attributes")}`,
    filters.attributes,
  );
  if (filters.status !== undefined) {
    rootsWhere +=
      ` AND ${q("statusCode")} = ` +
      AnalyticsUtilsGetSQLVariable(dbType, rootsParams.length + 1);
    rootsParams.push(filters.status);
  }
  rootsWhere += AnalyticsFiltersDurationSql(
    filterCtx,
    `traces.${q("traceId")}`,
    filters.durationMinNs,
    filters.durationMaxNs,
  );
  // Same semantics as the traces list: any span of the trace is an error.
  if (errorsOnly) {
    rootsWhere +=
      ` AND EXISTS (SELECT 1 FROM traces e WHERE e.${q("traceId")} = traces.${q("traceId")}` +
      ` AND e.${q("statusCode")} = ${AnalyticsUtilsGetSQLVariable(dbType, rootsParams.length + 1)})`;
    rootsParams.push(SpanStatusCode.ERROR);
  }

  return {
    rootsWhere,
    fromTime,
    toTime,
    serviceName: filters.serviceName,
    serviceVersion: filters.serviceVersion,
    keywords: filters.keywords.join(" "),
    name,
    errorsOnly,
    includePercentiles,
    filters,
  };
}

function startPhaseSpan(req: unknown, name: string): Span | undefined {
  const tracer = OTelTracer();
  if (!tracer) {
    return undefined;
  }
  return tracer.startSpan(name, OTelRequestSpan(req));
}

function percentileOf(
  durations: number[],
  pct: number,
  fallback: number,
): number {
  if (durations.length === 0) return fallback;
  const sorted = [...durations].sort((a, b) => a - b);
  const idx = Math.ceil((pct / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

export class AnalyticsStatsRoutes {
  //
  public async getRoutes(fastify: FastifyInstance): Promise<void> {
    //
    // Logs stats: server-side aggregation by time bucket + severity.
    // Replaces the client-side loop that fetched every page sequentially.
    fastify.get<{
      Querystring: {
        from?: number;
        to?: number;
        keywords?: string;
        attr?: string | string[];
        severity?: string;
        serviceName?: string;
        serviceVersion?: string;
        bucketNs?: number;
      };
    }>("/logs/stats", async (req, res) => {
      try {
        await AuthHasScope(req, res, "logs");
      } catch {
        return;
      }

      const dbType = DbUtilsGetType();
      const sqlParams: (string | number)[] = [];

      // Bound the scan: default the lower side to the last 24 h and reject a
      // bucket width/window combination that would produce too many buckets.
      const timeParams = AnalyticsUtilsValidateTimeParams(
        req.query.from,
        req.query.to,
      );
      if ("error" in timeParams) {
        return res.status(400).send({ error: timeParams.error });
      }
      const fromTime = timeParams.from ?? AnalyticsUtilsGetDefaultFromTime24h();
      const toTime = timeParams.to;

      let bucketNs = DEFAULT_LOGS_STATS_BUCKET_NS;
      if (
        req.query.bucketNs !== undefined &&
        req.query.bucketNs !== null &&
        String(req.query.bucketNs).trim() !== ""
      ) {
        const parsedBucketNs = Number(req.query.bucketNs);
        if (
          !Number.isFinite(parsedBucketNs) ||
          !Number.isInteger(parsedBucketNs) ||
          parsedBucketNs < MIN_LOGS_STATS_BUCKET_NS
        ) {
          return res.status(400).send({ error: "Invalid bucketNs" });
        }
        bucketNs = parsedBucketNs;
      }

      const windowEndNs =
        toTime ?? Math.max(fromTime, Date.now() * 1_000_000);
      const spanNs = Math.max(0, windowEndNs - fromTime);
      if (Math.ceil(spanNs / bucketNs) > MAX_LOGS_STATS_BUCKETS) {
        return res.status(400).send({ error: "Bucket range too large" });
      }

      let sqlWhere = "";
      const appendWhere = (condition: string) => {
        sqlWhere += sqlWhere ? " AND " : " WHERE ";
        sqlWhere += condition;
      };

      appendWhere(
        "time >= " +
          AnalyticsUtilsGetSQLVariable(dbType, sqlParams.length + 1),
      );
      sqlParams.push(fromTime);
      if (toTime !== undefined) {
        appendWhere(
          "time <= " +
            AnalyticsUtilsGetSQLVariable(dbType, sqlParams.length + 1),
        );
        sqlParams.push(toTime);
      }
      const parsedFilters = AnalyticsFiltersParse(req.query);
      if (parsedFilters.error) {
        return res.status(400).send({ error: parsedFilters.error });
      }
      const filters = parsedFilters.filters;
      const filterCtx = { dbType, params: sqlParams, varAt: (index: number) => AnalyticsUtilsGetSQLVariable(dbType, index) };
      sqlWhere += AnalyticsFiltersKeywordsSql(
        filterCtx,
        "keywords",
        filters.keywords,
      );
      sqlWhere += AnalyticsFiltersAttributesSql(
        filterCtx,
        "attributes",
        filters.attributes,
      );
      if (filters.severity) {
        appendWhere(
          "severity = " +
            AnalyticsUtilsGetSQLVariable(dbType, sqlParams.length + 1),
        );
        sqlParams.push(filters.severity);
      }
      if (filters.serviceName) {
        appendWhere(
          ' "serviceName" = ' +
            AnalyticsUtilsGetSQLVariable(dbType, sqlParams.length + 1),
        );
        sqlParams.push(filters.serviceName);
      }
      if (filters.serviceVersion) {
        appendWhere(
          ' "serviceVersion" = ' +
            AnalyticsUtilsGetSQLVariable(dbType, sqlParams.length + 1),
        );
        sqlParams.push(filters.serviceVersion);
      }

      // The bucket size parameter is referenced exactly once (the query
      // returns the bucket *index*; the NS timestamp is computed below).
      // SQLite binds `?` by textual position: the bucket placeholder sits in
      // the SELECT list, before the WHERE placeholders, so it must be bound
      // first. Postgres uses an explicit `$N` index and appends instead.
      const bucketParamIdx = sqlParams.length + 1;
      const statsParams =
        dbType === "sqlite"
          ? [bucketNs, ...sqlParams]
          : [...sqlParams, bucketNs];

      const rawRows = await DbUtilsNoTelemetryQuerySQL(
        SQL_QUERIES.LOGS_STATS(sqlWhere, bucketParamIdx)[dbType],
        statsParams,
      );

      // Build response: buckets array + severity counts
      const severityCounts: Record<string, number> = {};
      const bucketMap: Record<number, Record<string, number>> = {};
      let totalCount = 0;

      for (const row of rawRows) {
        const sev = (row.severity || "UNKNOWN").toUpperCase();
        const bucket = Number(row.bucketIdx) * bucketNs;
        const cnt = Number(row.cnt);
        if (!bucketMap[bucket]) bucketMap[bucket] = {};
        bucketMap[bucket][sev] = (bucketMap[bucket][sev] || 0) + cnt;
        severityCounts[sev] = (severityCounts[sev] || 0) + cnt;
        totalCount += cnt;
      }

      const buckets = Object.entries(bucketMap)
        .map(([bucketNs, sevs]) => ({
          bucket: Number(bucketNs),
          severities: sevs,
        }))
        .sort((a, b) => a.bucket - b.bucket);

      return res.status(200).send({
        buckets,
        totalCount,
        severityCounts,
      });
    });

    // Traces stats: server-side aggregation by serviceName/name.
    // Replaces the single-page fetch + client-side grouping.
    fastify.get<{
      Querystring: TracesRootsQuery;
    }>("/traces/stats", async (req, res) => {
      try {
        await AuthHasScope(req, res, "traces");
      } catch {
        return;
      }

      const abortWatcher = AnalyticsRequestAbortWatcher(req, res);
      const rootFilterSpan = startPhaseSpan(req, "TracesStatsRootFilter");
      const dbType = DbUtilsGetType();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rootsParams: any[] = [];
      const filter = buildTracesRootsFilter(dbType, req.query, rootsParams);
      rootFilterSpan?.end();
      if ("error" in filter) {
        return res.status(400).send({ error: filter.error });
      }
      const {
        rootsWhere,
        fromTime,
        toTime,
        serviceName,
        serviceVersion,
        keywords,
        name,
        errorsOnly,
        includePercentiles,
        filters,
      } = filter;

      const cacheKey = AnalyticsStatsCacheBuildKey(
        fromTime,
        toTime,
        serviceName || undefined,
        serviceVersion || undefined,
        includePercentiles,
        keywords || undefined,
        errorsOnly,
        name || undefined,
        "stats",
        AnalyticsFiltersFingerprint(filters),
      );
      const cacheGetSpan = startPhaseSpan(req, "TracesStatsCacheGet");
      const cached = AnalyticsStatsCacheGet(cacheKey);
      cacheGetSpan?.end();
      if (cached) {
        return res.status(200).send(cached);
      }

      const statusCodeVarIdx = rootsParams.length + 1;
      const allParams = [...rootsParams, SpanStatusCode.ERROR];

      const aggregateSpan = startPhaseSpan(req, "TracesStatsAggregate");
      let rawRows;
      try {
        rawRows = await DbUtilsNoTelemetryQuerySQL(
          SQL_QUERIES.TRACES_STATS(rootsWhere, statusCodeVarIdx)[dbType],
          allParams,
        );
      } catch (err) {
        aggregateSpan?.setStatus({
          code: SpanStatusCode.ERROR,
          message: (err as Error)?.message,
        });
        throw err;
      } finally {
        aggregateSpan?.end();
      }

      if (abortWatcher.isAborted()) {
        return;
      }

      // Deterministic, bounded stride sample of full-trace durations (same
      // measure as avgDuration) for the percentiles, grouped like the web
      // client does: serviceName||serviceVersion||name. Values stay in ns.
      // The stride is derived from the exact trace count, so identical
      // requests always return identical percentiles and the sample never
      // exceeds ANALYTICS_STATS_SAMPLE_CAP.
      const sampleDurations: Record<string, number[]> = {};
      const totalTraces = rawRows.reduce(
        (sum: number, row: { traceCount: number }) =>
          sum + Number(row.traceCount || 0),
        0,
      );
      if (includePercentiles && totalTraces > 0) {
        const sampleCap = AnalyticsStatsGetSampleCap();
        const stride = Math.max(1, Math.ceil(totalTraces / sampleCap));
        const sampleSpan = startPhaseSpan(
          req,
          "TracesStatsPercentileSample",
        );
        let sampleRows;
        try {
          sampleRows = await DbUtilsNoTelemetryQuerySQL(
            SQL_QUERIES.TRACES_DURATION_SAMPLE(
              rootsWhere,
              rootsParams.length + 1,
              rootsParams.length + 2,
            )[dbType],
            [...rootsParams, stride, sampleCap],
          );
        } catch (err) {
          sampleSpan?.setStatus({
            code: SpanStatusCode.ERROR,
            message: (err as Error)?.message,
          });
          throw err;
        } finally {
          sampleSpan?.end();
        }
        for (const row of sampleRows) {
          const key = [row.serviceName || "", row.serviceVersion || "", row.name || ""].join("||");
          if (!sampleDurations[key]) sampleDurations[key] = [];
          sampleDurations[key].push(Number(row.duration));
        }
      }
      // Build grouped trace stats
      const groups = rawRows.map((row) => {
        const avgDuration = Number(row.avgDuration);
        const key = [row.serviceName || "", row.serviceVersion || "", row.name || ""].join("||");
        const durations = sampleDurations[key] || [];
        const group = {
          serviceName: row.serviceName,
          serviceVersion: row.serviceVersion,
          name: row.name,
          traceCount: Number(row.traceCount),
          avgSpanCount: Number(row.avgSpanCount),
          nbErrors: Number(row.nbErrors),
          avgDuration,
        };
        if (includePercentiles) {
          return {
            ...group,
            p90: percentileOf(durations, 90, avgDuration),
            p95: percentileOf(durations, 95, avgDuration),
          };
        }
        return group;
      });

      const payload = {
        groups: await AnalyticsUtilsCompressJson(groups, "gzip"),
        compressed: true,
      };
      if (abortWatcher.isAborted()) {
        return;
      }
      const cacheSetSpan = startPhaseSpan(req, "TracesStatsCacheSet");
      AnalyticsStatsCacheSet(cacheKey, payload);
      cacheSetSpan?.end();
      return res.status(200).send(payload);
    });

    // Traces summary: one indexed GROUP BY over canonical root spans only.
    // It serves the Home KPIs and the Aggregated view without the all-spans
    // join/percentile sample of /traces/stats, so its groups omit
    // avgSpanCount (and its percentiles sample root durations, not trace
    // durations). Prefer it for dashboards; /traces/stats remains available
    // for clients that need the full-trace fields.
    fastify.get<{
      Querystring: TracesRootsQuery;
    }>("/traces/summary", async (req, res) => {
      try {
        await AuthHasScope(req, res, "traces");
      } catch {
        return;
      }

      const abortWatcher = AnalyticsRequestAbortWatcher(req, res);
      const rootFilterSpan = startPhaseSpan(req, "TracesSummaryRootFilter");
      const dbType = DbUtilsGetType();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rootsParams: any[] = [];
      const filter = buildTracesRootsFilter(dbType, req.query, rootsParams);
      rootFilterSpan?.end();
      if ("error" in filter) {
        return res.status(400).send({ error: filter.error });
      }
      const {
        rootsWhere,
        fromTime,
        toTime,
        serviceName,
        serviceVersion,
        keywords,
        name,
        errorsOnly,
        includePercentiles,
        filters,
      } = filter;

      const cacheKey = AnalyticsStatsCacheBuildKey(
        fromTime,
        toTime,
        serviceName || undefined,
        serviceVersion || undefined,
        includePercentiles,
        keywords || undefined,
        errorsOnly,
        name || undefined,
        "summary",
        AnalyticsFiltersFingerprint(filters),
      );
      const cacheGetSpan = startPhaseSpan(req, "TracesSummaryCacheGet");
      const cached = AnalyticsStatsCacheGet(cacheKey);
      cacheGetSpan?.end();
      if (cached) {
        return res.status(200).send(cached);
      }

      // The status placeholder sits in the outer SELECT list, after the CTE
      // placeholders in SQL text, so both dialects bind rootsWhere then ERROR.
      const statusCodeVarIdx = rootsParams.length + 1;
      const summaryParams = [...rootsParams, SpanStatusCode.ERROR];

      const aggregateSpan = startPhaseSpan(req, "TracesSummaryAggregate");
      let rawRows;
      try {
        rawRows = await DbUtilsNoTelemetryQuerySQL(
          SQL_QUERIES.TRACES_SUMMARY(rootsWhere, statusCodeVarIdx)[dbType],
          summaryParams,
        );
      } catch (err) {
        aggregateSpan?.setStatus({
          code: SpanStatusCode.ERROR,
          message: (err as Error)?.message,
        });
        throw err;
      } finally {
        aggregateSpan?.end();
      }

      if (abortWatcher.isAborted()) {
        return;
      }

      // Root spans are the trace itself here: nbErrors counts root-span
      // errors and avgDuration is the root span duration, so no all-spans
      // join is needed. P90/P95 come from a bounded deterministic sample of
      // canonical root spans (stride from the exact total, capped like
      // /traces/stats).
      const sampleDurations: Record<string, number[]> = {};
      const totalTraces = rawRows.reduce(
        (sum: number, row: { traceCount: number }) =>
          sum + Number(row.traceCount || 0),
        0,
      );
      if (includePercentiles && totalTraces > 0) {
        const sampleCap = AnalyticsStatsGetSampleCap();
        const stride = Math.max(1, Math.ceil(totalTraces / sampleCap));
        const strideVarIdx = rootsParams.length + 1;
        const limitVarIdx = rootsParams.length + 2;
        const sampleSpan = startPhaseSpan(
          req,
          "TracesSummaryPercentileSample",
        );
        let sampleRows;
        try {
          sampleRows = await DbUtilsNoTelemetryQuerySQL(
            SQL_QUERIES.TRACES_SUMMARY_DURATION_SAMPLE(
              rootsWhere,
              strideVarIdx,
              limitVarIdx,
            )[dbType],
            [...rootsParams, stride, sampleCap],
          );
        } catch (err) {
          sampleSpan?.setStatus({
            code: SpanStatusCode.ERROR,
            message: (err as Error)?.message,
          });
          throw err;
        } finally {
          sampleSpan?.end();
        }
        for (const row of sampleRows) {
          const key = [
            row.serviceName || "",
            row.serviceVersion || "",
            row.name || "",
          ].join("||");
          if (!sampleDurations[key]) sampleDurations[key] = [];
          sampleDurations[key].push(Number(row.duration));
        }
      }

      const groups = rawRows.map((row) => {
        const avgDuration = Number(row.avgDuration);
        const key = [
          row.serviceName || "",
          row.serviceVersion || "",
          row.name || "",
        ].join("||");
        const durations = sampleDurations[key] || [];
        const group = {
          serviceName: row.serviceName,
          serviceVersion: row.serviceVersion,
          name: row.name,
          traceCount: Number(row.traceCount),
          nbErrors: Number(row.nbErrors),
          avgDuration,
        };
        if (includePercentiles) {
          return {
            ...group,
            p90: percentileOf(durations, 90, avgDuration),
            p95: percentileOf(durations, 95, avgDuration),
          };
        }
        return group;
      });

      const payload = {
        groups: await AnalyticsUtilsCompressJson(groups, "gzip"),
        compressed: true,
      };
      if (abortWatcher.isAborted()) {
        return;
      }
      const cacheSetSpan = startPhaseSpan(req, "TracesSummaryCacheSet");
      AnalyticsStatsCacheSet(cacheKey, payload);
      cacheSetSpan?.end();
      return res.status(200).send(payload);
    });
  }
}

// SQL

const SQL_QUERIES = {
  LOGS_STATS: (sqlWhere: string, bucketParamIdx: number) => ({
    postgres: `
      SELECT "severity",
             FLOOR("time"::decimal / $${bucketParamIdx})::bigint AS "bucketIdx",
             COUNT(*)::int AS cnt
      FROM logs${sqlWhere}
      GROUP BY "severity", "bucketIdx"
      ORDER BY "bucketIdx"`,
    sqlite: `
      SELECT severity,
             CAST(time / ? AS INTEGER) AS bucketIdx,
             COUNT(*) AS cnt
      FROM logs${sqlWhere}
      GROUP BY severity, bucketIdx
      ORDER BY bucketIdx`,
  }),
  // Deterministic, bounded sample of full-trace durations (MAX(endTime) −
  // MIN(startTime), the same measure as avgDuration) reused for the P90/P95
  // percentiles. Canonical roots are selected first (one per traceId, earliest
  // startTime then spanId), sampled with the hash/rowid stride (at most `cap`
  // rows), then only the spans of those sampled traceIds are joined for the
  // whole-trace bounds: bounded work, identical results for identical requests
  // (no RANDOM). The stride and limit placeholders are the last bound
  // parameters (after rootsWhere).
  TRACES_DURATION_SAMPLE: (
    rootsWhere: string,
    strideParamIdx: number,
    limitParamIdx: number,
  ) => ({
    postgres: `
      WITH matching_roots AS MATERIALIZED (
        SELECT "traceId", "name", "serviceName", "serviceVersion", "startTime", "spanId"
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT "traceId", "name", "serviceName", "serviceVersion", "spanId"
        FROM (
          SELECT "traceId", "name", "serviceName", "serviceVersion", "startTime", "spanId",
                 ROW_NUMBER() OVER (PARTITION BY "traceId" ORDER BY "startTime" ASC, "spanId" ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      ),
      sampled_roots AS MATERIALIZED (
        SELECT "traceId", "name", "serviceName", "serviceVersion"
        FROM roots
        WHERE (abs(hashtext("traceId" || ':' || "spanId")::bigint) % $${strideParamIdx}) = 0
        LIMIT $${limitParamIdx}
      ),
      trace_durations AS (
        SELECT t."traceId",
               MIN(t."startTime") AS "startTime",
               MAX(t."endTime") AS "endTime"
        FROM traces t
        JOIN sampled_roots r ON r."traceId" = t."traceId"
        GROUP BY t."traceId"
      )
      SELECT r."name",
             r."serviceName",
             r."serviceVersion",
             (d."endTime" - d."startTime") AS "duration"
      FROM trace_durations d
      JOIN sampled_roots r ON r."traceId" = d."traceId"`,
    sqlite: `
      WITH matching_roots AS MATERIALIZED (
        SELECT traceId, name, serviceName, serviceVersion, startTime, spanId, rowid AS rootRowId
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT traceId, name, serviceName, serviceVersion, rootRowId
        FROM (
          SELECT traceId, name, serviceName, serviceVersion, startTime, spanId, rootRowId,
                 ROW_NUMBER() OVER (PARTITION BY traceId ORDER BY startTime ASC, spanId ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      ),
      sampled_roots AS MATERIALIZED (
        SELECT traceId, name, serviceName, serviceVersion
        FROM roots
        WHERE (rootRowId % ?) = 0
        LIMIT ?
      ),
      trace_durations AS (
        SELECT t.traceId,
               MIN(t.startTime) AS startTime,
               MAX(t.endTime) AS endTime
        FROM traces t
        JOIN sampled_roots r ON r.traceId = t.traceId
        GROUP BY t.traceId
      )
      SELECT r.name,
             r.serviceName,
             r.serviceVersion,
             (d.endTime - d.startTime) AS duration
      FROM trace_durations d
      JOIN sampled_roots r ON r.traceId = d.traceId`,
  }),
  // Root-only aggregate over canonical roots: total traces and root-span
  // errors per (serviceName, serviceVersion, name). A multi-root trace is
  // counted once, using its earliest root (startTime ASC, spanId ASC) among
  // the roots matching the shared filter; no child-span join and no sampling.
  TRACES_SUMMARY: (rootsWhere: string, statusCodeVarIdx: number) => ({
    postgres: `
      WITH matching_roots AS MATERIALIZED (
        SELECT "traceId", "serviceName", "serviceVersion", "name",
               "startTime", "spanId", "statusCode", "endTime"
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT "traceId", "serviceName", "serviceVersion", "name", "statusCode", "endTime", "startTime"
        FROM (
          SELECT "traceId", "serviceName", "serviceVersion", "name",
                 "startTime", "spanId", "statusCode", "endTime",
                 ROW_NUMBER() OVER (PARTITION BY "traceId" ORDER BY "startTime" ASC, "spanId" ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      )
      SELECT "serviceName",
             "serviceVersion",
             "name",
             COUNT(*)::int AS "traceCount",
             SUM(CASE WHEN "statusCode" = $${statusCodeVarIdx} THEN 1 ELSE 0 END)::int AS "nbErrors",
             AVG("endTime" - "startTime")::float AS "avgDuration"
      FROM roots
      GROUP BY "serviceName", "serviceVersion", "name"
      ORDER BY "traceCount" DESC`,
    sqlite: `
      WITH matching_roots AS MATERIALIZED (
        SELECT traceId, serviceName, serviceVersion, name,
               startTime, spanId, statusCode, endTime
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT traceId, serviceName, serviceVersion, name, statusCode, endTime, startTime
        FROM (
          SELECT traceId, serviceName, serviceVersion, name,
                 startTime, spanId, statusCode, endTime,
                 ROW_NUMBER() OVER (PARTITION BY traceId ORDER BY startTime ASC, spanId ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      )
      SELECT serviceName,
             serviceVersion,
             name,
             COUNT(*) AS traceCount,
             SUM(CASE WHEN statusCode = ? THEN 1 ELSE 0 END) AS nbErrors,
             AVG(endTime - startTime) AS avgDuration
      FROM roots
      GROUP BY serviceName, serviceVersion, name
      ORDER BY traceCount DESC`,
  }),
  // Bounded deterministic sample of canonical root-span durations for P90/P95:
  // every `stride`-th canonical root, at most `cap` rows. Same placeholder
  // scheme as TRACES_DURATION_SAMPLE (hash stride on Postgres, rowid on
  // SQLite). The SQLite `rowid` is carried through the CTEs as `rootRowId` so
  // the stride refers to the original traces row, not an ephemeral CTE one.
  TRACES_SUMMARY_DURATION_SAMPLE: (
    rootsWhere: string,
    strideParamIdx: number,
    limitParamIdx: number,
  ) => ({
    postgres: `
      WITH matching_roots AS MATERIALIZED (
        SELECT "traceId", "name", "serviceName", "serviceVersion", "startTime", "spanId", "endTime"
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT "traceId", "name", "serviceName", "serviceVersion", "spanId", "endTime", "startTime"
        FROM (
          SELECT "traceId", "name", "serviceName", "serviceVersion",
                 "startTime", "spanId", "endTime",
                 ROW_NUMBER() OVER (PARTITION BY "traceId" ORDER BY "startTime" ASC, "spanId" ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      )
      SELECT "name",
             "serviceName",
             "serviceVersion",
             ("endTime" - "startTime") AS "duration"
      FROM roots
      WHERE (abs(hashtext("traceId" || ':' || "spanId")::bigint) % $${strideParamIdx}) = 0
      LIMIT $${limitParamIdx}`,
    sqlite: `
      WITH matching_roots AS MATERIALIZED (
        SELECT traceId, name, serviceName, serviceVersion, startTime, spanId, endTime, rowid AS rootRowId
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT traceId, name, serviceName, serviceVersion, endTime, startTime, rootRowId
        FROM (
          SELECT traceId, name, serviceName, serviceVersion,
                 startTime, spanId, endTime, rootRowId,
                 ROW_NUMBER() OVER (PARTITION BY traceId ORDER BY startTime ASC, spanId ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      )
      SELECT name,
             serviceName,
             serviceVersion,
             (endTime - startTime) AS duration
      FROM roots
      WHERE (rootRowId % ?) = 0
      LIMIT ?`,
  }),
  // Single-pass stats over canonical roots. The roots filter (time window,
  // equality/keyword/attribute/status filters and the any-span error EXISTS)
  // is pushed into `matching_roots` so only matching root spans are read and
  // no JSON is parsed here. Each trace is looked up once via
  // idx_traces_trace_aggregates instead of hash-joining every span in the
  // table: PostgreSQL uses CROSS JOIN LATERAL per canonical root, SQLite
  // aggregates the relevant traceIds in one `IN (SELECT traceId FROM roots)`
  // pass. All spans of the trace feed avgSpanCount, nbErrors, avgDuration and
  // the whole-trace duration; the canonical root supplies the group fields.
  TRACES_STATS: (rootsWhere: string, statusCodeVarIdx: number) => ({
    postgres: `
      WITH matching_roots AS MATERIALIZED (
        SELECT "traceId", "name", "serviceName", "serviceVersion", "startTime", "spanId"
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT "traceId", "name", "serviceName", "serviceVersion"
        FROM (
          SELECT "traceId", "name", "serviceName", "serviceVersion", "startTime", "spanId",
                 ROW_NUMBER() OVER (PARTITION BY "traceId" ORDER BY "startTime" ASC, "spanId" ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      )
      SELECT r."name",
             r."serviceName",
             r."serviceVersion",
             COUNT(*)::int AS "traceCount",
             AVG(a."spanCount")::float AS "avgSpanCount",
             SUM(a."nbErrors")::int AS "nbErrors",
             AVG(a."endTime" - a."startTime")::float AS "avgDuration"
      FROM roots r
      CROSS JOIN LATERAL (
        SELECT COUNT(*)::int AS "spanCount",
               MIN(t."startTime") AS "startTime",
               MAX(t."endTime") AS "endTime",
               SUM(CASE WHEN t."statusCode" = $${statusCodeVarIdx} THEN 1 ELSE 0 END)::int AS "nbErrors"
        FROM traces t
        WHERE t."traceId" = r."traceId"
      ) a
      GROUP BY r."name", r."serviceName", r."serviceVersion"
      ORDER BY "traceCount" DESC`,
    sqlite: `
      WITH matching_roots AS MATERIALIZED (
        SELECT traceId, name, serviceName, serviceVersion, startTime, spanId
        FROM traces
        WHERE ${rootsWhere}
      ),
      roots AS (
        SELECT traceId, name, serviceName, serviceVersion
        FROM (
          SELECT traceId, name, serviceName, serviceVersion, startTime, spanId,
                 ROW_NUMBER() OVER (PARTITION BY traceId ORDER BY startTime ASC, spanId ASC) AS rn
          FROM matching_roots
        ) ranked
        WHERE rn = 1
      ),
      trace_totals AS (
        SELECT t.traceId,
               COUNT(*) AS spanCount,
               MIN(t.startTime) AS startTime,
               MAX(t.endTime) AS endTime,
               SUM(CASE WHEN t.statusCode = ? THEN 1 ELSE 0 END) AS nbErrors
        FROM traces t
        WHERE t.traceId IN (SELECT traceId FROM roots)
        GROUP BY t.traceId
      )
      SELECT r.name,
             r.serviceName,
             r.serviceVersion,
             COUNT(*) AS traceCount,
             AVG(x.spanCount) AS avgSpanCount,
             SUM(x.nbErrors) AS nbErrors,
             AVG(x.endTime - x.startTime) AS avgDuration
      FROM roots r
      JOIN trace_totals x ON x.traceId = r.traceId
      GROUP BY r.name, r.serviceName, r.serviceVersion
      ORDER BY traceCount DESC`,
  }),
};
