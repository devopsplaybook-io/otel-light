import { jwtDecode } from "jwt-decode";

export interface JwtTokenInfo {
  userId: string;
  userName: string;
  role: string;
  scopes: string[];
  exp: number;
  iat?: number;
}

export type UserScope = "traces" | "metrics" | "logs";

const AUTH_TOKEN_KEY = "auth_token";

let _cachedToken: string | null = null;
let _cachedInfo: JwtTokenInfo | null = null;

function decodeToken(token: string): JwtTokenInfo | null {
  try {
    const decoded: any = jwtDecode(token);
    const hasValidExpiry =
      decoded !== null &&
      typeof decoded === "object" &&
      typeof decoded.exp === "number" &&
      Number.isFinite(decoded.exp) &&
      decoded.exp >= Date.now() / 1000;
    if (!hasValidExpiry) {
      localStorage.removeItem(AUTH_TOKEN_KEY);
      _cachedToken = null;
      _cachedInfo = null;
      return null;
    }
    return decoded as JwtTokenInfo;
  } catch {
    return null;
  }
}

function isTokenValid(info: JwtTokenInfo | null, nowMs: number): boolean {
  return (
    info !== null &&
    typeof info.exp === "number" &&
    Number.isFinite(info.exp) &&
    info.exp * 1_000 > nowMs
  );
}

export class AuthService {
  //
  public static isAuthenticated(): boolean {
    return !!AuthService.getToken();
  }

  public static saveToken(token: string): void {
    localStorage.setItem(AUTH_TOKEN_KEY, token);
    const info = decodeToken(token);
    if (!info) {
      AuthService.removeToken();
      return;
    }
    _cachedToken = token;
    _cachedInfo = info;
  }

  public static removeToken(): void {
    localStorage.removeItem(AUTH_TOKEN_KEY);
    _cachedToken = null;
    _cachedInfo = null;
  }

  // Reconciles the cache with localStorage and validates expiry on every read:
  // a logout or renewal in another tab is picked up, and an expired cached
  // token is never handed out.
  private static currentToken(): {
    token: string;
    info: JwtTokenInfo;
  } | null {
    const storedKey = localStorage.getItem(AUTH_TOKEN_KEY);
    const nowMs = Date.now();
    if (!storedKey) {
      _cachedToken = null;
      _cachedInfo = null;
      return null;
    }
    if (storedKey === _cachedToken && isTokenValid(_cachedInfo, nowMs)) {
      return { token: storedKey, info: _cachedInfo as JwtTokenInfo };
    }
    const info = decodeToken(storedKey);
    if (!info || !isTokenValid(info, nowMs)) {
      localStorage.removeItem(AUTH_TOKEN_KEY);
      _cachedToken = null;
      _cachedInfo = null;
      return null;
    }
    _cachedToken = storedKey;
    _cachedInfo = info;
    return { token: storedKey, info };
  }

  public static getToken(): string | null {
    return AuthService.currentToken()?.token ?? null;
  }

  public static getTokenInfo(): JwtTokenInfo | null {
    return AuthService.currentToken()?.info ?? null;
  }

  public static isAdmin(): boolean {
    const info = AuthService.getTokenInfo();
    return info?.role === "admin";
  }

  public static hasScope(scope: UserScope): boolean {
    const info = AuthService.getTokenInfo();
    if (!info) return false;
    if (info.role === "admin") return true;
    return info.scopes?.includes(scope) || false;
  }

  public static getAuthHeader(): any {
    try {
      const token = AuthService.getToken();
      if (token) {
        return {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        };
      } else {
        return {};
      }
    } catch {
      return {};
    }
  }
}
