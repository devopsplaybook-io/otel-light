// C1 regression: JWT_KEY is managed at runtime by AuthInit() (per-deployment
// key stored in the DB metadata table). Config reloads (file watch, env) must
// never clobber it back to a config value like the public "dev" default.

jest.mock("./OTelContext", () => {
  const moduleLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return {
    __moduleLogger: moduleLogger,
    OTelLogger: () => ({ createModuleLogger: () => moduleLogger }),
    OTelTracer: () => undefined,
    OTelMeter: () => undefined,
  };
});

import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import {
  AuthSessionPolicyCheck,
  AuthSessionPolicyLog,
  ConfigBase,
} from "@devopsplaybook.io/common-utils";
import { Config } from "./Config";

const mockModuleLogger = (
  jest.requireMock("./OTelContext") as {
    __moduleLogger: { error: jest.Mock; warn: jest.Mock };
  }
).__moduleLogger;

describe("Config JWT_KEY handling (C1)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-config-"));
    jest.clearAllMocks();
    delete process.env.JWT_KEY;
  });

  afterEach(async () => {
    delete process.env.JWT_KEY;
    await fs.remove(tmpDir);
  });

  const newConfig = async (configContent?: object): Promise<Config> => {
    const configFile = path.join(tmpDir, "config.json");
    if (configContent) {
      await fs.writeJson(configFile, configContent);
    }
    const config = new Config();
    config.CONFIG_FILE = configFile;
    return config;
  };

  it("keeps the runtime (DB-managed) key across a config file reload", async () => {
    const config = await newConfig({
      JWT_KEY: "dev",
      MAINTENANCE_FREQUENCY_HOURS: 3,
    });
    config.JWT_KEY = "db-managed-key"; // as set by AuthInit()
    await config.reload();
    expect(config.JWT_KEY).toBe("db-managed-key");
    // Regular fields still reload from the file.
    expect(config.MAINTENANCE_FREQUENCY_HOURS).toBe(3);
  });

  it("keeps the runtime key when the environment sets a default key", async () => {
    process.env.JWT_KEY = "dev";
    const config = await newConfig();
    config.JWT_KEY = "db-managed-key";
    await config.reload();
    expect(config.JWT_KEY).toBe("db-managed-key");
  });

  it("warns when the effective key is a known default", async () => {
    const config = await newConfig();
    config.JWT_KEY = "dev";
    await config.reload();
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("SECURITY WARNING"),
    );
  });

  it("does not warn for a unique key", async () => {
    const config = await newConfig();
    config.JWT_KEY = "c9f1f7a4-2b6e-4c8a-9b0d-1e2f3a4b5c6d";
    await config.reload();
    expect(mockModuleLogger.error).not.toHaveBeenCalled();
  });
});

describe("Config INGESTION_BODY_LIMIT_BYTES", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-config-"));
    jest.clearAllMocks();
    delete process.env.INGESTION_BODY_LIMIT_BYTES;
  });

  afterEach(async () => {
    delete process.env.INGESTION_BODY_LIMIT_BYTES;
    await fs.remove(tmpDir);
  });

  const newConfig = async (configContent?: object): Promise<Config> => {
    const configFile = path.join(tmpDir, "config.json");
    if (configContent) {
      await fs.writeJson(configFile, configContent);
    }
    const config = new Config();
    config.CONFIG_FILE = configFile;
    return config;
  };

  it("defaults to 1 MiB", async () => {
    const config = await newConfig();
    await config.reload();
    expect(config.INGESTION_BODY_LIMIT_BYTES).toBe(1_048_576);
  });

  it("reads the value from the config file", async () => {
    const config = await newConfig({ INGESTION_BODY_LIMIT_BYTES: 4_194_304 });
    await config.reload();
    expect(config.INGESTION_BODY_LIMIT_BYTES).toBe(4_194_304);
  });

  it("reads the value from the environment as a number", async () => {
    process.env.INGESTION_BODY_LIMIT_BYTES = "2097152";
    const config = await newConfig();
    await config.reload();
    expect(config.INGESTION_BODY_LIMIT_BYTES).toBe(2_097_152);
  });

  it("clamps above the maximum", async () => {
    const config = await newConfig({ INGESTION_BODY_LIMIT_BYTES: 999_999_999 });
    await config.reload();
    expect(config.INGESTION_BODY_LIMIT_BYTES).toBe(16_777_216);
  });

  it("clamps below the minimum", async () => {
    const config = await newConfig({ INGESTION_BODY_LIMIT_BYTES: 0 });
    await config.reload();
    expect(config.INGESTION_BODY_LIMIT_BYTES).toBe(1_024);
  });

  it("rejects the reload for a non-numeric value", async () => {
    process.env.INGESTION_BODY_LIMIT_BYTES = "abc";
    const config = await newConfig();
    await expect(config.reload()).rejects.toThrow(
      /Invalid numeric value for INGESTION_BODY_LIMIT_BYTES/,
    );
  });

  it("keeps the runtime JWT_KEY when the reload is rejected", async () => {
    process.env.INGESTION_BODY_LIMIT_BYTES = "abc";
    try {
      const config = await newConfig({ JWT_KEY: "dev" });
      config.JWT_KEY = "db-managed-key";
      await expect(config.reload()).rejects.toThrow(/Invalid numeric value/);
      expect(config.JWT_KEY).toBe("db-managed-key");
    } finally {
      delete process.env.INGESTION_BODY_LIMIT_BYTES;
    }
  });
});

describe("Config scheduled work and analytics stats defaults (M8/M10)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-config-"));
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await fs.remove(tmpDir);
  });

  const newConfig = async (configContent?: object): Promise<Config> => {
    const configFile = path.join(tmpDir, "config.json");
    if (configContent) {
      await fs.writeJson(configFile, configContent);
    }
    const config = new Config();
    config.CONFIG_FILE = configFile;
    return config;
  };

  it("ships distinct, staggered cron defaults for the heavy jobs", async () => {
    const config = await newConfig();
    await config.reload();

    const crons = [
      config.LLM_RECOMMENDATION_SCHEDULE_CRON,
      config.STATIC_REPORT_SCHEDULE_CRON,
      config.MOST_CALLED_TRACES_SCHEDULE_CRON,
    ];
    expect(new Set(crons).size).toBe(crons.length);
    expect(config.SCHEDULED_JOB_JITTER_MINUTES).toBe(5);
    expect(config.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES).toBe(30);
    expect(config.LLM_RECOMMENDATION_TIMEOUT_SECONDS).toBe(180);
  });

  it("ships bounded analytics stats defaults", async () => {
    const config = await newConfig();
    await config.reload();

    expect(config.ANALYTICS_STATS_SAMPLE_CAP).toBe(20000);
    expect(config.ANALYTICS_STATS_CACHE_TTL_SECONDS).toBe(30);
    expect(config.ANALYTICS_STATS_CACHE_MAX_ENTRIES).toBe(100);
  });

  it("reads the stats options from the config file", async () => {
    const config = await newConfig({
      ANALYTICS_STATS_SAMPLE_CAP: 500,
      ANALYTICS_STATS_CACHE_TTL_SECONDS: 5,
      ANALYTICS_STATS_CACHE_MAX_ENTRIES: 10,
    });
    await config.reload();

    expect(config.ANALYTICS_STATS_SAMPLE_CAP).toBe(500);
    expect(config.ANALYTICS_STATS_CACHE_TTL_SECONDS).toBe(5);
    expect(config.ANALYTICS_STATS_CACHE_MAX_ENTRIES).toBe(10);
  });

  it("clamps the LLM overall timeout to a sane range", async () => {
    const tooHigh = await newConfig({
      LLM_RECOMMENDATION_TIMEOUT_SECONDS: 999_999,
    });
    await tooHigh.reload();
    expect(tooHigh.LLM_RECOMMENDATION_TIMEOUT_SECONDS).toBe(3600);

    const tooLow = await newConfig({
      LLM_RECOMMENDATION_TIMEOUT_SECONDS: -5,
    });
    await tooLow.reload();
    expect(tooLow.LLM_RECOMMENDATION_TIMEOUT_SECONDS).toBe(0.001);
  });
});

describe("Config background refresh and LLM sampling caps (M5/M7)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-config-"));
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await fs.remove(tmpDir);
  });

  const newConfig = async (configContent?: object): Promise<Config> => {
    const configFile = path.join(tmpDir, "config.json");
    if (configContent) {
      await fs.writeJson(configFile, configContent);
    }
    const config = new Config();
    config.CONFIG_FILE = configFile;
    return config;
  };

  it("defaults the self-metrics refresh to 10 minutes", async () => {
    const config = await newConfig();
    await config.reload();
    expect(config.METRICS_SELF_REFRESH_MINUTES).toBe(10);
    expect(config.LLM_RECOMMENDATION_SAMPLE_CAP).toBe(20000);
  });

  it("reads the refresh interval from the config file", async () => {
    const config = await newConfig({ METRICS_SELF_REFRESH_MINUTES: 30 });
    await config.reload();
    expect(config.METRICS_SELF_REFRESH_MINUTES).toBe(30);
  });

  it("clamps a zero or negative refresh interval so no hot loop is possible", async () => {
    const zero = await newConfig({ METRICS_SELF_REFRESH_MINUTES: 0 });
    await zero.reload();
    expect(zero.METRICS_SELF_REFRESH_MINUTES).toBe(1);

    const negative = await newConfig({ METRICS_SELF_REFRESH_MINUTES: -5 });
    await negative.reload();
    expect(negative.METRICS_SELF_REFRESH_MINUTES).toBe(1);
  });

  it("clamps the refresh interval above the maximum", async () => {
    const config = await newConfig({ METRICS_SELF_REFRESH_MINUTES: 999_999 });
    await config.reload();
    expect(config.METRICS_SELF_REFRESH_MINUTES).toBe(1440);
  });

  it("clamps the LLM sample cap to a sane range", async () => {
    const low = await newConfig({ LLM_RECOMMENDATION_SAMPLE_CAP: 0 });
    await low.reload();
    expect(low.LLM_RECOMMENDATION_SAMPLE_CAP).toBe(1);

    const high = await newConfig({
      LLM_RECOMMENDATION_SAMPLE_CAP: 5_000_000,
    });
    await high.reload();
    expect(high.LLM_RECOMMENDATION_SAMPLE_CAP).toBe(1_000_000);
  });
});

describe("Config clamps background numeric settings to integers (C4)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-config-"));
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await fs.remove(tmpDir);
  });

  const newConfig = async (configContent?: object): Promise<Config> => {
    const configFile = path.join(tmpDir, "config.json");
    if (configContent) {
      await fs.writeJson(configFile, configContent);
    }
    const config = new Config();
    config.CONFIG_FILE = configFile;
    return config;
  };

  // zeroWarns: false only for ERROR_ALERTS_STARTUP_DELAY_MINUTES, where 0 is a
  // valid "evaluate immediately" value (min = 0).
  const fields = [
    { name: "STATIC_REPORT_TOP_N", min: 1, max: 1000, zeroWarns: true },
    { name: "STATIC_REPORT_PERIOD_DAYS", min: 1, max: 3650, zeroWarns: true },
    {
      name: "LLM_RECOMMENDATION_PERIOD_HOURS",
      min: 1,
      max: 8760,
      zeroWarns: true,
    },
    {
      name: "MAINTENANCE_ORPHAN_LOOKBACK_HOURS",
      min: 1,
      max: 8760,
      zeroWarns: true,
    },
    {
      name: "METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS",
      min: 1,
      max: 8760,
      zeroWarns: true,
    },
    {
      name: "METRICS_COMPRESS_HOUR_THRESHOLD_DAYS",
      min: 1,
      max: 3650,
      zeroWarns: true,
    },
    {
      name: "ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES",
      min: 1,
      max: 1440,
      zeroWarns: true,
    },
    {
      name: "ERROR_ALERTS_STARTUP_DELAY_MINUTES",
      min: 0,
      max: 1440,
      zeroWarns: false,
    },
  ];

  it.each(fields)(
    "truncates a fractional $name to an integer",
    async ({ name, min }) => {
      const config = await newConfig({ [name]: 1.5 });
      await config.reload();
      expect(config[name]).toBe(Math.trunc(1.5));
      expect(config[name]).toBeGreaterThanOrEqual(min);
      expect(mockModuleLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(name),
      );
    },
  );

  it.each(fields)("clamps a negative $name to the minimum", async ({ name, min }) => {
    const config = await newConfig({ [name]: -5 });
    await config.reload();
    expect(config[name]).toBe(min);
    expect(mockModuleLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(name),
    );
  });

  it.each(fields)("clamps $name at its zero boundary", async ({ name, min, zeroWarns }) => {
    const config = await newConfig({ [name]: 0 });
    await config.reload();
    expect(config[name]).toBe(min);
    if (zeroWarns) {
      expect(mockModuleLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(name),
      );
    } else {
      expect(mockModuleLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining(name),
      );
    }
  });

  it.each(fields)("caps an absurd $name at the maximum", async ({ name, max }) => {
    const config = await newConfig({ [name]: 1_000_000_000 });
    await config.reload();
    expect(config[name]).toBe(max);
    expect(mockModuleLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(name),
    );
  });

  it("keeps valid in-range integers unchanged without a warning", async () => {
    const config = await newConfig({
      STATIC_REPORT_TOP_N: 50,
      STATIC_REPORT_PERIOD_DAYS: 90,
      LLM_RECOMMENDATION_PERIOD_HOURS: 48,
      MAINTENANCE_ORPHAN_LOOKBACK_HOURS: 72,
      METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS: 24,
      METRICS_COMPRESS_HOUR_THRESHOLD_DAYS: 14,
      ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES: 30,
      ERROR_ALERTS_STARTUP_DELAY_MINUTES: 0,
    });
    await config.reload();

    expect(config.STATIC_REPORT_TOP_N).toBe(50);
    expect(config.STATIC_REPORT_PERIOD_DAYS).toBe(90);
    expect(config.LLM_RECOMMENDATION_PERIOD_HOURS).toBe(48);
    expect(config.MAINTENANCE_ORPHAN_LOOKBACK_HOURS).toBe(72);
    expect(config.METRICS_COMPRESS_MINUTE_THRESHOLD_HOURS).toBe(24);
    expect(config.METRICS_COMPRESS_HOUR_THRESHOLD_DAYS).toBe(14);
    expect(config.ERROR_ALERTS_EVALUATION_FREQUENCY_MINUTES).toBe(30);
    expect(config.ERROR_ALERTS_STARTUP_DELAY_MINUTES).toBe(0);
    for (const { name } of fields) {
      expect(mockModuleLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining(name),
      );
    }
  });

  it("emits no clamp warning for any field with the default config", async () => {
    const config = await newConfig();
    await config.reload();
    for (const { name } of fields) {
      expect(mockModuleLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining(name),
      );
    }
  });
});

describe("Config session policy", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-config-"));
    jest.clearAllMocks();
    delete process.env.JWT_VALIDITY_DURATION;
    delete process.env.JWT_SESSION_MAX_DURATION;
  });

  afterEach(async () => {
    delete process.env.JWT_VALIDITY_DURATION;
    delete process.env.JWT_SESSION_MAX_DURATION;
    await fs.remove(tmpDir);
  });

  const newConfig = (): Config => {
    const config = new Config();
    config.CONFIG_FILE = path.join(tmpDir, "config.json");
    return config;
  };

  it("reload keeps the 30-day validity and 90-day cap", async () => {
    const config = newConfig();
    await config.reload();

    expect(config.JWT_VALIDITY_DURATION).toBe(2592000);
    expect(config.JWT_SESSION_MAX_DURATION).toBe(7776000);
  });

  it("reload does not restore a library default after the values were used", async () => {
    const config = newConfig();
    await config.reload();
    await config.reload();

    expect(config.JWT_VALIDITY_DURATION).toBe(2592000);
    expect(config.JWT_SESSION_MAX_DURATION).toBe(7776000);
  });

  it("environment values override the defaults", async () => {
    process.env.JWT_VALIDITY_DURATION = "3600";
    process.env.JWT_SESSION_MAX_DURATION = "7200";
    const config = newConfig();
    await config.reload();

    expect(config.JWT_VALIDITY_DURATION).toBe(3600);
    expect(config.JWT_SESSION_MAX_DURATION).toBe(7200);
  });

  it("matches the documented session policy", async () => {
    const config = newConfig();
    await config.reload();

    const result = AuthSessionPolicyCheck(config, { app: "otel-light" });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("logs the effective session values and the policy line at startup", async () => {
    const config = newConfig();
    const lines: string[] = [];
    await ConfigBase.prototype.reload.call(config, (message: string) =>
      lines.push(message),
    );
    AuthSessionPolicyLog(config, {
      app: "otel-light",
      logger: (message: string) => lines.push(message),
    });

    expect(lines).toContain(
      "Configuration Value: JWT_VALIDITY_DURATION: 2592000 (from defaults)",
    );
    expect(lines).toContain(
      "Configuration Value: JWT_SESSION_MAX_DURATION: 7776000 (from defaults)",
    );
    expect(lines).toContain(
      "Auth session policy: app=otel-light validity=2592000s cap=7776000s renewal=sliding status=ok",
    );
  });

  it("reports an error line when the validity is below the minimum", async () => {
    process.env.JWT_VALIDITY_DURATION = "60";
    const config = newConfig();
    const lines: string[] = [];
    await ConfigBase.prototype.reload.call(config, (message: string) =>
      lines.push(message),
    );
    AuthSessionPolicyLog(config, {
      app: "otel-light",
      logger: (message: string) => lines.push(message),
    });

    expect(lines).toContain(
      "Auth session policy error: JWT_VALIDITY_DURATION 60s is below the 3600s minimum; declare an explicit exception for a deliberately short session",
    );
  });
});

describe("Config cron validation", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-config-"));
    jest.clearAllMocks();
    delete process.env.LLM_RECOMMENDATION_SCHEDULE_CRON;
    delete process.env.STATIC_REPORT_SCHEDULE_CRON;
    delete process.env.MOST_CALLED_TRACES_SCHEDULE_CRON;
  });

  afterEach(async () => {
    delete process.env.LLM_RECOMMENDATION_SCHEDULE_CRON;
    delete process.env.STATIC_REPORT_SCHEDULE_CRON;
    delete process.env.MOST_CALLED_TRACES_SCHEDULE_CRON;
    await fs.remove(tmpDir);
  });

  const newConfig = async (configContent?: object): Promise<Config> => {
    const configFile = path.join(tmpDir, "config.json");
    if (configContent) {
      await fs.writeJson(configFile, configContent);
    }
    const config = new Config();
    config.CONFIG_FILE = configFile;
    return config;
  };

  it("keeps the previous values and logs an error for invalid cron expressions", async () => {
    const config = await newConfig({
      LLM_RECOMMENDATION_SCHEDULE_CRON: "not a cron",
      STATIC_REPORT_SCHEDULE_CRON: "61 0 * * *",
    });

    await config.reload();

    expect(config.LLM_RECOMMENDATION_SCHEDULE_CRON).toBe("20 0 * * *");
    expect(config.STATIC_REPORT_SCHEDULE_CRON).toBe("40 0 * * *");
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("LLM_RECOMMENDATION_SCHEDULE_CRON"),
    );
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("STATIC_REPORT_SCHEDULE_CRON"),
    );
  });

  it("applies valid custom cron expressions", async () => {
    const config = await newConfig({
      LLM_RECOMMENDATION_SCHEDULE_CRON: "15 3 * * *",
      MOST_CALLED_TRACES_SCHEDULE_CRON: "5 4 * * *",
    });

    await config.reload();

    expect(config.LLM_RECOMMENDATION_SCHEDULE_CRON).toBe("15 3 * * *");
    expect(config.MOST_CALLED_TRACES_SCHEDULE_CRON).toBe("5 4 * * *");
    expect(mockModuleLogger.error).not.toHaveBeenCalled();
  });
});
