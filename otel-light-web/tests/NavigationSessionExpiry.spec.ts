import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/SessionRenewal", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, SessionRenewalRefresh: vi.fn() };
});

import { createPinia, setActivePinia } from "pinia";
import Navigation from "../components/Navigation.vue";
import { AuthService } from "~~/services/AuthService";
import { AuthenticationStore } from "~~/stores/AuthenticationStore";
import { EventBus, EventTypes } from "~~/services/EventBus";
import { SESSION_EXPIRED_MESSAGE } from "~~/services/AuthInterceptor";
import { SessionRenewalRefresh } from "~~/services/SessionRenewal";

const mockedRefresh = vi.mocked(SessionRenewalRefresh);

function makeToken(expSeconds: number): string {
  const encode = (payload: any) =>
    Buffer.from(JSON.stringify(payload)).toString("base64url");
  return [
    encode({ alg: "none", typ: "JWT" }),
    encode({
      userId: "user-1",
      userName: "alice",
      role: "admin",
      scopes: ["traces", "metrics", "logs"],
      iat: expSeconds - 3_600,
      exp: expSeconds,
    }),
    "signature",
  ].join(".");
}

function makeContext(routePath = "/traces") {
  const push = vi.fn();
  return {
    push,
    context: {
      _renewTimer: null,
      $route: { path: routePath },
      $router: { push },
      ...Navigation.methods,
    } as any,
  };
}

const alerts: any[] = [];
const onAlert = (message: any) => alerts.push(message);

describe("Navigation session expiry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    AuthService.removeToken();
    alerts.length = 0;
    EventBus.on(EventTypes.ALERT_MESSAGE, onAlert);
    setActivePinia(createPinia());
    (globalThis as any).AuthenticationStore = AuthenticationStore;
  });

  afterEach(() => {
    EventBus.off(EventTypes.ALERT_MESSAGE, onAlert);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("signs out and redirects when renewing an expired token", async () => {
    const expiredSeconds = Math.floor(Date.now() / 1000) - 10;
    localStorage.setItem("auth_token", makeToken(expiredSeconds));
    const store = AuthenticationStore();
    store.isAuthenticated = true;
    const { context, push } = makeContext();

    await Navigation.methods.renewSession.call(context);

    expect(mockedRefresh).not.toHaveBeenCalled();
    expect(store.isAuthenticated).toBe(false);
    expect(AuthService.getToken()).toBeNull();
    expect(push).toHaveBeenCalledWith("/settings/profile");
    expect(alerts).toEqual([
      { type: "error", text: SESSION_EXPIRED_MESSAGE },
    ]);
  });

  it("signs out and redirects when the server rejects the renewal", async () => {
    AuthService.saveToken(makeToken(Math.floor(Date.now() / 1000) + 3_600));
    const store = AuthenticationStore();
    store.isAuthenticated = true;
    mockedRefresh.mockRejectedValueOnce({ response: { status: 401 } });
    const { context, push } = makeContext();

    await Navigation.methods.renewSession.call(context);

    expect(store.isAuthenticated).toBe(false);
    expect(AuthService.getToken()).toBeNull();
    expect(push).toHaveBeenCalledWith("/settings/profile");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].text).toBe(SESSION_EXPIRED_MESSAGE);
  });

  it("signs out when a transient renewal failure happens after expiry", async () => {
    AuthService.saveToken(makeToken(Math.floor(Date.now() / 1000) + 3_600));
    const store = AuthenticationStore();
    store.isAuthenticated = true;
    mockedRefresh.mockImplementationOnce(async () => {
      localStorage.removeItem("auth_token");
      throw new Error("network down");
    });
    const { context, push } = makeContext();

    await Navigation.methods.renewSession.call(context);

    expect(store.isAuthenticated).toBe(false);
    expect(push).toHaveBeenCalledWith("/settings/profile");
    expect(alerts).toHaveLength(1);
  });

  it("keeps a valid session and retries after a transient renewal failure", async () => {
    vi.useFakeTimers();
    AuthService.saveToken(makeToken(Math.floor(Date.now() / 1000) + 3_600));
    const store = AuthenticationStore();
    store.isAuthenticated = true;
    mockedRefresh.mockRejectedValueOnce(new Error("network down"));
    const { context, push } = makeContext();

    await Navigation.methods.renewSession.call(context);

    expect(store.isAuthenticated).toBe(true);
    expect(push).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(0);
    expect(context._renewTimer).not.toBeNull();
    Navigation.methods.clearRenewal.call(context);
  });

  it("does not redirect again when already on the profile page", async () => {
    const store = AuthenticationStore();
    store.isAuthenticated = true;
    const { context, push } = makeContext("/settings/profile");

    Navigation.methods.renewIfDue.call(context);

    expect(store.isAuthenticated).toBe(false);
    expect(push).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(1);
  });

  it("does not fetch data or redirect when no session is active", () => {
    const { context, push } = makeContext();

    Navigation.methods.renewIfDue.call(context);

    expect(push).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(0);
  });
});
