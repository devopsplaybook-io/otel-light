import * as nodeFs from "fs";
import * as os from "os";
import * as path from "path";
import Fastify, { FastifyInstance } from "fastify";
import {
  AuthInit,
  AuthSetOTel,
  DbUtilsGetDatabase,
  DbUtilsInit,
  DbUtilsSetOTel,
  UsersApiTokensDataSetOTel,
  UsersDataSetOTel,
  UsersRoutes,
} from "@devopsplaybook.io/common-utils";
import { RateLimitsInit } from "./RateLimits";

const mockSpan = {
  setAttribute: jest.fn(),
  setAttributes: jest.fn(),
  addEvent: jest.fn(),
  setStatus: jest.fn(),
  end: jest.fn(),
};
const mockTracer = { startSpan: jest.fn(() => mockSpan) } as never;
const mockModuleLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};
const mockStandardLogger = {
  createModuleLogger: jest.fn(() => mockModuleLogger),
} as never;

const JWT_KEY =
  "9f2c4d6e8a0b1c3d5e7f9a1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e1f3a5b7c9d";

let baseDir: string;
let app: FastifyInstance | undefined;

function closeCurrentDb(): void {
  const db = DbUtilsGetDatabase() as unknown as
    | { close: () => void }
    | undefined;
  try {
    db?.close();
  } catch {
    // already closed
  }
}

async function boot(rateLimits: {
  loginMax: number;
  loginIpMax: number;
  windowSeconds: number;
}): Promise<void> {
  baseDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), "login-rate-limit-"));

  DbUtilsSetOTel(mockTracer, mockStandardLogger);
  AuthSetOTel(mockTracer);
  UsersDataSetOTel(mockTracer);
  UsersApiTokensDataSetOTel(mockTracer);

  await DbUtilsInit(
    undefined as never,
    { DATABASE_TYPE: "sqlite", DATA_DIR: path.join(baseDir, "data") } as never,
    path.join(__dirname, "../sql/sqlite"),
  );

  await AuthInit(
    undefined as never,
    {
      JWT_KEY,
      JWT_VALIDITY_DURATION: 3600,
      DATABASE_TYPE: "sqlite",
      AUTH_RATE_LIMIT_LOGIN_MAX: rateLimits.loginMax,
      AUTH_RATE_LIMIT_LOGIN_IP_MAX: rateLimits.loginIpMax,
      AUTH_RATE_LIMIT_WINDOW_SECONDS: rateLimits.windowSeconds,
    } as never,
    ["traces", "metrics", "logs"],
  );

  app = Fastify();
  // Production ordering: the host registers the shared @fastify/rate-limit
  // plugin, then common-utils UsersRoutes reuses it.
  await RateLimitsInit(app, {
    INGESTION_RATE_LIMIT_MAX: 0,
    INGESTION_RATE_LIMIT_WINDOW_SECONDS: 60,
  });
  await app.register(new UsersRoutes().getRoutes, { prefix: "/api/users" });
  await app.ready();

  const created = await app.inject({
    method: "POST",
    url: "/api/users/",
    payload: { name: "root", password: "root-pass" },
  });
  expect(created.statusCode).toBe(201);
}

function loginAttempt(payload: {
  name: string;
  password: string;
  ip?: string;
}) {
  return app!.inject({
    method: "POST",
    url: "/api/users/session",
    payload: { name: payload.name, password: payload.password },
    remoteAddress: payload.ip,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  closeCurrentDb();
  if (baseDir) nodeFs.rmSync(baseDir, { recursive: true, force: true });
});

describe("login rate limiting via common-utils AUTH_RATE_LIMIT_* (M1)", () => {
  it("limits per IP + username with AUTH_RATE_LIMIT_LOGIN_MAX", async () => {
    await boot({ loginMax: 2, loginIpMax: 0, windowSeconds: 60 });

    expect(
      (
        await loginAttempt({
          name: "root",
          password: "wrong-password",
          ip: "203.0.113.5",
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await loginAttempt({
          name: "root",
          password: "wrong-password",
          ip: "203.0.113.5",
        })
      ).statusCode,
    ).toBe(401);

    const limited = await loginAttempt({
      name: "root",
      password: "wrong-password",
      ip: "203.0.113.5",
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect(limited.json()).toMatchObject({
      statusCode: 429,
      error: "Too Many Requests",
      code: "RATE_LIMITED",
    });
    expect(limited.json().message).toContain("Rate limit exceeded");

    // A different username from the same IP has its own bucket.
    expect(
      (
        await loginAttempt({
          name: "other-user",
          password: "wrong-password",
          ip: "203.0.113.5",
        })
      ).statusCode,
    ).toBe(401);

    // Same username from a different IP has its own bucket.
    expect(
      (
        await loginAttempt({
          name: "root",
          password: "wrong-password",
          ip: "198.51.100.7",
        })
      ).statusCode,
    ).toBe(401);
  });

  it("limits rotating usernames per IP with AUTH_RATE_LIMIT_LOGIN_IP_MAX", async () => {
    await boot({ loginMax: 100, loginIpMax: 2, windowSeconds: 60 });

    expect(
      (
        await loginAttempt({
          name: "user-a",
          password: "wrong-password",
          ip: "203.0.113.9",
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await loginAttempt({
          name: "user-b",
          password: "wrong-password",
          ip: "203.0.113.9",
        })
      ).statusCode,
    ).toBe(401);

    const limited = await loginAttempt({
      name: "user-c",
      password: "wrong-password",
      ip: "203.0.113.9",
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe("RATE_LIMITED");

    // Another IP is unaffected by the per-IP cap.
    expect(
      (
        await loginAttempt({
          name: "user-d",
          password: "wrong-password",
          ip: "203.0.113.10",
        })
      ).statusCode,
    ).toBe(401);
  });

  it("never rate limits logins when both AUTH limits are 0", async () => {
    await boot({ loginMax: 0, loginIpMax: 0, windowSeconds: 60 });

    for (let i = 0; i < 15; i++) {
      const res = await loginAttempt({
        name: "root",
        password: "wrong-password",
        ip: "203.0.113.5",
      });
      expect(res.statusCode).toBe(401);
    }
  });
});
