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
import { analyticsGet } from "~~/services/AnalyticsQueue";
import SearchOptions from "~/components/SearchOptions.vue";
import Loading from "~/components/Loading.vue";
import FirstRunGuidance from "~/components/FirstRunGuidance.vue";
import { ServicesStore } from "~/stores/ServicesStore";
import { TracesTabs } from "~~/services/TracesTabs";
import { UtilsDecompressJson } from "~/services/Utils";
import { AuthService } from "~~/services/AuthService";
import { SERVER_URL } from "~~/services/Config";
import { handleError, ErrorAlertText, EventBus, EventTypes } from "~~/services/EventBus";
import {
  ServerExportDownload
} from "~~/services/ServerExport";
import { RefreshIntervalService } from "~~/services/RefreshIntervalService";
import {
  SignalCursorMax,
  SignalDedupeById,
  SignalQueryAdd,
} from "~~/services/SignalCursors";

export default {
  components: { SearchOptions, Loading, FirstRunGuidance },
  data() {
    return {
      tracesTabs: TracesTabs,
      traces: [],
      hasMore: true,
      isLoadingMore: false,
      loadedOnce: false,
      newestCursor: null,
      oldestCursor: null,
      refreshIntervalId: null,
      refreshIntervalValue: RefreshIntervalService.get(),
      filterGeneration: 0,
      refreshing: false,
      refreshToken: 0,
      traceSpans: {},
      traceLogs: {},
      traceErrors: {},
      filter: {
        queryString: "",
      },
      sortKey: "time",
      sortOrder: "desc",
      fetchTime: null,
      observer: null,
    };
  },
  async created() {
    if (!(await AuthenticationStore().ensureAuthenticated())) {
      useRouter().push({ path: "/settings/profile" });
      return;
    }
    this.refreshIntervalValue = RefreshIntervalService.get();
  },
  mounted() {
    this.observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && this.hasMore && !this.isLoadingMore) {
          this.fetchTraces();
        }
      },
      { threshold: 0.1 },
    );
    if (this.$refs.sentinel) {
      this.observer.observe(this.$refs.sentinel);
    }
    const interval = parseInt(this.refreshIntervalValue, 10);
    if (interval > 0) {
      this.refreshIntervalId = setInterval(() => {
        this.fetchTracesRefresh();
      }, interval);
    }
  },
  beforeUnmount() {
    if (this.observer) {
      this.observer.disconnect();
    }
    if (this.refreshIntervalId) {
      clearInterval(this.refreshIntervalId);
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
    onFilterChanged(filter) {
      this.filter.queryString = filter.queryString;
      this.filterGeneration++;
      this.refreshToken++;
      this.refreshing = false;
      this.traces = [];
      this.hasMore = true;
      this.newestCursor = null;
      this.oldestCursor = null;
      this.isLoadingMore = false;
      this.fetchTraces();
    },
    async getTraceSpans(traceId) {
      const response = await analyticsGet(
        `${SERVER_URL}/analytics/traces/${traceId}/spans`,
        await AuthService.getAuthHeader(),
      );
      const spans = response?.data?.spans;
      if (!Array.isArray(spans)) {
        throw new Error("Malformed spans response");
      }
      return spans;
    },
    async getTraceLogs(traceId) {
      if (!AuthenticationStore().hasLogsScope) {
        return [];
      }
      const response = await analyticsGet(
        `${SERVER_URL}/analytics/traces/${traceId}/logs`,
        await AuthService.getAuthHeader(),
      );
      const logs = response?.data?.logs;
      if (!Array.isArray(logs)) {
        throw new Error("Malformed logs response");
      }
      return logs;
    },
    async toggleTrace(traceId) {
      if (this.traceSpans[traceId]) {
        delete this.traceSpans[traceId];
        delete this.traceLogs[traceId];
        delete this.traceErrors[traceId];
        return;
      }
      try {
        const spans = await this.getTraceSpans(traceId);
        const logs = await this.getTraceLogs(traceId);
        this.traceSpans[traceId] = spans;
        this.traceLogs[traceId] = logs;
        delete this.traceErrors[traceId];
      } catch (err) {
        delete this.traceSpans[traceId];
        delete this.traceLogs[traceId];
        this.traceErrors[traceId] = ErrorAlertText(err);
        handleError(err);
      }
    },
    async fetchTraces() {
      if (!AuthService.isAuthenticated()) return;
      if (this.isLoadingMore || !this.hasMore) return;
      this.isLoadingMore = true;
      const generation = this.filterGeneration;
      const fetchTime = new Date();
      this.fetchTime = fetchTime;
      // Capture the filter at request start so a filter change mid-flight
      // cannot merge stale rows into the new list.
      const queryString = this.filter.queryString || "";
      const cursor = this.oldestCursor;
      // Keyset pagination: send the composite cursor of the oldest trace shown
      // instead of OFFSET. The first page has no cursor.
      let qs = queryString;
      if (cursor) {
        qs = SignalQueryAdd(qs, "before", cursor.time);
        qs = SignalQueryAdd(qs, "beforeTraceId", cursor.id);
      }
      const url = `${SERVER_URL}/analytics/traces?${qs}`;
      const authHeader = await AuthService.getAuthHeader();
      if (generation !== this.filterGeneration) return;
      analyticsGet(url, authHeader)
        .then(async (response) => {
          if (generation !== this.filterGeneration) {
            return;
          }
          const newTraces = await UtilsDecompressJson(response.data.traces);
          if (generation !== this.filterGeneration) {
            return;
          }
          if (newTraces && newTraces.length > 0) {
            for (const trace of newTraces) {
              trace.duration = trace.endTime - trace.startTime;
            }
            const seenIds = new Set(this.traces.map((trace) => trace.traceId));
            const dedupedTraces = SignalDedupeById(
              newTraces,
              (trace) => trace.traceId,
              seenIds,
            );
            this.traces = [...this.traces, ...dedupedTraces];
            if (this.newestCursor === null) {
              this.newestCursor = this.cursorOf(newTraces[0]);
            }
            // Update the cursor to the oldest trace on this page for next fetch
            this.oldestCursor = this.cursorOf(newTraces[newTraces.length - 1]);
          }
          this.hasMore = response.data.hasMore === true;
        })
        .catch((err) => {
          if (generation !== this.filterGeneration) {
            return;
          }
          handleError(err);
        })
        .finally(() => {
          if (generation !== this.filterGeneration) {
            return;
          }
          this.isLoadingMore = false;
          this.loadedOnce = true;
        });
    },
    cursorOf(trace) {
      return { time: trace.startTime, id: trace.traceId };
    },
    async fetchTracesRefresh() {
      if (!AuthService.isAuthenticated()) return;
      if (!this.newestCursor || this.refreshing) return;
      const generation = this.filterGeneration;
      const queryString = this.filter.queryString || "";
      const refreshToken = ++this.refreshToken;
      this.refreshing = true;
      try {
        // Refresh from the newest trace shown. The API returns up to PAGE_SIZE
        // records; while `hasMore` is true there are more recent records, so
        // keep fetching with an upper bound of the oldest record of the batch
        // just fetched until a partial page is returned.
        const refreshCursor = this.newestCursor;
        let upperBound = null;
        let newestCursor = refreshCursor;
        const batches = [];
        let hasMoreBatches = true;
        while (hasMoreBatches) {
          let qs = queryString;
          qs = SignalQueryAdd(qs, "afterTime", refreshCursor.time);
          qs = SignalQueryAdd(qs, "afterTraceId", refreshCursor.id);
          if (upperBound) {
            qs = SignalQueryAdd(qs, "before", upperBound.time);
            qs = SignalQueryAdd(qs, "beforeTraceId", upperBound.id);
          }
          const url = `${SERVER_URL}/analytics/traces?${qs}`;
          const authHeader = await AuthService.getAuthHeader();
          if (generation !== this.filterGeneration) return;
          const response = await analyticsGet(url, authHeader);
          if (generation !== this.filterGeneration) return;
          const batch = await UtilsDecompressJson(response.data.traces);
          if (generation !== this.filterGeneration) return;
          if (!batch || batch.length === 0) {
            break;
          }
          for (const trace of batch) {
            trace.duration = trace.endTime - trace.startTime;
          }
          batches.push(batch);
          newestCursor = SignalCursorMax(newestCursor, this.cursorOf(batch[0]));
          upperBound = this.cursorOf(batch[batch.length - 1]);
          hasMoreBatches = response.data.hasMore === true;
        }
        if (generation !== this.filterGeneration) return;
        if (batches.length > 0) {
          const seenIds = new Set(this.traces.map((trace) => trace.traceId));
          const newTraces = SignalDedupeById(
            batches.flat(),
            (trace) => trace.traceId,
            seenIds,
          );
          this.traces = [...newTraces, ...this.traces];
          this.newestCursor = newestCursor;
        }
      } catch (err) {
        if (generation === this.filterGeneration) {
          handleError(err);
        }
      } finally {
        if (this.refreshToken === refreshToken) {
          this.refreshing = false;
        }
      }
    },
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

<style></style>

<style scoped>
.trace-expanded {
  background-color: #dfe3eb22;
}
.trace-span-expanded {
  background-color: #dfe3eb11;
}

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

.fab-actions {
  position: fixed;
  bottom: 2rem;
  right: 2rem;
  z-index: 1000;
  display: flex;
  gap: 0.75rem;
  align-items: center;
}
.fab-actions .fab-button {
  position: static;
}
.fab-actions .fab-button i {
  vertical-align: middle;
}
</style>
