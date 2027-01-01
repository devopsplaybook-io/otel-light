// M2 regression: database/driver details must never reach a client on a 5xx
// response, while 4xx validation messages and codes stay actionable.

import Fastify from "fastify";
import { DbErrorIsStatementTimeout, HttpErrorHandlerRegister } from "./HttpErrorHandler";

function buildApp(): ReturnType<typeof Fastify> {
  const app = Fastify({ logger: false });
  HttpErrorHandlerRegister(app);
  app.register(async (instance) => {
    instance.get("/db-error", async () => {
      const error = new Error(
        "operator does not exist: character varying = integer",
      ) as Error & { code: string };
      error.code = "42883";
      throw error;
    });
    instance.get("/statement-timeout", async () => {
      const error = new Error(
        "canceling statement due to statement timeout",
      ) as Error & { code: string };
      error.code = "57014";
      throw error;
    });
    instance.get("/statement-timeout-message", async () => {
      throw new Error("ERROR: statement timeout exceeded");
    });
    instance.get("/validation-error", async () => {
      const error = new Error("limit must be an integer") as Error & {
        statusCode: number;
        code: string;
      };
      error.statusCode = 400;
      error.code = "FST_ERR_VALIDATION";
      throw error;
    });
  });
  return app;
}

describe("HTTP error handler (M2)", () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("returns a generic 500 without the driver code or SQL text", async () => {
    const res = await app.inject({ method: "GET", url: "/db-error" });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      statusCode: 500,
      error: "Internal Server Error",
      message: "Internal Server Error",
    });
    expect(res.json().code).toBeUndefined();
    expect(res.body).not.toContain("42883");
    expect(res.body).not.toContain(
      "operator does not exist: character varying = integer",
    );
  });

  it("maps a PostgreSQL statement timeout (SQLSTATE 57014) to 504", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/statement-timeout",
    });

    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({
      statusCode: 504,
      error: "Gateway Timeout",
      code: "DB_STATEMENT_TIMEOUT",
      message:
        "The database query timed out (statement timeout). Narrow the requested time range or increase DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS.",
    });
    expect(res.json().message).toContain("statement timeout");
  });

  it("maps statement-timeout error messages even without the SQLSTATE", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/statement-timeout-message",
    });
    expect(res.statusCode).toBe(504);
    expect(res.json().code).toBe("DB_STATEMENT_TIMEOUT");
  });

  it("recognizes timeout errors by code or message", () => {
    expect(DbErrorIsStatementTimeout({ code: "57014" })).toBe(true);
    expect(
      DbErrorIsStatementTimeout(
        new Error("canceling statement due to statement timeout"),
      ),
    ).toBe(true);
    expect(DbErrorIsStatementTimeout({ code: "42883" })).toBe(false);
    expect(DbErrorIsStatementTimeout(new Error("boom"))).toBe(false);
    expect(DbErrorIsStatementTimeout(null)).toBe(false);
  });

  it("keeps the message and code of a 4xx validation error", async () => {
    const res = await app.inject({ method: "GET", url: "/validation-error" });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      statusCode: 400,
      error: "Bad Request",
      message: "limit must be an integer",
      code: "FST_ERR_VALIDATION",
    });
  });
});
