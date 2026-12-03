import Fastify from "fastify";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

// ---------------------------------------------------------------------------
// Mocks: only the auth helpers and the OTel context are replaced. The DB layer
// stays real so the tests execute the generated SQL against a temporary SQLite
// database seeded through the real migrations (init-0015) — the previous
// version mocked the DB and re-implemented the owner/shared filtering in JS,
// which hid the literal `userId = 1` bug and the placeholder mismatch.
// ---------------------------------------------------------------------------
jest.mock("@devopsplaybook.io/common-utils", () => ({
  ...jest.requireActual("@devopsplaybook.io/common-utils"),
  AuthGetLiveUser: jest.fn(),
  AuthMustBeAuthenticated: jest.fn(),
}));

// Pass-through spy: the real query still runs, but the test can inspect the
// generated SQL and its bound parameters.
jest.mock("../utils-std-ts/DbUtils", () => {
  const actual = jest.requireActual("../utils-std-ts/DbUtils");
  return {
    ...actual,
    DbUtilsQuerySQL: jest.fn(actual.DbUtilsQuerySQL),
  };
});

jest.mock("../OTelContext", () => {
  const span = {
    end: jest.fn(),
    setStatus: jest.fn(),
    addEvent: jest.fn(),
    setAttribute: jest.fn(),
    setAttributes: jest.fn(),
  };
  const tracer = { startSpan: () => span };
  const logger = {
    createModuleLogger: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    }),
    initOTel: jest.fn(),
  };
  return {
    OTelTracer: () => tracer,
    OTelLogger: () => logger,
    OTelMeter: () => undefined,
    OTelSetTracer: jest.fn(),
    OTelSetMeter: jest.fn(),
    OTelRequestSpan: () => span,
  };
});

import {
  AuthGetLiveUser,
  AuthMustBeAuthenticated,
} from "@devopsplaybook.io/common-utils";
import {
  convertToPostgresPlaceholders,
  DbUtilsExecSQL,
  DbUtilsInit,
  DbUtilsQuerySQL,
  DbUtilsSetOTel,
} from "../utils-std-ts/DbUtils";
import { OTelLogger, OTelTracer } from "../OTelContext";
import { SavedViewsRoutes } from "./SavedViewsRoutes";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const OWNER = { id: "user-owner", role: "user" as const, scopes: [] };
const OTHER = { id: "user-other", role: "user" as const, scopes: [] };

const INSERT_VIEW = `INSERT INTO saved_views (id, userId, name, signalType, query, shared, dateCreated, dateUpdated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

function testSpan(): Loose {
  return OTelTracer().startSpan("test");
}

function sendUnauthenticated(res: Loose): void {
  res
    .status(401)
    .send({ error: "Authentication Required", code: "UNAUTHENTICATED" });
  throw new Error("Authentication Required");
}

function mockAuthUser(
  user: { id: string; role: "admin" | "user"; scopes: string[] } | null,
): void {
  (AuthGetLiveUser as jest.Mock).mockResolvedValue(user);
  (AuthMustBeAuthenticated as jest.Mock).mockImplementation(
    async (_req: unknown, res: Loose) => {
      if (!user) {
        sendUnauthenticated(res);
      }
    },
  );
}

describe("SavedViewsRoutes (real sqlite)", () => {
  let fastify: ReturnType<typeof Fastify>;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "otel-light-savedviews-"));
    DbUtilsSetOTel(OTelTracer(), OTelLogger());
    await DbUtilsInit(
      testSpan(),
      { DATA_DIR: dataDir, DATABASE_TYPE: "sqlite" } as unknown as Parameters<
        typeof DbUtilsInit
      >[1],
      path.join(__dirname, "../../sql/sqlite"),
    );

    fastify = Fastify();
    await fastify.register(new SavedViewsRoutes().getRoutes, {
      prefix: "/api/saved-views",
    });
    await fastify.ready();
  });

  afterAll(async () => {
    await fastify.close();
    await fs.remove(dataDir);
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockAuthUser(OWNER);
    await DbUtilsExecSQL(testSpan(), "DELETE FROM saved_views", []);
  });

  const seedView = async (overrides: Loose = {}): Promise<Loose> => {
    const view = {
      id: "view-1",
      userId: OWNER.id,
      name: "Errors",
      signalType: "logs",
      query: "severity=error&from=1",
      shared: 0,
      dateCreated: "2026-01-01T00:00:00.000Z",
      dateUpdated: "2026-01-01T00:00:00.000Z",
      ...overrides,
    };
    await DbUtilsExecSQL(testSpan(), INSERT_VIEW, [
      view.id,
      view.userId,
      view.name,
      view.signalType,
      view.query,
      view.shared,
      view.dateCreated,
      view.dateUpdated,
    ]);
    return view;
  };

  const listCalls = (): Loose[] =>
    (DbUtilsQuerySQL as jest.Mock).mock.calls.filter((call) =>
      String(call[1]).includes("FROM saved_views WHERE ("),
    );

  const countRows = async (): Promise<number> => {
    const rows = await DbUtilsQuerySQL(
      testSpan(),
      "SELECT COUNT(*) AS c FROM saved_views",
      [],
    );
    return Number(rows[0].c);
  };

  it("requires authentication for every endpoint", async () => {
    mockAuthUser(null);
    for (const request of [
      { method: "GET" as const, url: "/api/saved-views" },
      {
        method: "POST" as const,
        url: "/api/saved-views",
        payload: { name: "x", signalType: "logs", query: "" },
      },
      { method: "PATCH" as const, url: "/api/saved-views/view-1", payload: {} },
      { method: "DELETE" as const, url: "/api/saved-views/view-1" },
    ]) {
      const res = await fastify.inject(request);
      expect(res.statusCode).toBe(401);
    }
  });

  it("lists the caller's own views and shared views, never other users' private views", async () => {
    await seedView({ id: "own-private", name: "A own private" });
    await seedView({ id: "own-shared", name: "B own shared", shared: 1 });
    await seedView({
      id: "other-shared",
      userId: OTHER.id,
      name: "C other shared",
      shared: 1,
    });
    await seedView({
      id: "other-private",
      userId: OTHER.id,
      name: "D other private",
    });
    // A private view whose owner id is literally "1": it must never leak to
    // every authenticated caller (the buggy query used the literal `= 1`).
    await seedView({
      id: "leak-user-1",
      userId: "1",
      name: "E leak",
      shared: 0,
    });

    const res = await fastify.inject({ method: "GET", url: "/api/saved-views" });
    expect(res.statusCode).toBe(200);
    expect(
      res
        .json()
        .views.map((view: Loose) => view.id)
        .sort(),
    ).toEqual(["other-shared", "own-private", "own-shared"]);

    const calls = listCalls();
    expect(calls).toHaveLength(1);
    const sql = String(calls[0][1]);
    const params = calls[0][2] as unknown[];
    expect(params).toEqual([OWNER.id]);
    expect((sql.match(/\?/g) || []).length).toBe(1);
    expect(sql).not.toMatch(/userId"?\s*=\s*1/);
    // On PostgreSQL the same `?` is rewritten to `$1` and the VARCHAR userId
    // column is compared to a bound text parameter (no integer literal).
    expect(convertToPostgresPlaceholders(sql)).toContain("userId = $1");
  });

  it("filters by signalType without shifting the bound parameters", async () => {
    await seedView({ id: "own-logs", name: "A own logs", signalType: "logs" });
    await seedView({
      id: "own-traces",
      name: "B own traces",
      signalType: "traces",
    });
    await seedView({
      id: "other-shared-traces",
      userId: OTHER.id,
      name: "C shared traces",
      signalType: "traces",
      shared: 1,
    });
    await seedView({
      id: "other-shared-logs",
      userId: OTHER.id,
      name: "D shared logs",
      signalType: "logs",
      shared: 1,
    });
    await seedView({
      id: "other-private-traces",
      userId: OTHER.id,
      name: "E other private traces",
      signalType: "traces",
    });

    const ok = await fastify.inject({
      method: "GET",
      url: "/api/saved-views?signalType=traces",
    });
    expect(ok.statusCode).toBe(200);
    expect(
      ok
        .json()
        .views.map((view: Loose) => view.id)
        .sort(),
    ).toEqual(["other-shared-traces", "own-traces"]);

    const calls = listCalls();
    expect(calls).toHaveLength(1);
    const sql = String(calls[0][1]);
    const params = calls[0][2] as unknown[];
    expect(params).toEqual([OWNER.id, "traces"]);
    expect((sql.match(/\?/g) || []).length).toBe(2);
    expect(sql).toContain("signalType = ?");
    expect(convertToPostgresPlaceholders(sql)).toContain("signalType = $2");

    const bad = await fastify.inject({
      method: "GET",
      url: "/api/saved-views?signalType=metrics",
    });
    expect(bad.statusCode).toBe(400);
  });

  it("creates a private view by default and a shared view when asked", async () => {
    const created = await fastify.inject({
      method: "POST",
      url: "/api/saved-views",
      payload: { name: " Slow checkout ", signalType: "traces", query: "a=1" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().view).toMatchObject({
      userId: OWNER.id,
      name: "Slow checkout",
      shared: false,
    });
    const createdId = created.json().view.id as string;
    const stored = await DbUtilsQuerySQL(
      testSpan(),
      "SELECT * FROM saved_views WHERE id = ?",
      [createdId],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].userId).toBe(OWNER.id);
    expect(Number(stored[0].shared)).toBe(0);

    const shared = await fastify.inject({
      method: "POST",
      url: "/api/saved-views",
      payload: {
        name: "Team view",
        signalType: "logs",
        query: "",
        shared: true,
      },
    });
    expect(shared.statusCode).toBe(201);
    expect(shared.json().view.shared).toBe(true);
    const sharedStored = await DbUtilsQuerySQL(
      testSpan(),
      "SELECT * FROM saved_views WHERE name = ?",
      ["Team view"],
    );
    expect(Number(sharedStored[0].shared)).toBe(1);

    const list = await fastify.inject({
      method: "GET",
      url: "/api/saved-views",
    });
    expect(list.statusCode).toBe(200);
    expect(
      list
        .json()
        .views.map((view: Loose) => view.name)
        .sort(),
    ).toEqual(["Slow checkout", "Team view"]);
  });

  it("validates the create payload without touching the database", async () => {
    const cases = [
      { name: "", signalType: "logs", query: "" },
      { name: "x", signalType: "metrics", query: "" },
      { name: "x", signalType: "logs", query: {} },
      { name: "x", signalType: "logs", query: "", shared: "yes" },
      { name: "x".repeat(101), signalType: "logs", query: "" },
    ];
    for (const payload of cases) {
      const res = await fastify.inject({
        method: "POST",
        url: "/api/saved-views",
        payload,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    }
    expect(await countRows()).toBe(0);
  });

  it("renames and shares only the owner's own view", async () => {
    await seedView({ id: "view-own" });
    await seedView({ id: "view-other", userId: OTHER.id });

    const renamed = await fastify.inject({
      method: "PATCH",
      url: "/api/saved-views/view-own",
      payload: { name: "Errors 500", shared: true },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().view).toMatchObject({
      name: "Errors 500",
      shared: true,
    });
    const stored = await DbUtilsQuerySQL(
      testSpan(),
      "SELECT * FROM saved_views WHERE id = ?",
      ["view-own"],
    );
    expect(stored[0].name).toBe("Errors 500");
    expect(Number(stored[0].shared)).toBe(1);

    const forbidden = await fastify.inject({
      method: "PATCH",
      url: "/api/saved-views/view-other",
      payload: { name: "Hijack" },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().code).toBe("FORBIDDEN");

    const missing = await fastify.inject({
      method: "PATCH",
      url: "/api/saved-views/nope",
      payload: { name: "Hijack" },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("deletes only the owner's view", async () => {
    await seedView({ id: "view-own" });
    await seedView({ id: "view-other", userId: OTHER.id });

    const forbidden = await fastify.inject({
      method: "DELETE",
      url: "/api/saved-views/view-other",
    });
    expect(forbidden.statusCode).toBe(403);

    const deleted = await fastify.inject({
      method: "DELETE",
      url: "/api/saved-views/view-own",
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true });

    const remaining = await DbUtilsQuerySQL(
      testSpan(),
      "SELECT id FROM saved_views ORDER BY id",
      [],
    );
    expect(remaining.map((row: Loose) => row.id)).toEqual(["view-other"]);
  });
});
