import { Log } from "./Log";
import { Metric } from "./Metric";
import { SavedView } from "./SavedView";
import { Settings } from "./Settings";
import { Span } from "./Span";
import { Trace } from "./Trace";

describe("Model constructors (L10)", () => {
  it("constructs Metric without arguments and keeps time 0", () => {
    expect(() => new Metric()).not.toThrow();
    const metric = new Metric({
      name: "m",
      serviceName: "svc",
      serviceVersion: "1.0",
      time: 0,
      type: "gauge",
      rawMetric: '{"value":1}',
    });
    expect(metric.name).toBe("m");
    expect(metric.time).toBe(0);
    expect(metric.data).toEqual({ value: 1 });
  });

  it("assigns empty strings and zero values on Metric", () => {
    const metric = new Metric({ name: "", serviceName: "", time: 0 });
    expect(metric.name).toBe("");
    expect(metric.serviceName).toBe("");
    expect(metric.time).toBe(0);
  });

  it("constructs other models without arguments", () => {
    expect(() => new Span()).not.toThrow();
    expect(() => new Log()).not.toThrow();
    expect(() => new Trace()).not.toThrow();
    expect(() => new SavedView()).not.toThrow();
    expect(() => new Settings()).not.toThrow();
  });

  it("parses rawSpan and preserves zero timestamps on Span", () => {
    const span = new Span({
      traceId: "t",
      spanId: "s",
      startTime: 0,
      endTime: 0,
      rawSpan: '{"span":true}',
    });
    expect(span.startTime).toBe(0);
    expect(span.endTime).toBe(0);
    expect(span.rawSpan).toEqual({ span: true });

    const objectSpan = new Span({
      rawSpan: { span: "object" } as never,
    });
    expect(objectSpan.rawSpan).toEqual({ span: "object" });
  });
});
