// M2 regression: database/driver details must never reach a client on a 5xx
// response, while 4xx validation messages and codes stay actionable.

import { FastifyErrorHandlerRegister } from "@devopsplaybook.io/common-utils";
import Fastify from "fastify";

function buildApp(): ReturnType<typeof Fastify> {
  const app = Fastify({ logger: false });
  FastifyErrorHandlerRegister(app);
  app.register(async (instance) => {
    instance.get("/db-error", async () => {
      const error = new Error(
        "operator does not exist: character varying = integer",
      ) as Error & { code: string };
      error.code = "42883";
      throw error;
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
