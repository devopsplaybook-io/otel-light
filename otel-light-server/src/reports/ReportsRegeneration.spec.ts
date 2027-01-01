// M5 regression: admin-triggered regenerations share the global scheduled-job
// mutex, so they never run concurrently with each other or with a scheduled
// run. Uses the real ScheduledJobs mutex with a short overlap wait.

import Fastify from "fastify";

jest.mock("../OTelContext", () => {
  const moduleLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return { OTelLogger: () => ({ createModuleLogger: () => moduleLogger }) };
});

jest.mock("@devopsplaybook.io/common-utils", () => ({
  ...jest.requireActual("@devopsplaybook.io/common-utils"),
  AuthMustBeAdmin: jest.fn(async () => undefined),
  AuthHasScope: jest.fn(async () => undefined),
}));

jest.mock("./LongestTracesReport", () => ({
  LongestTracesReportGetCached: jest.fn(),
  LongestTracesReportGenerate: jest.fn(),
}));

jest.mock("./MostCalledTracesReport", () => ({
  MostCalledTracesReportGetCached: jest.fn(),
  MostCalledTracesReportGenerate: jest.fn(),
}));

jest.mock("./Recommendation", () => ({
  RecommendationGetCached: jest.fn(),
  RecommendationGenerate: jest.fn(),
  RecommendationGetStatus: jest.fn(() => ({
    status: "idle",
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
  })),
  RecommendationIsConfigured: jest.fn(() => true),
  RecommendationIsGenerating: jest.fn(() => false),
  RecommendationMarkSkipped: jest.fn(async () => undefined),
}));

import { LongestTracesReportGenerate } from "./LongestTracesReport";
import { MostCalledTracesReportGenerate } from "./MostCalledTracesReport";
import { RecommendationGenerate } from "./Recommendation";
import { ReportsRoutes } from "./ReportsRoutes";
import { RecommendationRoutes } from "./RecommendationRoutes";
import {
  ScheduledJobRunExclusive,
  ScheduledJobSetOverlapWaitMinutes,
} from "../ScheduledJobs";

const OVERLAP_MINUTES = 0.05; // 3 s
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  assertion: () => void,
  timeoutMs = 5000,
): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (err) {
      if (Date.now() - startedAt > timeoutMs) {
        throw err;
      }
      await sleep(20);
    }
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve: () => void;
  const promise = new Promise<void>((res) => (resolve = res));
  return { promise, resolve };
}

// Drain the shared mutex before/after a test so a leaked run cannot block the
// next one.
async function drainMutex(): Promise<void> {
  await ScheduledJobRunExclusive("test-drain", async () => undefined, OVERLAP_MINUTES);
}

describe("Admin regeneration serialization (M5)", () => {
  let fastify: ReturnType<typeof Fastify>;
  let active = 0;
  let maxActive = 0;

  beforeAll(async () => {
    jest.setTimeout(20000);
    ScheduledJobSetOverlapWaitMinutes(OVERLAP_MINUTES);
    fastify = Fastify({ logger: false });
    await fastify.register(new ReportsRoutes().getRoutes, { prefix: "/api" });
    await fastify.register(new RecommendationRoutes().getRoutes, {
      prefix: "/api/recommendation",
    });
    await fastify.ready();
  });

  afterAll(async () => {
    await drainMutex();
    ScheduledJobSetOverlapWaitMinutes(30);
    await fastify.close();
  });

  beforeEach(async () => {
    await drainMutex();
    jest.clearAllMocks();
    active = 0;
    maxActive = 0;
    (LongestTracesReportGenerate as jest.Mock).mockResolvedValue(undefined);
    (MostCalledTracesReportGenerate as jest.Mock).mockResolvedValue(undefined);
    (RecommendationGenerate as jest.Mock).mockResolvedValue(undefined);
  });

  function trackGeneration(): Promise<void> {
    active++;
    maxActive = Math.max(maxActive, active);
    return Promise.resolve();
  }

  it("never runs two concurrent admin regenerations at once", async () => {
    const first = deferred();
    const second = deferred();
    (LongestTracesReportGenerate as jest.Mock).mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await first.promise;
      active--;
    });
    (MostCalledTracesReportGenerate as jest.Mock).mockImplementation(
      async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await second.promise;
        active--;
      },
    );

    const longest = await fastify.inject({
      method: "POST",
      url: "/api/reports/longest-traces/regenerate",
    });
    const mostCalled = await fastify.inject({
      method: "POST",
      url: "/api/reports/most-called-traces/regenerate",
    });
    expect(longest.statusCode).toBe(202);
    expect(mostCalled.statusCode).toBe(202);

    // The first run is admitted synchronously; the second waits for it.
    await waitFor(() =>
      expect(LongestTracesReportGenerate).toHaveBeenCalledTimes(1),
    );
    expect(MostCalledTracesReportGenerate).not.toHaveBeenCalled();

    try {
      first.resolve();
      await waitFor(() =>
        expect(MostCalledTracesReportGenerate).toHaveBeenCalledTimes(1),
      );
      expect(maxActive).toBe(1);
    } finally {
      second.resolve();
      await waitFor(() => expect(active).toBe(0));
    }
  });

  it("waits for a scheduled run holding the mutex, then regenerates", async () => {
    const scheduled = deferred();
    const scheduledRun = ScheduledJobRunExclusive(
      "simulated-scheduled-job",
      async () => {
        trackGeneration();
        await scheduled.promise;
        active--;
      },
      OVERLAP_MINUTES,
    );
    await waitFor(() => expect(active).toBe(1));

    try {
      const res = await fastify.inject({
        method: "POST",
        url: "/api/recommendation/regenerate",
      });
      expect(res.statusCode).toBe(202);
      expect(RecommendationGenerate).not.toHaveBeenCalled();
    } finally {
      scheduled.resolve();
      await scheduledRun;
    }

    await waitFor(() =>
      expect(RecommendationGenerate).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(active).toBe(0));
  });

  it("answers 202 without waiting for a slow recommendation generation", async () => {
    const pending = deferred();
    (RecommendationGenerate as jest.Mock).mockImplementation(
      () => pending.promise,
    );

    const res = await fastify.inject({
      method: "POST",
      url: "/api/recommendation/regenerate",
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true });
    expect(RecommendationGenerate).toHaveBeenCalledTimes(1);

    pending.resolve();
    await waitFor(() =>
      expect(RecommendationGenerate).toHaveBeenCalledTimes(1),
    );
  });
});
