<template>
  <div id="traces-page" class="signals-page signals-page-with-tabs">
    <TabNavigation :tabs="tracesTabs" />
    <SearchOptions
      ref="searchOptions"
      @filterChanged="onFilterChanged"
      type="traces"
    />
    <div id="traces" class="signals-scroll">
      <div class="trace-summary">
        <b @click="sortBy('service')" :class="headerClass('service')"
          >Service</b
        >
        <b @click="sortBy('name')" :class="headerClass('name')">Name</b>
        <b @click="sortBy('time')" :class="headerClass('time')">Time</b>
        <b @click="sortBy('duration')" :class="headerClass('duration')"
          >Duration</b
        >
        <b @click="sortBy('traceId')" :class="headerClass('traceId')">ID</b>
        <b @click="sortBy('nbErrors')" :class="headerClass('nbErrors')"
          >Errors</b
        >
        <b @click="sortBy('spanCount')" :class="headerClass('spanCount')"
          >Spans</b
        >
      </div>
      <div v-for="trace of sortedTraces" :key="trace.traceId">
        <LazyTrace
          @click="toggleTrace(trace.traceId)"
          style="cursor: pointer"
          :trace="trace"
          :class="traceSpans[trace.traceId] ? 'trace-expanded' : ''"
          hydrate-on-visible
        />
        <LazyTraceSpan
          v-if="traceSpans[trace.traceId]"
          :trace="trace"
          :traceSpans="traceSpans[trace.traceId]"
          :traceLogs="traceLogs[trace.traceId]"
          :class="traceSpans[trace.traceId] ? 'trace-span-expanded' : ''"
          hydrate-on-visible
        />
        <div v-if="traceErrors[trace.traceId]" class="trace-detail-error">
          Could not load trace details: {{ traceErrors[trace.traceId] }}
          <button class="secondary" @click="toggleTrace(trace.traceId)">
            Retry
          </button>
        </div>
      </div>
      <div id="traces-sentinel" ref="sentinel"></div>
      <div class="load-status">
        <Loading v-if="isLoadingMore" size="small" />
        <div
          v-else-if="loadedOnce && traces.length === 0"
          class="empty-state"
        >
          <FirstRunGuidance v-if="showFirstRunGuidance" />
          <template v-else>
            No results for this search
            <div class="empty-state-hint">
              No data matched the current filters — try widening the time
              window or clearing filters.
            </div>
          </template>
        </div>
        <span v-else-if="!hasMore" class="no-more-data">No more data</span>
      </div>
    </div>
    <div class="fab-actions">
      <button
        class="fab-button"
        @click="exportServer('csv')"
        title="Export all filtered traces as CSV"
      >
        <i class="bi bi-download"></i>&nbsp;CSV
      </button>
      <button
        class="fab-button"
        @click="exportServer('jsonl')"
        title="Export all filtered traces as JSONL"
      >
        <i class="bi bi-filetype-json"></i>&nbsp;JSONL
      </button>
    </div>
  </div>
</template>

<script>
import SearchOptions from "~/components/SearchOptions.vue";
import Loading from "~/components/Loading.vue";
import FirstRunGuidance from "~/components/FirstRunGuidance.vue";
import { ServicesStore } from "~/stores/ServicesStore";
import { TracesTabs } from "~~/services/TracesTabs";
import { handleError, EventBus, EventTypes } from "~~/services/EventBus";
import { ServerExportDownload } from "~~/services/ServerExport";
import { usePagedList } from "~/composables/usePagedList";
import { useTraceDetails } from "~/composables/useTraceDetails";

export default {
  components: { SearchOptions, Loading, FirstRunGuidance },
  setup() {
    const paged = usePagedList({
      endpoint: "/analytics/traces",
      responseKey: "traces",
      beforeIdParam: "beforeTraceId",
      afterIdParam: "afterTraceId",
      getId: (trace) => trace.traceId,
      getTime: (trace) => trace.startTime,
      normalizeItem: (trace) => {
        trace.duration = trace.endTime - trace.startTime;
      },
    });
    const details = useTraceDetails({
      includeLogs: () => AuthenticationStore().hasLogsScope,
    });
    return {
      ...paged,
      traces: paged.items,
      fetchTraces: paged.fetchPage,
      fetchTracesRefresh: paged.fetchRefresh,
      traceSpans: details.traceSpans,
      traceLogs: details.traceLogs,
      traceErrors: details.traceErrors,
      toggleTrace: details.toggleTrace,
    };
  },
  data() {
    return {
      tracesTabs: TracesTabs,
      sortKey: "time",
      sortOrder: "desc",
    };
  },
  async created() {
    if (!(await AuthenticationStore().ensureAuthenticated())) {
      useRouter().push({ path: "/settings/profile" });
    }
  },
  computed: {
    showFirstRunGuidance() {
      const servicesStore = ServicesStore();
      return (
        servicesStore.lastFetchedAt > 0 &&
        servicesStore.services.length === 0
      );
    },
    sortedTraces() {
      if (!this.traces) return [];
      const tracesCopy = [...this.traces];
      const keyMap = {
        service: "serviceName",
        name: "name",
        time: "startTime",
        duration: "duration",
        traceId: "traceId",
        nbErrors: "nbErrors",
        spanCount: "spanCount",
      };
      const key = keyMap[this.sortKey] || this.sortKey;
      const order = this.sortOrder;
      return tracesCopy.sort((a, b) => {
        let aVal = a[key];
        let bVal = b[key];
        // Handle undefined/null values
        aVal = aVal === undefined || aVal === null ? "" : aVal;
        bVal = bVal === undefined || bVal === null ? "" : bVal;
        if (typeof aVal === "string" && typeof bVal === "string") {
          return order === "asc"
            ? aVal.localeCompare(bVal)
            : bVal.localeCompare(aVal);
        }
        return order === "asc" ? aVal - bVal : bVal - aVal;
      });
    },
  },
  methods: {
    sortBy(key) {
      if (this.sortKey === key) {
        this.sortOrder = this.sortOrder === "asc" ? "desc" : "asc";
      } else {
        this.sortKey = key;
        this.sortOrder = "asc";
      }
    },
    headerClass(key) {
      return {
        sortable: true,
        sorted: this.sortKey === key,
        asc: this.sortKey === key && this.sortOrder === "asc",
        desc: this.sortKey === key && this.sortOrder === "desc",
      };
    },
    async exportServer(format) {
      try {
        const { maxRows } = await ServerExportDownload(
          "traces",
          this.filter.queryString,
          format,
        );
        EventBus.emit(EventTypes.ALERT_MESSAGE, {
          type: "info",
          text: maxRows
            ? `Exported filtered traces (${format.toUpperCase()}, capped at ${maxRows} rows)`
            : `Exported filtered traces (${format.toUpperCase()})`,
        });
      } catch (err) {
        handleError(err);
      }
    },
  },
};
</script>

<style scoped>
#traces-sentinel {
  height: 1px;
}

.trace-detail-error {
  padding: 0.5rem 1rem;
  color: var(--pico-del-color);
  font-size: 0.9em;
}
.trace-detail-error button {
  margin-left: 0.5rem;
  padding: 0.2em 0.6em;
  font-size: 0.85em;
}
</style>
