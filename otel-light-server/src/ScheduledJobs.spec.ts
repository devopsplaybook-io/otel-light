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
  };
});

import {
  ScheduledJobComputeJitterMs,
  ScheduledJobOverlapWaitMinutes,
  ScheduledJobRegisterCron,
  ScheduledJobRunExclusive,
  ScheduledJobSetOverlapWaitMinutes,
  ScheduledJobValidateCron,
} from "./ScheduledJobs";

const mockModuleLogger = (
  jest.requireMock("./OTelContext") as {
    __moduleLogger: { error: jest.Mock };
  }
).__moduleLogger;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("ScheduledJobRunExclusive", () => {
  it("serializes overlapping runs instead of executing them concurrently", async () => {
    let active = 0;
    let maxActive = 0;
    const job = async (durationMs: number): Promise<void> => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(durationMs);
      active--;
    };

    await Promise.all([
      ScheduledJobRunExclusive("job-a", () => job(60), 0.05, 5),
      ScheduledJobRunExclusive("job-b", () => job(10), 0.05, 5),
    ]);

    expect(maxActive).toBe(1);
    expect(active).toBe(0);
  });

  it("skips a job whose wait deadline expires while another job is running", async () => {
    let release: (() => void) | undefined;
    const first = ScheduledJobRunExclusive(
      "long-job",
      () => new Promise<void>((resolve) => (release = resolve)),
      0,
      5,
    );
    await sleep(10); // let the first job acquire the mutex

    const skipped = jest.fn(async () => undefined);
    const outcome = await ScheduledJobRunExclusive(
      "skipped-job",
      skipped,
      0,
      5,
    );

    expect(outcome).toBe("skipped");
    expect(skipped).not.toHaveBeenCalled();
    release?.();
    await first;
  });

  it("releases the mutex when a job throws", async () => {
    await expect(
      ScheduledJobRunExclusive(
        "failing-job",
        async () => {
          throw new Error("boom");
        },
        0,
        5,
      ),
    ).rejects.toThrow("boom");

    const next = jest.fn(async () => undefined);
    await expect(
      ScheduledJobRunExclusive("next-job", next, 0, 5),
    ).resolves.toBe("ran");
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("ScheduledJobComputeJitterMs", () => {  it("returns 0 when jitter is disabled", () => {
    expect(ScheduledJobComputeJitterMs(0)).toBe(0);
    expect(ScheduledJobComputeJitterMs(-5)).toBe(0);
  });

  it("returns a delay within [0, minutes)", () => {
    expect(ScheduledJobComputeJitterMs(5, () => 0)).toBe(0);
    expect(ScheduledJobComputeJitterMs(5, () => 0.5)).toBe(150_000);
    const upper = ScheduledJobComputeJitterMs(5, () => 0.999999);
    expect(upper).toBeGreaterThan(0);
    expect(upper).toBeLessThan(300_000);
  });
});

describe("ScheduledJobValidateCron", () => {
  it("accepts a valid cron expression", () => {
    expect(ScheduledJobValidateCron("20 0 * * *")).toBe(true);
  });

  it("rejects invalid and empty cron expressions", () => {
    expect(ScheduledJobValidateCron("not a cron")).toBe(false);
    expect(ScheduledJobValidateCron("")).toBe(false);
    expect(ScheduledJobValidateCron("61 0 * * *")).toBe(false);
  });
});

describe("ScheduledJobRegisterCron", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("logs an error and returns null for an invalid cron expression", () => {
    const run = jest.fn(async () => undefined);

    const job = ScheduledJobRegisterCron("bad-job", "not a cron", 0, 0, run);

    expect(job).toBeNull();
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('Scheduled job "bad-job"'),
    );
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("not a cron"),
    );
  });

  it("returns a registered job for a valid cron expression", () => {
    const run = jest.fn(async () => undefined);

    const job = ScheduledJobRegisterCron("good-job", "20 0 * * *", 0, 0, run);

    expect(job).not.toBeNull();
    job?.cancel();
    expect(mockModuleLogger.error).not.toHaveBeenCalled();
  });
});

describe("ScheduledJobOverlapWaitMinutes", () => {
  afterEach(() => {
    ScheduledJobSetOverlapWaitMinutes(30);
  });

  it("defaults to 30 minutes", () => {
    expect(ScheduledJobOverlapWaitMinutes()).toBe(30);
  });

  it("applies the configured value", () => {
    ScheduledJobSetOverlapWaitMinutes(5);
    expect(ScheduledJobOverlapWaitMinutes()).toBe(5);
  });

  it("clamps negative values to 0", () => {
    ScheduledJobSetOverlapWaitMinutes(-5);
    expect(ScheduledJobOverlapWaitMinutes()).toBe(0);
  });

  it("falls back to the default for non-finite values", () => {
    ScheduledJobSetOverlapWaitMinutes(Number.NaN);
    expect(ScheduledJobOverlapWaitMinutes()).toBe(30);
  });
});
