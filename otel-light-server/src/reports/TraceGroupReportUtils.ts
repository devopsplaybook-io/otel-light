import { TraceGroupSeries } from "./TraceGroupReportTypes";

export interface TraceGroupDailyRow {
  serviceName: string;
  name: string;
  bucket: number | string;
  value: number | string;
}

// One pass over the daily-bucket rows: compute each group's period metric
// (sum of daily counts or max of daily maxima), keep the deterministic top N
// (metric DESC, serviceName ASC, name ASC) and build their sorted daily series.
export function BuildTraceGroupReportSeries(
  rows: TraceGroupDailyRow[],
  topN: number,
  aggregation: "sum" | "max",
): TraceGroupSeries[] {
  const groups = new Map<
    string,
    {
      serviceName: string;
      name: string;
      metric: number;
      dataPoints: Map<number, number>;
    }
  >();
  for (const row of rows || []) {
    const serviceName = String(row.serviceName ?? "");
    const name = String(row.name ?? "");
    const bucket = Number(row.bucket);
    const value = Number(row.value);
    const key = `${serviceName}\u0000${name}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        serviceName,
        name,
        metric: aggregation === "sum" ? 0 : Number.NEGATIVE_INFINITY,
        dataPoints: new Map<number, number>(),
      };
      groups.set(key, group);
    }
    if (aggregation === "sum") {
      group.metric += value;
    } else if (value > group.metric) {
      group.metric = value;
    }
    const existing = group.dataPoints.get(bucket);
    if (existing === undefined) {
      group.dataPoints.set(bucket, value);
    } else if (aggregation === "sum") {
      group.dataPoints.set(bucket, existing + value);
    } else if (value > existing) {
      group.dataPoints.set(bucket, value);
    }
  }

  const sortedGroups = Array.from(groups.values()).sort((a, b) => {
    if (a.metric !== b.metric) {
      return b.metric - a.metric;
    }
    if (a.serviceName !== b.serviceName) {
      return a.serviceName < b.serviceName ? -1 : 1;
    }
    if (a.name !== b.name) {
      return a.name < b.name ? -1 : 1;
    }
    return 0;
  });

  return sortedGroups.slice(0, Math.max(0, Number(topN) || 0)).map((group) => ({
    serviceName: group.serviceName,
    name: group.name,
    dataPoints: Array.from(group.dataPoints.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([bucket, value]) => ({ bucket, value })),
  }));
}
