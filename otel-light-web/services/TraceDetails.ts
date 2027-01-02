import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "~~/services/AuthService";
import { SERVER_URL } from "~~/services/Config";
import { UtilsDecompressJson } from "~/services/Utils";
import {
  TraceApiLogsUrl,
  TraceApiSpansUrl,
  TraceApiSummaryUrl,
} from "~~/services/TraceLinks";

export async function FetchTraceSpans(
  traceId: string,
  authHeader: Record<string, unknown> = AuthService.getAuthHeader(),
): Promise<any[]> {
  const response = await analyticsGet(
    TraceApiSpansUrl(SERVER_URL, traceId),
    authHeader,
  );
  const spans = response?.data?.spans;
  if (!Array.isArray(spans)) {
    throw new Error("Malformed spans response");
  }
  return spans;
}

export async function FetchTraceLogs(
  traceId: string,
  authHeader: Record<string, unknown> = AuthService.getAuthHeader(),
): Promise<any[]> {
  const response = await analyticsGet(
    TraceApiLogsUrl(SERVER_URL, traceId),
    authHeader,
  );
  const logs = response?.data?.logs;
  if (!Array.isArray(logs)) {
    throw new Error("Malformed logs response");
  }
  return logs;
}

export async function FetchTraceDetails(
  traceId: string,
  options: { includeLogs?: boolean } = {},
): Promise<{ trace: any; traceSpans: any[]; traceLogs: any[] }> {
  const { includeLogs = true } = options;
  const authHeader = AuthService.getAuthHeader();
  const requests = [
    analyticsGet(TraceApiSummaryUrl(SERVER_URL, traceId), authHeader),
    analyticsGet(TraceApiSpansUrl(SERVER_URL, traceId), authHeader),
  ];
  if (includeLogs) {
    requests.push(
      analyticsGet(TraceApiLogsUrl(SERVER_URL, traceId), authHeader),
    );
  }
  const [summaryResponse, spansResponse, logsResponse] =
    await Promise.all(requests);
  const traces = await UtilsDecompressJson(summaryResponse.data.traces);
  const trace = traces && traces.length === 1 ? traces[0] : null;
  const traceSpans = spansResponse?.data?.spans;
  const traceLogs = logsResponse ? logsResponse.data.logs : [];
  return { trace, traceSpans, traceLogs };
}
