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
import SearchOptions from "~/components/SearchOptions.vue";
import Loading from "~/components/Loading.vue";
import FirstRunGuidance from "~/components/FirstRunGuidance.vue";
import { ServicesStore } from "~/stores/ServicesStore";
import { handleError, EventBus, EventTypes } from "~~/services/EventBus";
import { ServerExportDownload } from "~~/services/ServerExport";
import { ClipboardWriteText } from "@devopsplaybook.io/common-web/services/ClipboardService";
import { usePagedList } from "~/composables/usePagedList";

export default {
  components: { SearchOptions, Loading, FirstRunGuidance },
  setup() {
    const paged = usePagedList({
      endpoint: "/analytics/logs",
      responseKey: "logs",
      beforeIdParam: "beforeRecordId",
      afterIdParam: "afterRecordId",
      getId: (log) => log.recordId,
      getTime: (log) => log.time,
    });
    return {
      ...paged,
      logs: paged.items,
      fetchLogs: paged.fetchPage,
      fetchLogsRefresh: paged.fetchRefresh,
    };
  },
  data() {
    return {
      copiedLink: false,
      copiedLinkTimer: null,
    };
  },
  async created() {
    if (!(await AuthenticationStore().ensureAuthenticated())) {
      useRouter().push({ path: "/settings/profile" });
    }
  },
  beforeUnmount() {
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
  },
};
</script>

<style scoped>
#logs-sentinel {
  height: 1px;
}
</style>
