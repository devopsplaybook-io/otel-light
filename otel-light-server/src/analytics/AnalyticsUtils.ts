import { Span } from "@opentelemetry/sdk-trace";
import * as util from "util";
import * as zlib from "zlib";
import { Config } from "../Config";
import { OTelTracer } from "../OTelContext";

const gzip = util.promisify(zlib.gzip);
const deflate = util.promisify(zlib.deflate);
const brotliCompress = util.promisify(zlib.brotliCompress);

export async function AnalyticsUtilsInit(
  context: Span,
  configIn: Config,
): Promise<void> {
  const span = OTelTracer().startSpan("AnalyticsUtilsInit", context);

  AnalyticsUtilsResultLimitMetrics = AnalyticsUtilsSanitizeResultLimit(
    configIn.ANALYTICS_UTILS_RESULT_LIMIT_METRICS,
  );
  span.end();
}

export function AnalyticsUtilsSanitizeResultLimit(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return 10000;
  }
  return Math.trunc(numeric);
}

export function AnalyticsUtilsGetDefaultFromTime(): number {
  return (Date.now() - 10 * 60 * 1000) * 1_000_000;
}

export function AnalyticsUtilsGetDefaultFromTime24h(): number {
  return (Date.now() - 24 * 60 * 60 * 1000) * 1_000_000;
}

// Escape LIKE metacharacters so user text matches literally. Same convention
// as the retention rules in Maintenance.ts: every LIKE site must add
// `ESCAPE '\'` for these escapes to take effect.
export function AnalyticsUtilsEscapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function AnalyticsUtilsParsePositiveInt(
  value: unknown,
  max: number,
): number | null {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 1) {
      return null;
    }
    return Math.min(value, max);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return null;
    }
    return Math.min(parsed, max);
  }
  return null;
}

export const ANALYTICS_MAX_OFFSET = 1_000_000;

// Offset must be a non-negative integer. Everything else (negative, decimal,
// non-numeric, arrays, SQL fragments) returns null so the route can answer 400
// instead of interpolating or binding an unexpected value.
export function AnalyticsUtilsParseOffset(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return 0;
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const parsed = Number(value);
  if (
    !Number.isInteger(parsed) ||
    parsed < 0 ||
    parsed > ANALYTICS_MAX_OFFSET
  ) {
    return null;
  }
  return parsed;
}

// Strict nanosecond timestamp parser for query-string parameters.
//   undefined -> parameter absent
//   number    -> valid finite numeric value (nanosecond doubles exceed
//                Number.MAX_SAFE_INTEGER, so finite decimals are accepted)
//   null      -> invalid value (non-numeric, non-finite, array/object/bool)
export function AnalyticsUtilsParseTimeParam(
  value: unknown,
): number | null | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export type AnalyticsTimeParamsResult =
  | { error: "Invalid from/to" }
  | { from?: number; to?: number };

export function AnalyticsUtilsValidateTimeParams(
  fromRaw: unknown,
  toRaw: unknown,
): AnalyticsTimeParamsResult {
  const from = AnalyticsUtilsParseTimeParam(fromRaw);
  const to = AnalyticsUtilsParseTimeParam(toRaw);
  if (from === null || to === null) {
    return { error: "Invalid from/to" };
  }
  return { from, to };
}

// Watches the request/reply lifecycle so handlers can short-circuit follow-up
// queries when the client has already aborted. A SQLite query is synchronous
// and cannot be cancelled mid-flight; on PostgreSQL the server-side bound is
// the pool `statement_timeout` (DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS).
export function AnalyticsRequestAbortWatcher(
  req: unknown,
  res: unknown,
): { isAborted(): boolean } {
  let aborted = false;
  const markAborted = () => {
    const raw = (res as { raw?: { writableEnded?: boolean } })?.raw;
    if (!raw?.writableEnded) {
      aborted = true;
    }
  };
  const reqRaw = (req as { raw?: { once?: (event: string, cb: () => void) => void } })
    ?.raw;
  const resRaw = (
    res as { raw?: { once?: (event: string, cb: () => void) => void } }
  )?.raw;
  reqRaw?.once?.("aborted", markAborted);
  resRaw?.once?.("close", markAborted);
  return {
    isAborted: () => {
      if (aborted) {
        return true;
      }
      const raw = (res as { raw?: { destroyed?: boolean; writableEnded?: boolean } })
        ?.raw;
      return raw?.destroyed === true && !raw?.writableEnded;
    },
  };
}

export async function AnalyticsUtilsCompressJson(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jsonData: any,
  method = "gzip",
): Promise<string> {
  const jsonString = JSON.stringify(jsonData);
  let compressedBuffer;
  switch (method) {
    case "deflate":
      compressedBuffer = await deflate(jsonString);
      break;
    case "brotli":
      compressedBuffer = await brotliCompress(jsonString);
      break;
    case "gzip":
    default:
      compressedBuffer = await gzip(jsonString);
  }
  return compressedBuffer.toString("base64");
}

export function AnalyticsUtilsGetSQLVariable(
  dbType: string,
  index: number,
): string {
  if (dbType === "postgres") {
    return `$${index}`;
  }
  return "?";
}

export let AnalyticsUtilsResultLimitMetrics = 10000;
