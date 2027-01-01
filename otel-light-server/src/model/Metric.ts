export class Metric {
  name: string;
  serviceName: string;
  serviceVersion: string;
  time: number;
  type: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(inputData?: any) {
    if (!inputData) {
      return;
    }
    if (inputData.name !== undefined && inputData.name !== null)
      this.name = inputData.name;
    if (inputData.serviceName !== undefined && inputData.serviceName !== null)
      this.serviceName = inputData.serviceName;
    if (
      inputData.serviceVersion !== undefined &&
      inputData.serviceVersion !== null
    )
      this.serviceVersion = inputData.serviceVersion;
    if (inputData.time !== undefined && inputData.time !== null)
      this.time = inputData.time;
    if (inputData.type !== undefined && inputData.type !== null)
      this.type = inputData.type;
    if (inputData.rawMetric) {
      this.data =
        typeof inputData.rawMetric === "string"
          ? JSON.parse(inputData.rawMetric)
          : inputData.rawMetric;
    }
  }
}
