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
import { AppConfigApplyRuntimeSettings } from "./AppConfigReload";
import { Config } from "./Config";
import {
  ScheduledJobOverlapWaitMinutes,
  ScheduledJobSetOverlapWaitMinutes,
} from "./ScheduledJobs";

describe("AppConfigApplyRuntimeSettings", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-reload-"));
    jest.clearAllMocks();
    ScheduledJobSetOverlapWaitMinutes(30);
  });

  afterEach(async () => {
    ScheduledJobSetOverlapWaitMinutes(30);
    await fs.remove(tmpDir);
  });

  it("applies the overlap wait and logs the session policy", async () => {
    const config = new Config();
    config.CONFIG_FILE = path.join(tmpDir, "config.json");
    config.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES = 12;
    const lines: string[] = [];

    AppConfigApplyRuntimeSettings(config, (message) => lines.push(message));

    expect(ScheduledJobOverlapWaitMinutes()).toBe(12);
    expect(lines).toContain(
      "Auth session policy: app=otel-light validity=2592000s cap=7776000s renewal=sliding status=ok",
    );
  });

  it("logs the updated session policy after a config reload", async () => {
    const config = new Config();
    config.CONFIG_FILE = path.join(tmpDir, "config.json");
    await fs.writeJson(config.CONFIG_FILE, {
      SCHEDULED_JOB_OVERLAP_WAIT_MINUTES: 7,
      JWT_VALIDITY_DURATION: 7200,
    });

    await config.reload();
    const lines: string[] = [];
    AppConfigApplyRuntimeSettings(config, (message) => lines.push(message));

    expect(ScheduledJobOverlapWaitMinutes()).toBe(7);
    expect(lines).toContain(
      "Auth session policy: app=otel-light validity=7200s cap=7776000s renewal=sliding status=error",
    );
    expect(lines.some((line) => line.includes("JWT_VALIDITY_DURATION"))).toBe(
      true,
    );
  });
});
