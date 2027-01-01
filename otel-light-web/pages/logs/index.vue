<template>
  <div id="logs-page" class="signals-page">
    <SearchOptions
      ref="searchOptions"
      @filterChanged="onFilterChanged"
      type="logs"
    />
    <div id="logs" class="signals-scroll">
      <div class="log-summary">
        <b>Service</b>
        <b>Time</b>
        <b>Severity</b>
        <b>Log</b>
      </div>
      <div v-for="log of logs" :key="log.recordId">
        <LazyLog :log="log" hydrate-on-visible />
      </div>
      <div id="logs-sentinel" ref="sentinel"></div>
      <div class="load-status">
        <Loading v-if="isLoadingMore" size="small" />
        <div v-else-if="loadedOnce && logs.length === 0" class="empty-state">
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
        @click="copyFilterLink"
        title="Copy link to this filtered view"
      >
        <i
          class="bi"
          :class="copiedLink ? 'bi-clipboard-check' : 'bi-link-45deg'"
        ></i>
        <template v-if="copiedLink">&nbsp;Copied</template>
      </button>
      <button
        class="fab-button"
        @click="exportServer('csv')"
        title="Export all filtered logs as CSV"
      >
        <i class="bi bi-download"></i>&nbsp;CSV
      </button>
      <button
        class="fab-button"
        @click="exportServer('jsonl')"
        title="Export all filtered logs as JSONL"
      >
        <i class="bi bi-filetype-json"></i>&nbsp;JSONL
      </button>
      <button class="fab-button" @click="goToAnalytics" title="Go to Analytics">
        <i class="bi bi-pie-chart-fill"></i>&nbsp;Stats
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
import { UtilsDecompressJson } from "~/services/Utils";
import { AuthService } from "~~/services/AuthService";
import { SERVER_URL } from "~~/services/Config";
import { handleError, EventBus, EventTypes } from "~~/services/EventBus";
import {
  ServerExportDownload
} from "~~/services/ServerExport";
import { RefreshIntervalService } from "~~/services/RefreshIntervalService";
import { ClipboardWriteText } from "~~/services/Clipboard";
import {
  SignalCursorMax,
  SignalDedupeById,
  SignalQueryAdd,
} from "~~/services/SignalCursors";

export default {
  components: { SearchOptions, Loading, FirstRunGuidance },
  data() {
    return {
      logs: [],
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
      logSpans: {},
      filter: {
        queryString: "",
      },
      selectedLog: null,
      fetchTime: null,
      observer: null,
      copiedLink: false,
      copiedLinkTimer: null,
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
          this.fetchLogs();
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
        this.fetchLogsRefresh();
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
    if (this.copiedLinkTimer) {
      clearTimeout(this.copiedLinkTimer);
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
  },
  methods: {
    onFilterChanged(filter) {
      this.filter.queryString = filter.queryString;
      this.filterGeneration++;
      this.refreshToken++;
      this.refreshing = false;
      this.logs = [];
      this.hasMore = true;
      this.newestCursor = null;
      this.oldestCursor = null;
      this.isLoadingMore = false;
      this.fetchLogs();
    },
    cursorOf(log) {
      return { time: log.time, id: log.recordId };
    },
    async fetchLogs() {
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
      // Keyset pagination: send the composite cursor of the oldest log shown
      // instead of OFFSET. The first page has no cursor.
      let qs = queryString;
      if (cursor) {
        qs = SignalQueryAdd(qs, "before", cursor.time);
        qs = SignalQueryAdd(qs, "beforeRecordId", cursor.id);
      }
      const url = `${SERVER_URL}/analytics/logs?${qs}`;
      const authHeader = await AuthService.getAuthHeader();
      if (generation !== this.filterGeneration) return;
      analyticsGet(url, authHeader)
        .then(async (response) => {
          if (generation !== this.filterGeneration) {
            return;
          }
          const newLogs = await UtilsDecompressJson(response.data.logs);
          if (generation !== this.filterGeneration) {
            return;
          }
          if (newLogs && newLogs.length > 0) {
            const seenIds = new Set(this.logs.map((log) => log.recordId));
            const dedupedLogs = SignalDedupeById(
              newLogs,
              (log) => log.recordId,
              seenIds,
            );
            this.logs = [...this.logs, ...dedupedLogs];
            if (this.newestCursor === null) {
              this.newestCursor = this.cursorOf(newLogs[0]);
            }
            // Update the cursor to the oldest log on this page for next fetch
            this.oldestCursor = this.cursorOf(newLogs[newLogs.length - 1]);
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
    goToAnalytics() {
      this.$router.push({ path: "/logs/stats", query: this.$route.query });
    },
    async exportServer(format) {
      try {
        const { maxRows } = await ServerExportDownload(
          "logs",
          this.filter.queryString,
          format,
        );
        EventBus.emit(EventTypes.ALERT_MESSAGE, {
          type: "info",
          text: maxRows
            ? `Exported filtered logs (${format.toUpperCase()}, capped at ${maxRows} rows)`
            : `Exported filtered logs (${format.toUpperCase()})`,
        });
      } catch (err) {
        handleError(err);
      }
    },
    async copyFilterLink() {
      try {
        await ClipboardWriteText(window.location.href);
        this.copiedLink = true;
        EventBus.emit(EventTypes.ALERT_MESSAGE, {
          type: "info",
          text: "Link copied",
        });
        if (this.copiedLinkTimer) {
          clearTimeout(this.copiedLinkTimer);
        }
        this.copiedLinkTimer = setTimeout(() => {
          this.copiedLink = false;
          this.copiedLinkTimer = null;
        }, 2000);
      } catch (err) {
        handleError(err);
      }
    },
    async fetchLogsRefresh() {
      if (!AuthService.isAuthenticated()) return;
      if (!this.newestCursor || this.refreshing) return;
      const generation = this.filterGeneration;
      const queryString = this.filter.queryString || "";
      const refreshToken = ++this.refreshToken;
      this.refreshing = true;
      try {
        // Refresh from the newest log shown. The API returns up to PAGE_SIZE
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
          qs = SignalQueryAdd(qs, "afterRecordId", refreshCursor.id);
          if (upperBound) {
            qs = SignalQueryAdd(qs, "before", upperBound.time);
            qs = SignalQueryAdd(qs, "beforeRecordId", upperBound.id);
          }
          const url = `${SERVER_URL}/analytics/logs?${qs}`;
          const authHeader = await AuthService.getAuthHeader();
          if (generation !== this.filterGeneration) return;
          const response = await analyticsGet(url, authHeader);
          if (generation !== this.filterGeneration) return;
          const batch = await UtilsDecompressJson(response.data.logs);
          if (generation !== this.filterGeneration) return;
          if (!batch || batch.length === 0) {
            break;
          }
          batches.push(batch);
          newestCursor = SignalCursorMax(newestCursor, this.cursorOf(batch[0]));
          upperBound = this.cursorOf(batch[batch.length - 1]);
          hasMoreBatches = response.data.hasMore === true;
        }
        if (generation !== this.filterGeneration) return;
        if (batches.length > 0) {
          const seenIds = new Set(this.logs.map((log) => log.recordId));
          const newLogs = SignalDedupeById(
            batches.flat(),
            (log) => log.recordId,
            seenIds,
          );
          this.logs = [...newLogs, ...this.logs];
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
  },
};
</script>

<style scoped>
.log-expanded {
  background-color: #dfe3eb22;
}
.log-span-expanded {
  background-color: #dfe3eb11;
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

#logs-sentinel {
  height: 1px;
}
</style>
