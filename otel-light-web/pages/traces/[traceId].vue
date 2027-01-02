<template>
  <div id="traces-page" class="signals-page signals-page-with-tabs">
    <TabNavigation :tabs="tracesTabs" />
    <div id="trace-detail" class="signals-scroll">
      <Loading v-if="isLoading" />
      <div v-else-if="loadError" class="empty-state">
        Could not load trace details: {{ loadError }}
        <button class="secondary" @click="fetchTrace()">Retry</button>
      </div>
      <div v-else-if="!trace" class="empty-state">
        Trace not found
        <div class="empty-state-hint">
          The trace may have been removed by data retention or the link is
          invalid.
        </div>
      </div>
      <template v-else>
        <div class="trace-detail-header">
          <div class="trace-detail-title">
            <b>{{ trace.name }}</b>
            <span
              >{{ trace.serviceName
              }}{{ trace.serviceVersion ? ":" + trace.serviceVersion : "" }}</span
            >
            <span>{{ new Date(trace.startTime / 1_000_000).toLocaleString() }}</span>
            <span>{{ durationText }}</span>
            <span>{{ trace.nbErrors }} error{{ trace.nbErrors === 1 ? "" : "s" }}</span>
            <span
              >{{ trace.spanCount }} span{{ trace.spanCount === 1 ? "" : "s" }}</span
            >
          </div>
          <div class="trace-detail-actions">
            <button @click="copyLink" title="Copy link to this trace">
              <i class="bi bi-link-45deg"></i>&nbsp;Copy link
            </button>
            <button @click="copyJson" title="Copy trace as JSON">
              <i class="bi bi-clipboard"></i>&nbsp;Copy JSON
            </button>
            <button @click="downloadJson" title="Download trace as JSON">
              <i class="bi bi-download"></i>&nbsp;Download JSON
            </button>
          </div>
        </div>
        <Trace :trace="trace" />
        <TraceSpan
          v-if="traceSpans.length > 0"
          :trace="trace"
          :traceSpans="traceSpans"
          :traceLogs="traceLogs"
          class="trace-detail-spans"
        />
      </template>
    </div>
  </div>
</template>

<script>
import TabNavigation from "~/components/TabNavigation.vue";
import Loading from "~/components/Loading.vue";
import Trace from "~/components/Trace.vue";
import TraceSpan from "~/components/TraceSpan.vue";
import { TracesTabs } from "~~/services/TracesTabs";
import { getDurationText } from "~/services/Utils";
import { ExportTraceJson, ExportDownloadFile } from "~~/services/ExportService";
import { AuthService } from "~~/services/AuthService";
import { handleError, ErrorAlertText, EventBus, EventTypes } from "~~/services/EventBus";
import { FetchTraceDetails } from "~~/services/TraceDetails";
import { ClipboardWriteText } from "@devopsplaybook.io/common-web/services/ClipboardService";

export default {
  components: { TabNavigation, Loading, Trace, TraceSpan },
  data() {
    return {
      tracesTabs: TracesTabs,
      trace: null,
      traceSpans: [],
      traceLogs: [],
      isLoading: true,
      loadError: null,
    };
  },
  computed: {
    traceId() {
      return this.$route.params.traceId;
    },
    durationText() {
      return this.trace
        ? getDurationText(this.trace.endTime - this.trace.startTime)
        : "";
    },
  },
  async created() {
    if (!(await AuthenticationStore().ensureAuthenticated())) {
      useRouter().push({ path: "/settings/profile" });
      return;
    }
    this.fetchTrace();
  },
  methods: {
    async fetchTrace() {
      if (!AuthService.isAuthenticated()) return;
      this.isLoading = true;
      this.loadError = null;
      this.trace = null;
      this.traceSpans = [];
      this.traceLogs = [];
      try {
        const { trace, traceSpans, traceLogs } = await FetchTraceDetails(
          this.traceId,
          { includeLogs: AuthenticationStore().hasLogsScope },
        );
        if (!Array.isArray(traceSpans) || !Array.isArray(traceLogs)) {
          throw new Error("Malformed trace details response");
        }
        this.trace = trace;
        this.traceSpans = traceSpans;
        this.traceLogs = traceLogs;
      } catch (err) {
        this.trace = null;
        this.traceSpans = [];
        this.traceLogs = [];
        this.loadError = ErrorAlertText(err);
        handleError(err);
      } finally {
        this.isLoading = false;
      }
    },
    async copyLink() {
      try {
        await ClipboardWriteText(window.location.href);
        EventBus.emit(EventTypes.ALERT_MESSAGE, {
          type: "info",
          text: "Link copied",
        });
      } catch (err) {
        handleError(err);
      }
    },
    async copyJson() {
      try {
        await ClipboardWriteText(this.traceJson());
        EventBus.emit(EventTypes.ALERT_MESSAGE, {
          type: "info",
          text: "Trace JSON copied",
        });
      } catch (err) {
        handleError(err);
      }
    },
    downloadJson() {
      ExportDownloadFile(
        `trace-${this.traceId}.json`,
        this.traceJson(),
        "application/json"
      );
    },
    traceJson() {
      return ExportTraceJson(this.trace, this.traceSpans, this.traceLogs);
    },
  },
};
</script>

<style scoped>
.trace-detail-header {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem 1.5rem;
  align-items: baseline;
  justify-content: space-between;
  padding: 0.75rem 1rem;
  border-bottom: 1px dashed var(--color-divider-dashed);
}
.trace-detail-title {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 1.5rem;
  align-items: baseline;
  min-width: 0;
}
.trace-detail-title span {
  color: var(--color-text-muted);
  font-size: 0.9em;
  white-space: nowrap;
}
.trace-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.trace-detail-actions button {
  font-size: 0.85em;
  padding: 0.3em 0.8em;
}
.trace-detail-spans {
  padding: 1rem 0;
}
.empty-state button {
  margin-top: 0.5rem;
}
</style>
