import { ConfigBase } from "@devopsplaybook.io/common-utils";
import * as fse from "fs-extra";
import path from "path";
import { OTelLogger } from "./OTelContext";
import { ScheduledJobValidateCron } from "./ScheduledJobs";

const logger = OTelLogger().createModuleLogger("config");

const KNOWN_DEFAULT_JWT_KEYS = ["dev"];

export const INGESTION_BODY_LIMIT_DEFAULT_BYTES = 1_048_576;
export const INGESTION_BODY_LIMIT_MIN_BYTES = 1_024;
export const INGESTION_BODY_LIMIT_MAX_BYTES = 16_777_216;

export function ConfigClampIngestionBodyLimit(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return INGESTION_BODY_LIMIT_DEFAULT_BYTES;
  }
  return Math.min(
    INGESTION_BODY_LIMIT_MAX_BYTES,
    Math.max(INGESTION_BODY_LIMIT_MIN_BYTES, Math.trunc(numeric)),
  );
}

export function ConfigClampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  truncate = true,
): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, numeric));
  return truncate ? Math.trunc(clamped) : clamped;
}

const TRUTHY_STRINGS = ["true", "1", "yes", "on"];
const FALSY_STRINGS = ["false", "0", "no", "off"];

// Config file JSON values are not coerced by common-utils ConfigBase (only
// environment strings are), so a boolean setting may arrive as a number or an
// arbitrary string. Normalize it explicitly instead of relying on `=== true`.
export function ConfigParseBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    logger.warn(
      `Invalid boolean value ${String(value)}; using ${String(fallback)}.`,
    );
    return fallback;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (TRUTHY_STRINGS.includes(normalized)) return true;
    if (FALSY_STRINGS.includes(normalized)) return false;
    logger.warn(
      `Invalid boolean value "${value}"; using ${String(fallback)}.`,
    );
    return fallback;
  }
  logger.warn(
    `Invalid boolean value ${String(value)}; using ${String(fallback)}.`,
  );
  return fallback;
}

export class Config extends ConfigBase {
  // Project-specific OTel defaults (override ConfigBase empty-string defaults)
  public OPENTELEMETRY_COLLECTOR_HTTP_TRACES =
    "http://localhost:8080/v1/traces";
  public OPENTELEMETRY_COLLECTOR_HTTP_METRICS =
    "http://localhost:8080/v1/metrics";
  public OPENTELEMETRY_COLLECTOR_HTTP_LOGS = "http://localhost:8080/v1/logs";

  // Maintenance
  public METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS = 12;
  public METRICS_COMPRESS_HOUR_THRESHOLD_DAYS = 7;
  public MAINTENANCE_FREQUENCY_HOURS = 6;
  // Only traces whose root span is inside this recent window are checked
  // for orphan (root-less) spans, keeping the scheduled job bounded.
  public MAINTENANCE_ORPHAN_LOOKBACK_HOURS = 24;
  public CACHE_REFRESH_MINUTES = 10;
  public METRICS_SELF_REFRESH_MINUTES = 10;

  // API Limits
  public ANALYTICS_UTILS_RESULT_LIMIT_METRICS = 10000;
  public INGESTION_BODY_LIMIT_BYTES = INGESTION_BODY_LIMIT_DEFAULT_BYTES;

  // Security / rate limits (0 disables a limit). Read once at startup.
  public INGESTION_RATE_LIMIT_MAX = 3000;
  public INGESTION_RATE_LIMIT_WINDOW_SECONDS = 60;
  // Deprecated aliases: mapped onto AUTH_RATE_LIMIT_LOGIN_MAX /
  // AUTH_RATE_LIMIT_WINDOW_SECONDS in reload() only when the AUTH_* fields
  // are not explicitly configured.
  public LOGIN_RATE_LIMIT_MAX = 10;
  public LOGIN_RATE_LIMIT_WINDOW_SECONDS = 60;
  // Single source of truth for login rate limiting (common-utils
  // UsersRoutes). 0 disables the corresponding limit.
  public AUTH_RATE_LIMIT_LOGIN_MAX = 10;
  public AUTH_RATE_LIMIT_LOGIN_IP_MAX = 0;
  public AUTH_RATE_LIMIT_WINDOW_SECONDS = 60;

  // PostgreSQL pool timeouts (read once at DbUtilsInit; restart required).
  // Non-zero default bounds every statement so an expensive analytics query
  // cannot pin a connection indefinitely. 0 disables.
  public DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS = 30_000;
  public DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS = 0;
  // Only enable behind a trusted reverse proxy that overwrites
  // X-Forwarded-For; otherwise clients can spoof their rate-limit key.
  public API_TRUST_PROXY = false;

  // Analytics traces stats (dashboard): bounded deterministic sampling + cache
  public ANALYTICS_STATS_SAMPLE_CAP = 20000;
  public ANALYTICS_STATS_CACHE_TTL_SECONDS = 30;
  public ANALYTICS_STATS_CACHE_MAX_ENTRIES = 100;

  // Streamed analytics export: hard cap on rows per export request.
  public ANALYTICS_EXPORT_MAX_ROWS = 100_000;

  // LLM Recommendation
  public LLM_API_KEY = "";
  public LLM_API_URL = "https://api.deepseek.com/chat/completions";
  public LLM_MODEL = "deepseek-chat";
  // "disabled"/"enabled" send the DeepSeek-specific `thinking` field;
  // "omit" leaves it out entirely for strict OpenAI-compatible providers.
  public LLM_THINKING_MODE = "disabled";
  public LLM_RECOMMENDATION_SCHEDULE_CRON = "20 0 * * *";
  public LLM_RECOMMENDATION_PERIOD_HOURS = 24;
  // Max root spans deterministically sampled for duration percentiles (exact
  // counts are computed SQL-side regardless of this cap).
  public LLM_RECOMMENDATION_SAMPLE_CAP = 20000;
  // Overall budget for all LLM attempts (including retries and backoff).
  public LLM_RECOMMENDATION_TIMEOUT_SECONDS = 180;
  // Delay before the initial (cache-missing) generation after startup, so
  // recommendation/report generations do not all run concurrently.
  public LLM_RECOMMENDATION_STARTUP_DELAY_MINUTES = 2;

  // Static Reports
  public STATIC_REPORT_TOP_N = 30;
  public STATIC_REPORT_PERIOD_DAYS = 30;
  // Longest-traces report only; most-called has its own schedule.
  public STATIC_REPORT_SCHEDULE_CRON = "40 0 * * *";
  public MOST_CALLED_TRACES_SCHEDULE_CRON = "0 1 * * *";
  public LONGEST_TRACES_STARTUP_DELAY_MINUTES = 15;
  public MOST_CALLED_TRACES_STARTUP_DELAY_MINUTES = 25;

  // Heavy scheduled jobs: random delay after a cron fire and how long a job
  // waits for another one to finish before skipping the run.
  public SCHEDULED_JOB_JITTER_MINUTES = 5;
  public SCHEDULED_JOB_OVERLAP_WAIT_MINUTES = 30;

  // Notifications
  public NOTIFICATIONS_API = "";
  public NOTIFICATIONS_TOKEN = "";

  // Error Alerts
  public ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES = 15;
  public ERROR_ALERTS_STARTUP_DELAY_MINUTES = 1;

  // Session policy: a token lives 30 days and the absolute session (from the
  // first login) is capped at 90 days. Both fields are inherited from
  // ConfigBase; they are re-declared here and re-registered below so the
  // values also survive a common-utils downgrade (whose ConfigBase captured
  // its 1-hour default in the base constructor).
  public JWT_VALIDITY_DURATION = 2592000;
  public JWT_SESSION_MAX_DURATION = 7776000;

  constructor() {
    super("otel-light-server");

    // Override VERSION with otel-light-server's own package.json
    try {
      const pkg = fse.readJsonSync(path.resolve(__dirname, "../package.json"));
      if (pkg && pkg.version) {
        this.VERSION = pkg.version;
      }
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (_e) {
      // fallback to default
    }

    // Register project-specific fields so reload() processes them
    this.addConfigField({ field: "METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS" });
    this.addConfigField({ field: "METRICS_COMPRESS_HOUR_THRESHOLD_DAYS" });
    this.addConfigField({ field: "MAINTENANCE_FREQUENCY_HOURS" });
    this.addConfigField({ field: "MAINTENANCE_ORPHAN_LOOKBACK_HOURS" });
    this.addConfigField({ field: "CACHE_REFRESH_MINUTES" });
    this.addConfigField({ field: "METRICS_SELF_REFRESH_MINUTES" });
    this.addConfigField({ field: "ANALYTICS_UTILS_RESULT_LIMIT_METRICS" });
    this.addConfigField({ field: "INGESTION_BODY_LIMIT_BYTES" });
    this.addConfigField({ field: "INGESTION_RATE_LIMIT_MAX" });
    this.addConfigField({ field: "INGESTION_RATE_LIMIT_WINDOW_SECONDS" });
    this.addConfigField({ field: "LOGIN_RATE_LIMIT_MAX" });
    this.addConfigField({ field: "LOGIN_RATE_LIMIT_WINDOW_SECONDS" });
    this.addConfigField({ field: "AUTH_RATE_LIMIT_LOGIN_MAX" });
    this.addConfigField({ field: "AUTH_RATE_LIMIT_LOGIN_IP_MAX" });
    this.addConfigField({ field: "AUTH_RATE_LIMIT_WINDOW_SECONDS" });
    this.addConfigField({ field: "DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS" });
    this.addConfigField({
      field: "DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS",
    });
    this.addConfigField({ field: "API_TRUST_PROXY" });
    this.addConfigField({ field: "ANALYTICS_STATS_SAMPLE_CAP" });
    this.addConfigField({ field: "ANALYTICS_STATS_CACHE_TTL_SECONDS" });
    this.addConfigField({ field: "ANALYTICS_STATS_CACHE_MAX_ENTRIES" });
    this.addConfigField({ field: "ANALYTICS_EXPORT_MAX_ROWS" });
    this.addConfigField({ field: "LLM_API_KEY", sensitive: true });
    this.addConfigField({ field: "LLM_API_URL" });
    this.addConfigField({ field: "LLM_MODEL" });
    this.addConfigField({ field: "LLM_THINKING_MODE" });
    this.addConfigField({ field: "LLM_RECOMMENDATION_SCHEDULE_CRON" });
    this.addConfigField({ field: "LLM_RECOMMENDATION_PERIOD_HOURS" });
    this.addConfigField({ field: "LLM_RECOMMENDATION_SAMPLE_CAP" });
    this.addConfigField({ field: "LLM_RECOMMENDATION_TIMEOUT_SECONDS" });
    this.addConfigField({
      field: "LLM_RECOMMENDATION_STARTUP_DELAY_MINUTES",
    });
    this.addConfigField({ field: "STATIC_REPORT_TOP_N" });
    this.addConfigField({ field: "STATIC_REPORT_PERIOD_DAYS" });
    this.addConfigField({ field: "STATIC_REPORT_SCHEDULE_CRON" });
    this.addConfigField({ field: "MOST_CALLED_TRACES_SCHEDULE_CRON" });
    this.addConfigField({ field: "LONGEST_TRACES_STARTUP_DELAY_MINUTES" });
    this.addConfigField({
      field: "MOST_CALLED_TRACES_STARTUP_DELAY_MINUTES",
    });
    this.addConfigField({ field: "SCHEDULED_JOB_JITTER_MINUTES" });
    this.addConfigField({ field: "SCHEDULED_JOB_OVERLAP_WAIT_MINUTES" });
    this.addConfigField({ field: "NOTIFICATIONS_API" });
    this.addConfigField({ field: "NOTIFICATIONS_TOKEN", sensitive: true });
    this.addConfigField({
      field: "ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES",
    });
    this.addConfigField({ field: "ERROR_ALERTS_STARTUP_DELAY_MINUTES" });
    this.addConfigField({ field: "JWT_VALIDITY_DURATION" });
    this.addConfigField({ field: "JWT_SESSION_MAX_DURATION" });
  }

  public async reload(): Promise<void> {
    // JWT_KEY is managed at runtime by AuthInit() (per-deployment key stored
    // in the DB metadata table). A config-file/env reload must never clobber
    // it back to a committed config value like "dev" — otherwise forged
    // admin JWTs signed with the public default would be accepted.
    // common-utils 2.x rejects reload() on an invalid numeric/boolean value,
    // so the key is restored in a finally block.
    const jwtKey = this.JWT_KEY;
    const previousCrons = {
      LLM_RECOMMENDATION_SCHEDULE_CRON: this.LLM_RECOMMENDATION_SCHEDULE_CRON,
      STATIC_REPORT_SCHEDULE_CRON: this.STATIC_REPORT_SCHEDULE_CRON,
      MOST_CALLED_TRACES_SCHEDULE_CRON: this.MOST_CALLED_TRACES_SCHEDULE_CRON,
    };
    const configFileContent = await fse
      .readJson(this.CONFIG_FILE)
      .catch(() => ({} as Record<string, unknown>));
    // ConfigBase rejects boolean strings outside true/false/1/0/yes/no.
    // API_TRUST_PROXY is coerced leniently (on/off, or invalid -> fallback +
    // warning), so temporarily shield ConfigBase from such values.
    const rawTrustProxy =
      process.env.API_TRUST_PROXY !== undefined
        ? process.env.API_TRUST_PROXY
        : configFileContent &&
            typeof configFileContent === "object" &&
            Object.prototype.hasOwnProperty.call(
              configFileContent,
              "API_TRUST_PROXY",
            ) &&
            (configFileContent as Record<string, unknown>).API_TRUST_PROXY !==
              undefined
          ? (configFileContent as Record<string, unknown>).API_TRUST_PROXY
          : undefined;
    let trustProxyEnvOverride:
      | { had: boolean; previous: string | undefined }
      | undefined;
    if (typeof rawTrustProxy === "string") {
      const normalized = rawTrustProxy.trim().toLowerCase();
      if (!["true", "1", "yes", "false", "0", "no"].includes(normalized)) {
        const coerced = ConfigParseBoolean(rawTrustProxy, false);
        trustProxyEnvOverride = {
          had: Object.prototype.hasOwnProperty.call(
            process.env,
            "API_TRUST_PROXY",
          ),
          previous: process.env.API_TRUST_PROXY,
        };
        process.env.API_TRUST_PROXY = coerced ? "true" : "false";
      }
    }
    try {
      await super.reload((message: string) => logger.info(message));
    } finally {
      if (trustProxyEnvOverride) {
        if (trustProxyEnvOverride.had) {
          process.env.API_TRUST_PROXY = trustProxyEnvOverride.previous;
        } else {
          delete process.env.API_TRUST_PROXY;
        }
      }
      this.JWT_KEY = jwtKey;
    }
    this.warnIfDefaultJWTKey();

    for (const field of [
      "LLM_RECOMMENDATION_SCHEDULE_CRON",
      "STATIC_REPORT_SCHEDULE_CRON",
      "MOST_CALLED_TRACES_SCHEDULE_CRON",
    ] as const) {
      if (!ScheduledJobValidateCron(this[field])) {
        logger.error(
          `${field} "${this[field]}" is not a valid cron expression; keeping previous value "${previousCrons[field]}".`,
        );
        this[field] = previousCrons[field];
      }
    }

    const requestedBodyLimit = this.INGESTION_BODY_LIMIT_BYTES;
    this.INGESTION_BODY_LIMIT_BYTES = ConfigClampIngestionBodyLimit(
      requestedBodyLimit,
    );
    if (this.INGESTION_BODY_LIMIT_BYTES !== requestedBodyLimit) {
      logger.warn(
        `INGESTION_BODY_LIMIT_BYTES ${requestedBodyLimit} is invalid or out of range ` +
          `(${INGESTION_BODY_LIMIT_MIN_BYTES}-${INGESTION_BODY_LIMIT_MAX_BYTES}); ` +
          `using ${this.INGESTION_BODY_LIMIT_BYTES}.`,
      );
    }

    this.INGESTION_RATE_LIMIT_MAX = ConfigClampNumber(
      this.INGESTION_RATE_LIMIT_MAX,
      3000,
      0,
      1_000_000,
    );
    this.INGESTION_RATE_LIMIT_WINDOW_SECONDS = ConfigClampNumber(
      this.INGESTION_RATE_LIMIT_WINDOW_SECONDS,
      60,
      1,
      86400,
    );
    this.LOGIN_RATE_LIMIT_MAX = ConfigClampNumber(
      this.LOGIN_RATE_LIMIT_MAX,
      10,
      0,
      100_000,
    );
    this.LOGIN_RATE_LIMIT_WINDOW_SECONDS = ConfigClampNumber(
      this.LOGIN_RATE_LIMIT_WINDOW_SECONDS,
      60,
      1,
      86400,
    );
    this.applyDeprecatedLoginRateLimits(configFileContent);
    this.AUTH_RATE_LIMIT_LOGIN_MAX = this.clampInteger(
      "AUTH_RATE_LIMIT_LOGIN_MAX",
      this.AUTH_RATE_LIMIT_LOGIN_MAX,
      10,
      0,
      100_000,
    );
    this.AUTH_RATE_LIMIT_LOGIN_IP_MAX = this.clampInteger(
      "AUTH_RATE_LIMIT_LOGIN_IP_MAX",
      this.AUTH_RATE_LIMIT_LOGIN_IP_MAX,
      0,
      0,
      100_000,
    );
    this.AUTH_RATE_LIMIT_WINDOW_SECONDS = this.clampInteger(
      "AUTH_RATE_LIMIT_WINDOW_SECONDS",
      this.AUTH_RATE_LIMIT_WINDOW_SECONDS,
      60,
      1,
      86400,
    );
    this.API_TRUST_PROXY = ConfigParseBoolean(this.API_TRUST_PROXY, false);

    this.DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS = this.clampInteger(
      "DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS",
      this.DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS,
      30_000,
      0,
      600_000,
    );
    this.DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS =
      this.clampInteger(
        "DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS",
        this.DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS,
        0,
        0,
        3_600_000,
      );
    this.MAINTENANCE_FREQUENCY_HOURS = this.clampInteger(
      "MAINTENANCE_FREQUENCY_HOURS",
      this.MAINTENANCE_FREQUENCY_HOURS,
      6,
      1,
      168,
    );
    this.CACHE_REFRESH_MINUTES = this.clampInteger(
      "CACHE_REFRESH_MINUTES",
      this.CACHE_REFRESH_MINUTES,
      10,
      1,
      1440,
    );

    this.SCHEDULED_JOB_JITTER_MINUTES = ConfigClampNumber(
      this.SCHEDULED_JOB_JITTER_MINUTES,
      5,
      0,
      1440,
    );
    this.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES = ConfigClampNumber(
      this.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES,
      30,
      0,
      1440,
    );
    this.LLM_RECOMMENDATION_TIMEOUT_SECONDS = ConfigClampNumber(
      this.LLM_RECOMMENDATION_TIMEOUT_SECONDS,
      180,
      0.001,
      3600,
      false,
    );
    this.ANALYTICS_STATS_SAMPLE_CAP = ConfigClampNumber(
      this.ANALYTICS_STATS_SAMPLE_CAP,
      20000,
      1,
      1_000_000,
    );
    this.ANALYTICS_STATS_CACHE_TTL_SECONDS = ConfigClampNumber(
      this.ANALYTICS_STATS_CACHE_TTL_SECONDS,
      30,
      0,
      86400,
      false,
    );
    this.ANALYTICS_STATS_CACHE_MAX_ENTRIES = ConfigClampNumber(
      this.ANALYTICS_STATS_CACHE_MAX_ENTRIES,
      100,
      1,
      10000,
    );
    this.ANALYTICS_EXPORT_MAX_ROWS = ConfigClampNumber(
      this.ANALYTICS_EXPORT_MAX_ROWS,
      100_000,
      1,
      1_000_000,
    );
    // A 0/negative value would turn the self-metrics refresh into a hot loop.
    this.METRICS_SELF_REFRESH_MINUTES = ConfigClampNumber(
      this.METRICS_SELF_REFRESH_MINUTES,
      10,
      1,
      1440,
    );
    this.LLM_RECOMMENDATION_SAMPLE_CAP = ConfigClampNumber(
      this.LLM_RECOMMENDATION_SAMPLE_CAP,
      20000,
      1,
      1_000_000,
    );
    this.STATIC_REPORT_TOP_N = this.clampInteger(
      "STATIC_REPORT_TOP_N",
      this.STATIC_REPORT_TOP_N,
      30,
      1,
      1000,
    );
    this.STATIC_REPORT_PERIOD_DAYS = this.clampInteger(
      "STATIC_REPORT_PERIOD_DAYS",
      this.STATIC_REPORT_PERIOD_DAYS,
      30,
      1,
      3650,
    );
    this.LLM_RECOMMENDATION_PERIOD_HOURS = this.clampInteger(
      "LLM_RECOMMENDATION_PERIOD_HOURS",
      this.LLM_RECOMMENDATION_PERIOD_HOURS,
      24,
      1,
      8760,
    );
    this.MAINTENANCE_ORPHAN_LOOKBACK_HOURS = this.clampInteger(
      "MAINTENANCE_ORPHAN_LOOKBACK_HOURS",
      this.MAINTENANCE_ORPHAN_LOOKBACK_HOURS,
      24,
      1,
      8760,
    );
    this.METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS = this.clampInteger(
      "METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS",
      this.METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS,
      12,
      1,
      8760,
    );
    this.METRICS_COMPRESS_HOUR_THRESHOLD_DAYS = this.clampInteger(
      "METRICS_COMPRESS_HOUR_THRESHOLD_DAYS",
      this.METRICS_COMPRESS_HOUR_THRESHOLD_DAYS,
      7,
      1,
      3650,
    );
    this.ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES = this.clampInteger(
      "ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES",
      this.ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES,
      15,
      1,
      1440,
    );
    this.ERROR_ALERTS_STARTUP_DELAY_MINUTES = this.clampInteger(
      "ERROR_ALERTS_STARTUP_DELAY_MINUTES",
      this.ERROR_ALERTS_STARTUP_DELAY_MINUTES,
      1,
      0,
      1440,
    );
  }

  // LOGIN_RATE_LIMIT_* are deprecated host-side aliases. common-utils
  // UsersRoutes is the single source of truth and reads AUTH_RATE_LIMIT_*;
  // legacy settings are mapped onto the AUTH_* fields only when those were not
  // explicitly configured (environment or config file), so existing
  // LOGIN_RATE_LIMIT_MAX=0 "disable" configs keep working.
  private applyDeprecatedLoginRateLimits(
    fileContent: Record<string, unknown>,
  ): void {
    const explicit = (field: string): boolean =>
      process.env[field] !== undefined ||
      (fileContent !== null &&
        typeof fileContent === "object" &&
        Object.prototype.hasOwnProperty.call(fileContent, field) &&
        (fileContent as Record<string, unknown>)[field] !== undefined);

    const legacyMaxExplicit = explicit("LOGIN_RATE_LIMIT_MAX");
    const authMaxExplicit = explicit("AUTH_RATE_LIMIT_LOGIN_MAX");
    if (legacyMaxExplicit && !authMaxExplicit) {
      this.AUTH_RATE_LIMIT_LOGIN_MAX = this.LOGIN_RATE_LIMIT_MAX;
      logger.warn(
        "LOGIN_RATE_LIMIT_MAX is deprecated; add AUTH_RATE_LIMIT_LOGIN_MAX instead (mapped to " +
          `${this.AUTH_RATE_LIMIT_LOGIN_MAX}).`,
      );
    } else if (legacyMaxExplicit && authMaxExplicit) {
      logger.warn(
        "LOGIN_RATE_LIMIT_MAX is deprecated and ignored because AUTH_RATE_LIMIT_LOGIN_MAX is set.",
      );
    }

    const legacyWindowExplicit = explicit("LOGIN_RATE_LIMIT_WINDOW_SECONDS");
    const authWindowExplicit = explicit("AUTH_RATE_LIMIT_WINDOW_SECONDS");
    if (legacyWindowExplicit && !authWindowExplicit) {
      this.AUTH_RATE_LIMIT_WINDOW_SECONDS =
        this.LOGIN_RATE_LIMIT_WINDOW_SECONDS;
      logger.warn(
        "LOGIN_RATE_LIMIT_WINDOW_SECONDS is deprecated; add AUTH_RATE_LIMIT_WINDOW_SECONDS instead (mapped to " +
          `${this.AUTH_RATE_LIMIT_WINDOW_SECONDS}).`,
      );
    } else if (legacyWindowExplicit && authWindowExplicit) {
      logger.warn(
        "LOGIN_RATE_LIMIT_WINDOW_SECONDS is deprecated and ignored because AUTH_RATE_LIMIT_WINDOW_SECONDS is set.",
      );
    }
  }

  private clampInteger(
    name: string,
    requested: number,
    fallback: number,
    min: number,
    max: number,
  ): number {
    const clamped = ConfigClampNumber(requested, fallback, min, max);
    if (clamped !== requested) {
      logger.warn(
        `${name} ${requested} is not a valid integer in range ${min}-${max}; using ${clamped}.`,
      );
    }
    return clamped;
  }

  public warnIfDefaultJWTKey(): void {
    if (KNOWN_DEFAULT_JWT_KEYS.includes(this.JWT_KEY)) {
      logger.error(
        "SECURITY WARNING: JWT_KEY is set to a known default value. " +
          "Remove JWT_KEY from the config file/environment and restart the " +
          "server so a unique per-deployment key is generated and stored in the database.",
      );
    }
  }
}
