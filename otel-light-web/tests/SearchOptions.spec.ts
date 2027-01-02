import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/AnalyticsQueue", () => ({
  analyticsGet: vi.fn().mockResolvedValue({
    data: { services: [], serviceVersions: [] },
  }),
  analyticsFetch: vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ services: [], serviceVersions: [] }),
  }),
}));

vi.mock("~~/services/SavedViewsService", () => ({
  SavedViewsService: {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  },
}));

import { createApp, h, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import SearchOptions from "../components/SearchOptions.vue";
import { AuthService } from "~~/services/AuthService";
import { ServicesStore } from "~~/stores/ServicesStore";
import { SavedViewsService } from "~~/services/SavedViewsService";
import { EventBus, EventTypes } from "~~/services/EventBus";

const mountedApps: Array<{ app: any; container: HTMLElement }> = [];

function makeToken(): string {
  const encode = (payload: any) =>
    Buffer.from(JSON.stringify(payload)).toString("base64url");
  return [
    encode({ alg: "none", typ: "JWT" }),
    encode({
      userId: "user-1",
      userName: "alice",
      role: "admin",
      scopes: ["traces", "metrics", "logs"],
      exp: Math.floor(Date.now() / 1000) + 3_600,
    }),
    "signature",
  ].join(".");
}

function mountOptions(
  query: Record<string, string>,
  path: string = "/traces",
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const onFilterChanged = vi.fn();
  const replace = vi.fn().mockResolvedValue(undefined);
  const page = ref<any>(null);
  const route: any = { path, query };
  const app = createApp({
    render: () =>
      h(SearchOptions, { type: "traces", onFilterChanged, ref: page }),
  });
  app.config.globalProperties.$route = route;
  app.config.globalProperties.$router = { replace };
  const pinia = createPinia();
  app.use(pinia);
  setActivePinia(pinia);
  app.mount(container);
  const entry = { app, container };
  mountedApps.push(entry);
  const unmount = () => {
    const index = mountedApps.indexOf(entry);
    if (index !== -1) mountedApps.splice(index, 1);
    app.unmount();
    container.remove();
  };
  return { container, onFilterChanged, replace, vm: page, route, unmount };
}

function emittedQuery(onFilterChanged: any, call = -1) {
  const calls = onFilterChanged.mock.calls;
  const index = call < 0 ? calls.length - 1 : call;
  return new URLSearchParams(calls[index][0].queryString);
}

describe("SearchOptions name round-trip", () => {
  beforeEach(() => {
    localStorage.clear();
    AuthService.saveToken(makeToken());
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    while (mountedApps.length) {
      const { app, container } = mountedApps.pop()!;
      app.unmount();
      container.remove();
    }
  });

  it("reads the exact name from the URL into the query and the chip", () => {
    const { container, onFilterChanged, replace, vm } = mountOptions({
      keywords: "cart",
      name: "GET /cart",
      from: "3600",
      to: "0",
      serviceName: "svc",
    });

    expect(vm.value.name).toBe("GET /cart");
    expect(emittedQuery(onFilterChanged).get("name")).toBe("GET /cart");
    expect(emittedQuery(onFilterChanged).get("keywords")).toBe("cart");
    expect(replace.mock.calls[0][0].query.name).toBe("GET /cart");

    const chip = container.querySelector(".search-chip");
    expect(chip?.textContent).toContain("name:");
    expect(chip?.textContent).toContain("GET /cart");
  });

  it("removes the name from the filters and the URL when the chip is cleared", async () => {
    const { container, onFilterChanged, replace, vm } = mountOptions({
      name: "GET /cart",
      from: "3600",
    });

    (container.querySelector(".search-chip-clear") as HTMLElement).click();
    await vm.value.$nextTick();

    expect(vm.value.name).toBe("");
    expect(container.querySelector(".search-chip")).toBeNull();
    expect(emittedQuery(onFilterChanged).has("name")).toBe(false);
    expect(replace.mock.calls[replace.mock.calls.length - 1][0].query.name).toBe(
      undefined
    );
  });

  it("clears the drilldown name when the user edits the keywords", () => {
    vi.useFakeTimers();
    const { container, onFilterChanged, vm } = mountOptions({
      name: "GET /cart",
      from: "3600",
    });
    const before = onFilterChanged.mock.calls.length;

    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    input.value = "checkout";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    expect(vm.value.name).toBe("");
    vi.advanceTimersByTime(600);
    expect(onFilterChanged.mock.calls.length).toBe(before + 1);
    expect(emittedQuery(onFilterChanged).get("keywords")).toBe("checkout");
    expect(emittedQuery(onFilterChanged).has("name")).toBe(false);
  });

  it("does not render a name chip without a name", () => {
    const { container } = mountOptions({ from: "3600" });
    expect(container.querySelector(".search-chip")).toBeNull();
  });

  it("surfaces a saved-view listing failure as a non-blocking toast", async () => {
    const authSpy = vi
      .spyOn(AuthService, "isAuthenticated")
      .mockReturnValue(true);
    (SavedViewsService.list as any).mockRejectedValueOnce({
      response: { status: 500 },
    });
    const alerts: any[] = [];
    const onAlert = (message: any) => alerts.push(message);
    EventBus.on(EventTypes.ALERT_MESSAGE, onAlert);
    try {
      const { vm } = mountOptions({ from: "3600" });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(vm.value.savedViews).toEqual([]);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].type).toBe("error");
      expect(alerts[0].text).toContain("Saved views unavailable");
      expect(alerts[0].text).toContain("HTTP 500");
    } finally {
      EventBus.off(EventTypes.ALERT_MESSAGE, onAlert);
      authSpy.mockRestore();
    }
  });

  it("does not emit the initial filter change when unauthenticated", () => {
    AuthService.removeToken();
    localStorage.clear();
    const { onFilterChanged, replace } = mountOptions({ from: "3600" });

    expect(onFilterChanged).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("clears a pending debounce on unmount instead of updating the next route", () => {
    vi.useFakeTimers();
    const { container, onFilterChanged, replace, unmount } = mountOptions({
      from: "3600",
    });
    const before = onFilterChanged.mock.calls.length;
    const replaceBefore = replace.mock.calls.length;
    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    input.value = "next";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    unmount();
    vi.advanceTimersByTime(600);

    expect(onFilterChanged.mock.calls.length).toBe(before);
    expect(replace.mock.calls.length).toBe(replaceBefore);
  });

  it("never rewrites another route's query after navigation starts", () => {
    vi.useFakeTimers();
    const { container, onFilterChanged, replace, route } = mountOptions({
      from: "3600",
    });
    const before = onFilterChanged.mock.calls.length;
    const replaceBefore = replace.mock.calls.length;
    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    input.value = "next";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    route.path = "/logs";
    vi.advanceTimersByTime(600);

    expect(onFilterChanged.mock.calls.length).toBe(before);
    expect(replace.mock.calls.length).toBe(replaceBefore);
  });



  it("stops the services auto-refresh on unmount", () => {
    const { unmount } = mountOptions({ from: "3600" });
    const store = ServicesStore();

    expect(store._intervalId).not.toBeNull();
    unmount();

    expect(store._intervalId).toBeNull();
    expect(store._visibilityHandler).toBeNull();
  });});
