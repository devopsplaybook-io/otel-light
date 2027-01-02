import { onBeforeUnmount, onMounted, reactive, ref, type Ref } from "vue";
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "~~/services/AuthService";
import { SERVER_URL } from "~~/services/Config";
import { handleError } from "~~/services/EventBus";
import { RefreshIntervalService } from "~~/services/RefreshIntervalService";
import {
  SignalCursorMax,
  SignalDedupeById,
  SignalQueryAdd,
} from "~~/services/SignalCursors";
import { UtilsDecompressJson } from "~/services/Utils";

export interface PagedListOptions<T> {
  endpoint: string;
  responseKey: string;
  beforeIdParam: string;
  afterIdParam: string;
  getId: (item: T) => string;
  getTime: (item: T) => number;
  normalizeItem?: (item: T) => void;
}

export function usePagedList<T = any>(options: PagedListOptions<T>) {
  const items = ref([]) as Ref<T[]>;
  const filter = reactive({ queryString: "" });
  const hasMore = ref(true);
  const isLoadingMore = ref(false);
  const loadedOnce = ref(false);
  const newestCursor = ref<{ time: number; id: string } | null>(null);
  const oldestCursor = ref<{ time: number; id: string } | null>(null);
  const refreshing = ref(false);
  const fetchTime = ref<Date | null>(null);
  const sentinel = ref<Element | null>(null);

  let refreshIntervalId: ReturnType<typeof setInterval> | null = null;
  let observer: IntersectionObserver | null = null;
  let filterGeneration = 0;
  let refreshToken = 0;

  function cursorOf(item: T) {
    return { time: options.getTime(item), id: options.getId(item) };
  }

  function normalizeAll(list: T[]) {
    if (!options.normalizeItem) return;
    for (const item of list) {
      options.normalizeItem(item);
    }
  }

  function reset() {
    filterGeneration++;
    refreshToken++;
    refreshing.value = false;
    items.value = [];
    hasMore.value = true;
    newestCursor.value = null;
    oldestCursor.value = null;
    isLoadingMore.value = false;
  }

  async function fetchPage() {
    if (!AuthService.isAuthenticated()) return;
    if (isLoadingMore.value || !hasMore.value) return;
    isLoadingMore.value = true;
    const generation = filterGeneration;
    fetchTime.value = new Date();
    const queryString = filter.queryString || "";
    const cursor = oldestCursor.value;
    let qs = queryString;
    if (cursor) {
      qs = SignalQueryAdd(qs, "before", cursor.time);
      qs = SignalQueryAdd(qs, options.beforeIdParam, cursor.id);
    }
    const url = `${SERVER_URL}${options.endpoint}?${qs}`;
    const authHeader = await AuthService.getAuthHeader();
    if (generation !== filterGeneration) return;
    analyticsGet(url, authHeader)
      .then(async (response) => {
        if (generation !== filterGeneration) return;
        const newItems = await UtilsDecompressJson(
          response.data[options.responseKey],
        );
        if (generation !== filterGeneration) return;
        if (newItems && newItems.length > 0) {
          normalizeAll(newItems);
          const seenIds = new Set(items.value.map(options.getId));
          const dedupedItems = SignalDedupeById(
            newItems,
            options.getId,
            seenIds,
          );
          items.value = [...items.value, ...dedupedItems];
          if (newestCursor.value === null) {
            newestCursor.value = cursorOf(newItems[0]);
          }
          oldestCursor.value = cursorOf(newItems[newItems.length - 1]);
        }
        hasMore.value = response.data.hasMore === true;
      })
      .catch((err) => {
        if (generation !== filterGeneration) return;
        handleError(err);
      })
      .finally(() => {
        if (generation !== filterGeneration) return;
        isLoadingMore.value = false;
        loadedOnce.value = true;
      });
  }

  async function fetchRefresh() {
    if (!AuthService.isAuthenticated()) return;
    if (!newestCursor.value || refreshing.value) return;
    const generation = filterGeneration;
    const queryString = filter.queryString || "";
    const token = ++refreshToken;
    refreshing.value = true;
    try {
      // Refresh from the newest item shown. The API returns up to PAGE_SIZE
      // records; while `hasMore` is true there are more recent records, so
      // keep fetching with an upper bound of the oldest record of the batch
      // just fetched until a partial page is returned.
      const refreshCursor = newestCursor.value;
      let upperBound: { time: number; id: string } | null = null;
      let newest = refreshCursor;
      const batches: T[][] = [];
      let hasMoreBatches = true;
      while (hasMoreBatches) {
        let qs = queryString;
        qs = SignalQueryAdd(qs, "afterTime", refreshCursor.time);
        qs = SignalQueryAdd(qs, options.afterIdParam, refreshCursor.id);
        if (upperBound) {
          qs = SignalQueryAdd(qs, "before", upperBound.time);
          qs = SignalQueryAdd(qs, options.beforeIdParam, upperBound.id);
        }
        const url = `${SERVER_URL}${options.endpoint}?${qs}`;
        const authHeader = await AuthService.getAuthHeader();
        if (generation !== filterGeneration) return;
        const response = await analyticsGet(url, authHeader);
        if (generation !== filterGeneration) return;
        const batch = await UtilsDecompressJson(
          response.data[options.responseKey],
        );
        if (generation !== filterGeneration) return;
        if (!batch || batch.length === 0) {
          break;
        }
        normalizeAll(batch);
        batches.push(batch);
        newest = SignalCursorMax(newest, cursorOf(batch[0]));
        upperBound = cursorOf(batch[batch.length - 1]);
        hasMoreBatches = response.data.hasMore === true;
      }
      if (generation !== filterGeneration) return;
      if (batches.length > 0) {
        const seenIds = new Set(items.value.map(options.getId));
        const newItems = SignalDedupeById(
          batches.flat(),
          options.getId,
          seenIds,
        );
        items.value = [...newItems, ...items.value];
        newestCursor.value = newest;
      }
    } catch (err) {
      if (generation === filterGeneration) {
        handleError(err);
      }
    } finally {
      if (refreshToken === token) {
        refreshing.value = false;
      }
    }
  }

  function onFilterChanged(filterArg: { queryString?: string }) {
    filter.queryString = filterArg?.queryString ?? "";
    reset();
    fetchPage();
  }

  onMounted(() => {
    observer = new IntersectionObserver(
      (entries) => {
        if (
          entries[0].isIntersecting &&
          hasMore.value &&
          !isLoadingMore.value
        ) {
          fetchPage();
        }
      },
      { threshold: 0.1 },
    );
    if (sentinel.value) {
      observer.observe(sentinel.value);
    }
    const interval = parseInt(RefreshIntervalService.get(), 10);
    if (interval > 0) {
      refreshIntervalId = setInterval(() => {
        fetchRefresh();
      }, interval);
    }
  });

  onBeforeUnmount(() => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (refreshIntervalId) {
      clearInterval(refreshIntervalId);
      refreshIntervalId = null;
    }
  });

  return {
    items,
    filter,
    hasMore,
    isLoadingMore,
    loadedOnce,
    newestCursor,
    oldestCursor,
    refreshing,
    fetchTime,
    sentinel,
    onFilterChanged,
    fetchPage,
    fetchRefresh,
  };
}
