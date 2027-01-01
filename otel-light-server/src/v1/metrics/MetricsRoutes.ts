import { FastifyInstance } from "fastify";
import { OTelLogger } from "../../OTelContext";
import {
  SignalUtilsCanonicalizeAttributes,
  SignalUtilsCheckAuthHeader,
  SignalUtilsGetIngestionBodyLimit,
  SignalUtilsGetServiceName,
  SignalUtilsGetServiceVersion,
} from "../SignalUtils";
import { DbUtilsNoTelemetryBatchInsert } from "../../utils-std-ts/DbUtilsNoTelemetry";
import {
  MetricNameInsertEntry,
  SignalInsertEntry,
  SignalRollupsRecordMetricNamesInsert,
  SignalRollupsRecordSignalInsert,
} from "../../SignalRollups";
import { SignalIngestionRegisterJsonProtocol } from "../SignalIngestion";
import {
  SignalNormalizationTimeUnixNano,
  SignalNormalizationTruncate,
  SIGNAL_KEYWORDS_MAX_LENGTH,
  SIGNAL_NAME_MAX_LENGTH,
} from "../../SignalNormalization";

const logger = OTelLogger().createModuleLogger("v1/metrics");

// OTLP fields are optional: a minimal but valid payload may omit the nested
// arrays, so only the types are validated (missing arrays default to []).
const BODY_SCHEMA = {
  type: "object",
  properties: {
    resourceMetrics: {
      type: "array",
      items: {
        type: "object",
        properties: {
          scopeMetrics: {
            type: "array",
            items: {
              type: "object",
              properties: {
                metrics: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { attributes: { type: "array" } },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

// Prefer the first valid OTLP data point measurement time over the ingestion
// time so delayed/batched exporters and backfills land in the right time
// window. Normalization guarantees a finite positive integer (safe to bind to
// PostgreSQL BIGINT); when no data point carries a valid time (missing,
// non-numeric, non-integer, <= 0 or > 9e18) fall back to the ingestion time
// instead of storing a malformed value that would fail the batch.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getMetricTimeUnixNano(metric: any, fallback: number): number {
  const dataPoints =
    metric.gauge?.dataPoints ??
    metric.sum?.dataPoints ??
    metric.histogram?.dataPoints ??
    metric.exponentialHistogram?.dataPoints ??
    metric.summary?.dataPoints ??
    [];
  for (const dataPoint of dataPoints) {
    const parsed = SignalNormalizationTimeUnixNano(dataPoint?.timeUnixNano);
    if (parsed.kind === "valid") {
      return parsed.value;
    }
  }
  return fallback;
}

export class MetricsRoutes {
  //
  public async getRoutes(fastify: FastifyInstance): Promise<void> {
    //
    SignalIngestionRegisterJsonProtocol(fastify);
    fastify.post(
      "/",
      {
        schema: { body: BODY_SCHEMA },
        bodyLimit: SignalUtilsGetIngestionBodyLimit(),
      },
      async (req, res) => {
        try {
          if (!SignalUtilsCheckAuthHeader(req)) {
            return res.status(401).send({});
          }
          const ingestionTime = Date.now() * 1_000_000;
          const rollupEntries: SignalInsertEntry[] = [];
          const rollupNameEntries: MetricNameInsertEntry[] = [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          for (const resourceMetric of (req.body as any).resourceMetrics ??
            []) {
            const serviceName = SignalNormalizationTruncate(
              SignalUtilsGetServiceName(resourceMetric.resource),
              SIGNAL_NAME_MAX_LENGTH,
            );
            const serviceVersion = SignalNormalizationTruncate(
              SignalUtilsGetServiceVersion(resourceMetric.resource),
              SIGNAL_NAME_MAX_LENGTH,
            );
            for (const scopeMetric of resourceMetric.scopeMetrics ?? []) {
              const rows = [];
              for (const metric of scopeMetric.metrics ?? []) {
                let metricType = "unknown";
                if (metric.gauge) metricType = "gauge";
                else if (metric.sum) metricType = "sum";
                else if (metric.histogram) metricType = "histogram";
                else if (metric.exponentialHistogram)
                  metricType = "exponentialHistogram";
                else if (metric.summary) metricType = "summary";
                const metricName = SignalNormalizationTruncate(
                  metric.name,
                  SIGNAL_NAME_MAX_LENGTH,
                );
                const keywords = SignalNormalizationTruncate(
                  `${serviceName}:${serviceVersion} ${serviceName} ${serviceVersion} ${metricName}`,
                  SIGNAL_KEYWORDS_MAX_LENGTH,
                ).toLowerCase();
                const metricTime = getMetricTimeUnixNano(metric, ingestionTime);
                rollupEntries.push({
                  serviceName,
                  serviceVersion,
                  time: metricTime,
                });
                rollupNameEntries.push({
                  serviceName,
                  name: metricName,
                  type: metricType,
                  time: metricTime,
                });
                rows.push([
                  metricName,
                  serviceName,
                  serviceVersion,
                  metricType,
                  metricTime,
                  SignalUtilsCanonicalizeAttributes(
                    resourceMetric.resource?.attributes,
                  ),
                  JSON.stringify(metric),
                  keywords,
                ]);
              }
              await DbUtilsNoTelemetryBatchInsert(
                'INTO metrics ("name", "serviceName", "serviceVersion", "type", "time", "attributes", "rawMetric", "keywords")',
                8,
                rows,
              );
            }
          }

          try {
            await SignalRollupsRecordSignalInsert("metrics", rollupEntries);
            await SignalRollupsRecordMetricNamesInsert(rollupNameEntries);
          } catch (rollupErr) {
            // Signals are stored: do not fail the request (client would retry
            // and duplicate metrics). A recount can rebuild the rollups later.
            logger.error("Failed to update metric rollups", rollupErr);
          }

          return res.status(200).send({});
        } catch (err) {
          logger.error("Error ingesting metrics", err);
          return res.status(500).send({ error: "Internal Server Error" });
        }
      },
    );
  }
}
