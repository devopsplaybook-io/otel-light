import axios from "axios";
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { AuthService } from "../services/AuthService";
import { AuthenticationStore } from "../stores/AuthenticationStore";
import {
  AuthInstallUnauthorizedInterceptor,
  AuthShouldHandleUnauthorized,
  AuthUrlIsExempt,
  ExpireSessionIfActive,
  SESSION_EXPIRED_MESSAGE,
} from "../services/AuthInterceptor";
import { EventBus, EventTypes } from "../services/EventBus";

function makeToken(userId = "u-1"): string {
  const encode = (payload: any) =>
    Buffer.from(JSON.stringify(payload)).toString("base64url");
  return [
    encode({ alg: "none", typ: "JWT" }),
    encode({
      userId,
      userName: "alice",
      role: "admin",
      scopes: ["traces", "metrics", "logs"],
      exp: Math.floor(Date.now() / 1000) + 3_600,
    }),
    "signature",
  ].join(".");
}

function unauthorizedAdapter(config: any): Promise<never> {
  const response = {
    status: 401,
    statusText: "Unauthorized",
    headers: {},
    config,
    data: {},
  };
  const error: any = new axios.AxiosError(
    "Request failed with status code 401",
    "ERR_BAD_REQUEST",
    config,
    null,
    response,
  );
  return Promise.reject(error);
}

describe("AuthInterceptor helpers", () => {
  it("recognizes session endpoint paths", () => {
    expect(AuthUrlIsExempt("/api/users/session")).toBe(true);
    expect(AuthUrlIsExempt("/api/users/session/refresh")).toBe(true);
    expect(AuthUrlIsExempt("/api/analytics/logs?from=3600")).toBe(false);
    expect(AuthUrlIsExempt(undefined)).toBe(false);
  });

  it("only handles 401 responses outside the session endpoints", () => {
    expect(
      AuthShouldHandleUnauthorized({
        response: { status: 401 },
        config: { url: "/api/analytics/logs" },
      }),
    ).toBe(true);
    expect(
      AuthShouldHandleUnauthorized({
        response: { status: 403 },
        config: { url: "/api/analytics/logs" },
      }),
    ).toBe(false);
    expect(
      AuthShouldHandleUnauthorized({
        response: { status: 500 },
        config: { url: "/api/analytics/logs" },
      }),
    ).toBe(false);
    expect(
      AuthShouldHandleUnauthorized({
        response: { status: 401 },
        config: { url: "/api/users/session" },
      }),
    ).toBe(false);
    expect(
      AuthShouldHandleUnauthorized({
        response: { status: 401 },
        config: { url: "/api/users/session/refresh" },
      }),
    ).toBe(false);
  });
});

describe("ExpireSessionIfActive", () => {
  beforeEach(() => {
    localStorage.clear();
    AuthService.removeToken();
    setActivePinia(createPinia());
  });

  it("signs out an active session once and notifies the user", () => {
    AuthService.saveToken(makeToken());
    const store = AuthenticationStore();
    store.isAuthenticated = true;
    store.userId = "u-1";
    const alerts: any[] = [];
    const onAlert = (message: any) => alerts.push(message);
    EventBus.on(EventTypes.ALERT_MESSAGE, onAlert);
    try {
      expect(ExpireSessionIfActive()).toBe(true);
      expect(store.isAuthenticated).toBe(false);
      expect(AuthService.getToken()).toBeNull();
      expect(alerts).toEqual([
        { type: "error", text: SESSION_EXPIRED_MESSAGE },
      ]);

      expect(ExpireSessionIfActive()).toBe(false);
      expect(alerts).toHaveLength(1);
    } finally {
      EventBus.off(EventTypes.ALERT_MESSAGE, onAlert);
    }
  });

  it("is a no-op when already signed out", () => {
    const alerts: any[] = [];
    const onAlert = (message: any) => alerts.push(message);
    EventBus.on(EventTypes.ALERT_MESSAGE, onAlert);
    try {
      expect(ExpireSessionIfActive()).toBe(false);
      expect(alerts).toHaveLength(0);
    } finally {
      EventBus.off(EventTypes.ALERT_MESSAGE, onAlert);
    }
  });
});

describe("AuthInstallUnauthorizedInterceptor", () => {
  beforeEach(() => {
    localStorage.clear();
    AuthService.removeToken();
    setActivePinia(createPinia());
  });

  it("handles a 401 once per concurrent burst and ignores login failures", async () => {
    AuthService.saveToken(makeToken());
    const store = AuthenticationStore();
    store.isAuthenticated = true;
    let expired = 0;
    const remove = AuthInstallUnauthorizedInterceptor(() => {
      if (ExpireSessionIfActive()) expired++;
    });
    try {
      await Promise.allSettled([
        axios.get("/api/analytics/logs", { adapter: unauthorizedAdapter }),
        axios.get("/api/analytics/traces", { adapter: unauthorizedAdapter }),
      ]);
      expect(expired).toBe(1);
      expect(store.isAuthenticated).toBe(false);

      await expect(
        axios.post("/api/users/session", {}, {
          adapter: unauthorizedAdapter,
        }),
      ).rejects.toBeTruthy();
      expect(expired).toBe(1);
    } finally {
      remove();
    }
  });
});
