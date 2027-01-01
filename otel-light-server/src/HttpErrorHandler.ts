import { FastifyErrorHandlerRegister } from "@devopsplaybook.io/common-utils";
import { FastifyInstance } from "fastify";

// PostgreSQL SQLSTATE 57014 covers statement_timeout (and other query
// cancellations); driver errors may only carry the message.
export function DbErrorIsStatementTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === "57014") {
    return true;
  }
  return (
    typeof record.message === "string" &&
    /statement timeout/i.test(record.message)
  );
}

// Keeps the shared common-utils error handler behavior (4xx actionable,
// 5xx generic) and adds a specific 504 response for database statement
// timeouts so clients can distinguish a too-expensive query from a crash.
export function HttpErrorHandlerRegister(fastify: FastifyInstance): void {
  FastifyErrorHandlerRegister(fastify);
  const fallback = fastify.errorHandler;
  fastify.setErrorHandler((error, request, reply) => {
    if (reply.sent) {
      return;
    }
    if (DbErrorIsStatementTimeout(error)) {
      request.log.error({ err: error }, "Database statement timeout");
      reply.status(504).send({
        statusCode: 504,
        error: "Gateway Timeout",
        code: "DB_STATEMENT_TIMEOUT",
        message:
          "The database query timed out (statement timeout). Narrow the requested time range or increase DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS.",
      });
      return;
    }
    return fallback(error, request, reply);
  });
}
