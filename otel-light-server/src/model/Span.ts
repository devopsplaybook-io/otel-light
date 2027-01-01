export class Span {
  traceId: string;
  spanId: string;
  name: string;
  serviceName: string;
  serviceVersion: string;
  startTime: number;
  endTime: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rawSpan: any;

  constructor(data?: Partial<Span>) {
    if (!data) {
      return;
    }
    Object.assign(this, data);
    if (typeof data.rawSpan === "string" && data.rawSpan) {
      this.rawSpan = JSON.parse(data.rawSpan);
    }
  }
}
