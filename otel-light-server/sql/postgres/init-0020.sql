-- Analytics, maintenance and report index maintenance.
--   - idx_traces_root_cover is the covering partial index used by root-span
--     stats, summary, scheduled reports and recommendation aggregates.
--   - idx_traces_root_by_traceid answers the orphan-cleanup root existence
--     check from the index only.
--   - idx_traces_trace_aggregates serves per-trace span aggregation,
--     duration sampling and trace deletes.
--   - idx_traces_time_trace_status covers the orphan lookback scan,
--     retention deletes and recommendation COUNT(DISTINCT traceId) queries.
--   - idx_metrics_service_covering covers the count-only rollup reconcile.
-- The old idx_traces_stats_summary, idx_traces_rootspan_time and
-- idx_traces_traceid_starttime indexes are subsumed by the new ones and
-- dropped.
CREATE INDEX IF NOT EXISTS idx_traces_root_cover ON traces("startTime", "traceId", "serviceName", "serviceVersion", "name", "statusCode", "endTime", "spanId") WHERE "parentSpanId" IS NULL;
CREATE INDEX IF NOT EXISTS idx_traces_root_by_traceid ON traces("traceId") WHERE "parentSpanId" IS NULL;
CREATE INDEX IF NOT EXISTS idx_traces_trace_aggregates ON traces("traceId", "parentSpanId", "startTime", "endTime", "statusCode");
CREATE INDEX IF NOT EXISTS idx_traces_time_trace_status ON traces("startTime", "traceId", "statusCode");
CREATE INDEX IF NOT EXISTS idx_metrics_service_covering ON metrics("serviceName", "serviceVersion");
DROP INDEX IF EXISTS idx_traces_stats_summary;
DROP INDEX IF EXISTS idx_traces_rootspan_time;
DROP INDEX IF EXISTS idx_traces_traceid_starttime;
