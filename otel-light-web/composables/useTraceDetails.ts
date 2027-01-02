import { ref } from "vue";
import { AuthService } from "~~/services/AuthService";
import { handleError, ErrorAlertText } from "~~/services/EventBus";
import {
  FetchTraceSpans,
  FetchTraceLogs,
} from "~~/services/TraceDetails";

export function useTraceDetails(
  options: { includeLogs?: () => boolean } = {},
) {
  const traceSpans = ref<Record<string, any[]>>({});
  const traceLogs = ref<Record<string, any[]>>({});
  const traceErrors = ref<Record<string, string>>({});

  function clearTrace(traceId: string | number) {
    delete traceSpans.value[traceId];
    delete traceLogs.value[traceId];
    delete traceErrors.value[traceId];
  }

  async function toggleTrace(traceId: string | number) {
    if (traceSpans.value[traceId]) {
      clearTrace(traceId);
      return;
    }
    try {
      const authHeader = await AuthService.getAuthHeader();
      const spans = await FetchTraceSpans(traceId as string, authHeader);
      const logs =
        options.includeLogs && !options.includeLogs()
          ? []
          : await FetchTraceLogs(traceId as string, authHeader);
      traceSpans.value[traceId] = spans;
      traceLogs.value[traceId] = logs;
      delete traceErrors.value[traceId];
    } catch (err) {
      delete traceSpans.value[traceId];
      delete traceLogs.value[traceId];
      traceErrors.value[traceId] = ErrorAlertText(err);
      handleError(err);
    }
  }

  return { traceSpans, traceLogs, traceErrors, toggleTrace };
}
