<template>
  <div class="log-summary">
    <span
      >{{ this.log.serviceName
      }}{{ this.log.serviceVersion ? ":" + this.log.serviceVersion : "" }}</span
    >
    <span>{{ new Date(this.log.time / 1_000_000).toLocaleString() }}</span>
    <span>{{ this.log.severity }}</span>
    <span @click="showLogDialog" style="cursor: pointer"
      >{{ this.log.logText
      }}<i
        v-if="log.traceId"
        class="bi bi-diagram-3 log-open-trace"
        :title="'Open trace ' + log.traceId"
        @click.stop="openTracePage(log.traceId)"
      ></i
    ></span>
    <dialog ref="logDialog" class="log-dialog">
      <article>
        <header>Log Details</header>
        <section>
          <pre>{{ log.logText }}</pre>
          <kbd v-for="attribute of log.attributes" :key="attribute.key"
            >{{ attribute.key }}: {{ attribute.value.stringValue }}</kbd
          >
          <div class="log-dialog-traces" v-if="trace">
            <LazyTrace
              :trace="trace"
              class="trace-expanded"
              hydrate-on-visible
            />
            <LazyTraceSpan
              v-if="traceSpans"
              :trace="trace"
              :traceSpans="traceSpans"
              :traceLogs="traceLogs"
              :highlightSpanId="logSpanId"
              class="trace-span-expanded"
              hydrate-on-visible
            />
          </div>
        </section>
        <footer>
          <button v-if="traceId" @click.stop="openTracePage()">Open trace</button>
          <button @click.stop="closeLogDialog">Close</button>
        </footer>
      </article>
    </dialog>
  </div>
</template>

<script>
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "~~/services/AuthService";
import { SERVER_URL } from "~~/services/Config";
import { handleError } from "~~/services/EventBus";
import { UtilsDecompressJson } from "~/services/Utils";
import {
  TraceApiLogsUrl,
  TraceApiSpansUrl,
  TraceApiSummaryUrl,
  TracePagePath,
} from "~~/services/TraceLinks";

export default {
  props: {
    log: {
      type: Object,
      default: null,
    },
  },
  data() {
    return {
      trace: null,
      traceSpans: [],
      isShowDialog: false,
      logSpanId: null,
      traceLogs: [],
      traceId: null,
      dialogRequestId: 0,
    };
  },
  methods: {
    async showLogDialog(event) {
      this.isShowDialog = true;
      if (event) event.stopPropagation();
      this.$refs.logDialog.showModal();
      this.trace = null;
      this.traceSpans = [];
      this.traceLogs = [];
      this.traceId = this.log.traceId || null;
      this.logSpanId = this.log.spanId || null;
      if (!this.traceId) {
        return;
      }
      const traceId = this.traceId;
      const requestId = (this.dialogRequestId || 0) + 1;
      this.dialogRequestId = requestId;
      try {
        const authHeader = await AuthService.getAuthHeader();
        if (requestId !== this.dialogRequestId) {
          return;
        }
        const [summaryResponse, spansResponse, logsResponse] = await Promise.all(
          [
            analyticsGet(TraceApiSummaryUrl(SERVER_URL, traceId), authHeader),
            analyticsGet(TraceApiSpansUrl(SERVER_URL, traceId), authHeader),
            analyticsGet(TraceApiLogsUrl(SERVER_URL, traceId), authHeader),
          ],
        );
        if (requestId !== this.dialogRequestId) {
          return;
        }
        const traces = await UtilsDecompressJson(summaryResponse.data.traces);
        if (requestId !== this.dialogRequestId) {
          return;
        }
        this.trace = traces && traces.length === 1 ? traces[0] : null;
        this.traceSpans = spansResponse.data.spans;
        this.traceLogs = logsResponse.data.logs || [];
      } catch (error) {
        if (requestId !== this.dialogRequestId) {
          return;
        }
        handleError(error);
      }
    },
    closeLogDialog() {
      this.isShowDialog = false;
      this.$refs.logDialog.close();
    },
    openTracePage(traceId = this.traceId) {
      const target =
        typeof traceId === "string" && traceId ? traceId : this.traceId;
      if (typeof target !== "string" || !target) {
        return;
      }
      this.$router.push(TracePagePath(target));
    },
  },
};
</script>

<style scoped>
.log-open-trace {
  margin-left: 0.4rem;
  opacity: 0.45;
  cursor: pointer;
}

.log-open-trace:hover {
  opacity: 1;
}
</style>
