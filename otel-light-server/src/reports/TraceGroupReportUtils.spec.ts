import { BuildTraceGroupReportSeries } from "./TraceGroupReportUtils";

describe("BuildTraceGroupReportSeries", () => {
  it("sums daily counts per group and returns the top N in metric order", () => {
    const series = BuildTraceGroupReportSeries(
      [
        { serviceName: "svc-a", name: "op", bucket: 200, value: 2 },
        { serviceName: "svc-a", name: "op", bucket: 100, value: 3 },
        { serviceName: "svc-b", name: "op", bucket: 100, value: 6 },
        { serviceName: "svc-c", name: "op", bucket: 100, value: 4 },
      ],
      2,
      "sum",
    );

    expect(series).toEqual([
      {
        serviceName: "svc-b",
        name: "op",
        dataPoints: [{ bucket: 100, value: 6 }],
      },
      {
        serviceName: "svc-a",
        name: "op",
        dataPoints: [
          { bucket: 100, value: 3 },
          { bucket: 200, value: 2 },
        ],
      },
    ]);
  });

  it("uses the maximum daily duration as the period metric for max aggregation", () => {
    const series = BuildTraceGroupReportSeries(
      [
        { serviceName: "svc-a", name: "op", bucket: 100, value: 1.5 },
        { serviceName: "svc-a", name: "op", bucket: 200, value: 0.25 },
        { serviceName: "svc-b", name: "op", bucket: 100, value: 2.0 },
      ],
      5,
      "max",
    );

    expect(series[0].serviceName).toBe("svc-b");
    expect(series[1].dataPoints).toEqual([
      { bucket: 100, value: 1.5 },
      { bucket: 200, value: 0.25 },
    ]);
  });

  it("breaks ties deterministically by serviceName then name", () => {
    const series = BuildTraceGroupReportSeries(
      [
        { serviceName: "svc-b", name: "beta", bucket: 1, value: 5 },
        { serviceName: "svc-a", name: "zeta", bucket: 1, value: 5 },
        { serviceName: "svc-a", name: "alpha", bucket: 1, value: 5 },
      ],
      3,
      "sum",
    );

    expect(series.map((entry) => `${entry.serviceName}/${entry.name}`)).toEqual(
      ["svc-a/alpha", "svc-a/zeta", "svc-b/beta"],
    );
  });

  it("returns an empty series for no rows", () => {
    expect(BuildTraceGroupReportSeries([], 5, "sum")).toEqual([]);
    expect(BuildTraceGroupReportSeries([], 5, "max")).toEqual([]);
  });
});
