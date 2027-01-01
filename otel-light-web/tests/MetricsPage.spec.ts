import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/AnalyticsQueue", () => ({ analyticsGet: vi.fn() }));
vi.mock("~/components/SearchOptions.vue", () => ({
  default: {
    name: "SearchOptions",
    mounted() {
      this.$emit("filterChanged", { queryString: "from=3600" });
    },
    render: () => null,
  },
}));
vi.mock("~/components/Loading.vue", () => ({
  default: { name: "Loading", render: () => null },
}));
vi.mock("~/components/FirstRunGuidance.vue", () => ({
  default: { name: "FirstRunGuidance", render: () => null },
}));
vi.mock("~/services/Utils", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    UtilsDecompressJson: vi.fn(async (data: any) =>
      typeof data === "string" ? JSON.parse(data) : data,
    ),
  };
});

import { createApp } from "vue";
import { createPinia, setActivePinia } from "pinia";
import MetricsPage from "../pages/metrics/index.vue";
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "../services/AuthService";
import { UtilsDecompressJson } from "~/services/Utils";

const mockedGet = vi.mocked(analyticsGet);
const mountedApps: Array<{ app: any; container: HTMLElement }> = [];

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function mountPage() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(MetricsPage);
  const empty = { render: () => null };
  app.component("LazyMetricDataGauge", empty);
  app.component("LazyMetricDataHistogram", empty);
  app.component("LazyMetricDataSum", empty);
  const pinia = createPinia();
  app.use(pinia);
  setActivePinia(pinia);
  const vm = app.mount(container) as any;
  mountedApps.push({ app, container });
  return vm;
}

describe("Metrics page initial loading", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockReset();
    vi.mocked(UtilsDecompressJson).mockImplementation(async (data: any) =>
      typeof data === "string" ? JSON.parse(data) : data,
    );
    vi.spyOn(AuthService, "isAuthenticated").mockReturnValue(true);
    (globalThis as any).AuthenticationStore = () => ({
      ensureAuthenticated: vi.fn().mockResolvedValue(true),
    });
    (globalThis as any).useRouter = () => ({ push: vi.fn() });
  });

  afterEach(() => {
    while (mountedApps.length) {
      const { app, container } = mountedApps.pop()!;
      app.unmount();
      container.remove();
    }
    vi.restoreAllMocks();
  });

  it("fetches metric names once on initial load", async () => {
    mockedGet.mockResolvedValue({ data: { metricsNames: "[]" } });
    mountPage();
    await flush();

    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(String(mockedGet.mock.calls[0][0])).toContain(
      "/analytics/metrics/names",
    );
  });

  it("does not fetch metric names when unauthenticated", async () => {
    vi.mocked(AuthService.isAuthenticated).mockReturnValue(false);
    mountPage();
    await flush();

    expect(mockedGet).not.toHaveBeenCalled();
  });
});
