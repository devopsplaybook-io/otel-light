import axios from "axios";
import { AuthService } from "~~/services/AuthService";
import { AuthenticationStore } from "~~/stores/AuthenticationStore";
import { EventBus, EventTypes } from "~~/services/EventBus";

const AUTH_EXEMPT_PATH_SUFFIXES = ["/users/session", "/users/session/refresh"];

export const SESSION_EXPIRED_MESSAGE =
  "Your session has expired. Please sign in again.";

export function AuthUrlIsExempt(url: unknown): boolean {
  if (typeof url !== "string") return false;
  const path = url.split("?")[0];
  return AUTH_EXEMPT_PATH_SUFFIXES.some(
    (suffix) => path === suffix || path.endsWith(suffix),
  );
}

export function AuthShouldHandleUnauthorized(error: any): boolean {
  return (
    error?.response?.status === 401 && !AuthUrlIsExempt(error?.config?.url)
  );
}

// Signs out an active session and notifies the user. Returns false (no-op)
// when the session is already signed out, so concurrent 401 responses only
// trigger a single sign-out/redirect.
export function ExpireSessionIfActive(): boolean {
  const store = AuthenticationStore();
  if (!store.isAuthenticated && !AuthService.getToken()) {
    return false;
  }
  store.signOut();
  EventBus.emit(EventTypes.ALERT_MESSAGE, {
    type: "error",
    text: SESSION_EXPIRED_MESSAGE,
  });
  return true;
}

export function AuthInstallUnauthorizedInterceptor(
  onUnauthorized: (error: any) => void,
): () => void {
  const interceptorId = axios.interceptors.response.use(
    (response) => response,
    (error) => {
      if (AuthShouldHandleUnauthorized(error)) {
        onUnauthorized(error);
      }
      return Promise.reject(error);
    },
  );
  return () => axios.interceptors.response.eject(interceptorId);
}
