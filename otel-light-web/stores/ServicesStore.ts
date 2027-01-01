import { SERVER_URL } from "~~/services/Config";
import { AuthService } from "~~/services/AuthService";
import { analyticsFetch } from "~~/services/AnalyticsQueue";

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const CACHE_KEY = "ServicesStore.cache";
const CACHE_MAX_AGE_MS = 5 * 60 * 1000; // consider stale after 5 minutes

function loadCache(): {
  services: string[];
  serviceVersions: ServiceVersionEntry[];
  lastFetchedAt: number;
} {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return { services: [], serviceVersions: [], lastFetchedAt: 0 };
}

function saveCache(
  services: string[],
  serviceVersions: ServiceVersionEntry[],
  lastFetchedAt: number,
): void {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ services, serviceVersions, lastFetchedAt }),
    );
  } catch {
    // ignore
  }
}

export interface ServiceVersionEntry {
  serviceName: string;
  serviceVersion: string | null;
}

export const ServicesStore = defineStore("ServicesStore", {
  state: () => {
    const cache = loadCache();
    return {
      services: cache.services,
      serviceVersions: cache.serviceVersions,
      lastFetchedAt: cache.lastFetchedAt,
      _intervalId: null as ReturnType<typeof setInterval> | null,
      _visibilityHandler: null as (() => void) | null,
    };
  },

  getters: {
    versionsForService:
      (state) =>
      (serviceName: string): string[] => {
        return state.serviceVersions
          .filter(
            (sv) =>
              sv.serviceName === serviceName && sv.serviceVersion !== null,
          )
          .map((sv) => sv.serviceVersion as string);
      },
  },

  actions: {
    async fetchServices(): Promise<void> {
      if (!AuthService.isAuthenticated()) {
        return;
      }
      try {
        const authHeader = await AuthService.getAuthHeader();
        const response = await analyticsFetch(`${SERVER_URL}/analytics/services`, {
          ...authHeader,
        });
        if (response.ok) {
          const data = await response.json();
          this.services = data.services || [];
          this.serviceVersions = data.serviceVersions || [];
          this.lastFetchedAt = Date.now();
          saveCache(this.services, this.serviceVersions, this.lastFetchedAt);
        } else {
          console.error(
            `Services request failed with HTTP ${response.status}`,
          );
        }
      } catch (error) {
        console.error("Services request failed", error);
      }
    },

    fetchServicesIfStale(): void {
      const age = Date.now() - this.lastFetchedAt;
      if (age > CACHE_MAX_AGE_MS || this.services.length === 0) {
        this.fetchServices();
      }
    },

    startAutoRefresh(): void {
      if (this._intervalId) return;
      if (!AuthService.isAuthenticated()) return;
      // Only fetch from network if cache is stale or empty
      this.fetchServicesIfStale();
      this._intervalId = setInterval(() => {
        // Pause polling while the tab is hidden; the visibility listener
        // catches up as soon as the tab is shown again.
        if (typeof document !== "undefined" && document.hidden) {
          return;
        }
        this.fetchServices();
      }, REFRESH_INTERVAL_MS);
      if (
        typeof document !== "undefined" &&
        typeof document.addEventListener === "function" &&
        !this._visibilityHandler
      ) {
        this._visibilityHandler = () => {
          if (document.hidden) return;
          this.fetchServicesIfStale();
        };
        document.addEventListener(
          "visibilitychange",
          this._visibilityHandler,
        );
      }
    },

    stopAutoRefresh(): void {
      if (this._intervalId) {
        clearInterval(this._intervalId);
        this._intervalId = null;
      }
      if (
        this._visibilityHandler &&
        typeof document !== "undefined" &&
        typeof document.removeEventListener === "function"
      ) {
        document.removeEventListener(
          "visibilitychange",
          this._visibilityHandler,
        );
      }
      this._visibilityHandler = null;
    },

    clear(): void {
      this.services = [];
      this.serviceVersions = [];
      this.lastFetchedAt = 0;
      try {
        localStorage.removeItem(CACHE_KEY);
      } catch {
        // ignore
      }
      this.stopAutoRefresh();
    },
  },
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(ServicesStore, import.meta.hot));
}
