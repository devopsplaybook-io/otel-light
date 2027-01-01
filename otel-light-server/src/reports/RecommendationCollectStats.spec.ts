jest.mock("../OTelContext", () => {
  const spans: {
    name: string;
    end: jest.Mock;
    setStatus: jest.Mock;
  }[] = [];
  const moduleLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return {
    __spans: spans,
    __moduleLogger: moduleLogger,
    OTelLogger: () => ({ createModuleLogger: () => moduleLogger }),
    OTelTracer: () => ({
      startSpan: (name: string) => {
        const span = {
          name,
          end: jest.fn(),
          setStatus: jest.fn(),
        };
        spans.push(span);
        return span;
      },
    }),
  };
});

jest.mock("../ScheduledJobs", () => ({
  ScheduledJobRegisterCron: jest.fn(),
  ScheduledJobRunDelayed: jest.fn(),
}));

jest.mock("../utils-std-ts/DbUtils", () => ({
  DbUtilsGetType: jest.fn(() => "sqlite"),
}));

jest.mock("../utils-std-ts/DbUtilsNoTelemetry", () => ({
  DbUtilsNoTelemetryQuerySQL: jest.fn(async () => []),
}));

import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { DbUtilsNoTelemetryQuerySQL } from "../utils-std-ts/DbUtilsNoTelemetry";
import {
  RecommendationCollectStats,
  RecommendationInit,
} from "./Recommendation";

const queryMock = DbUtilsNoTelemetryQuerySQL as jest.Mock;
const fakeSpan = { end: jest.fn() } as never;
const mockContext = jest.requireMock("../OTelContext") as {
  __spans: { name: string; end: jest.Mock }[];
  __moduleLogger: { error: jest.Mock };
};

describe("RecommendationCollectStats resilience (L8)", () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "otel-light-rec-stats-"),
    );
    await RecommendationInit(fakeSpan, {
      DATA_DIR: tmpDir,
      LLM_API_KEY: "",
      LLM_RECOMMENDATION_SAMPLE_CAP: 100,
    } as never);
  });

  afterAll(async () => {
    await fs.remove(tmpDir);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockContext.__spans.length = 0;
    queryMock.mockResolvedValue([]);
  });

  it("ends the collection span when a query fails", async () => {
    queryMock.mockRejectedValue(new Error("stats query failed"));

    await expect(
      RecommendationCollectStats(fakeSpan, 1_000, 2_000, 1),
    ).rejects.toThrow("stats query failed");

    expect(mockContext.__spans.length).toBeGreaterThan(0);
    for (const span of mockContext.__spans) {
      expect(span.end).toHaveBeenCalled();
    }
  });

  it("logs previous-period failures and runs independent queries concurrently", async () => {
    let active = 0;
    let maxActive = 0;
    queryMock.mockImplementation(async (_sql: string, params: number[]) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      // Previous-period queries bind the earlier window [0, 1000).
      if (params[0] === 0) {
        throw new Error("previous period query failed");
      }
      return [];
    });

    const stats = await RecommendationCollectStats(
      fakeSpan,
      1_000,
      2_000,
      1,
    );

    expect(stats.previousPeriod).toBeUndefined();
    expect(maxActive).toBeGreaterThan(1);
    const errors = (
      mockContext.__moduleLogger.error as jest.Mock
    ).mock.calls.map((call) => String(call[0]));
    expect(
      errors.some((message) =>
        message.includes("Failed to collect previous period statistics"),
      ),
    ).toBe(true);
    for (const span of mockContext.__spans) {
      expect(span.end).toHaveBeenCalled();
    }
  });
});
