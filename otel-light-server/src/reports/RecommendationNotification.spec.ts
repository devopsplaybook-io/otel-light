// L1 regression: a notification failure after a successful recommendation
// generation is logged as a notification error, not a generation failure.

jest.mock("axios", () => ({
  __esModule: true,
  default: { post: jest.fn() },
}));

jest.mock("../OTelContext", () => {
  const span = { end: jest.fn(), addEvent: jest.fn(), setStatus: jest.fn() };
  const moduleLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return {
    __moduleLogger: moduleLogger,
    OTelLogger: () => ({ createModuleLogger: () => moduleLogger }),
    OTelTracer: () => ({ startSpan: () => span }),
  };
});

jest.mock("../ScheduledJobs", () => ({
  ScheduledJobRegisterCron: jest.fn(),
  ScheduledJobRunDelayed: jest.fn(),
}));

jest.mock("../NotificationService", () => ({
  NotificationSendRecommendation: jest.fn(),
}));

jest.mock("../utils-std-ts/DbUtils", () => ({
  DbUtilsGetType: jest.fn(() => "sqlite"),
}));

jest.mock("../utils-std-ts/DbUtilsNoTelemetry", () => ({
  DbUtilsNoTelemetryQuerySQL: jest.fn(async () => []),
}));

import axios from "axios";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { NotificationSendRecommendation } from "../NotificationService";
import { RecommendationGenerate, RecommendationInit } from "./Recommendation";

const postMock = axios.post as jest.Mock;
const fakeSpan = { end: jest.fn() } as never;
const mockModuleLogger = (
  jest.requireMock("../OTelContext") as {
    __moduleLogger: { error: jest.Mock };
  }
).__moduleLogger;

describe("Recommendation notification failure classification (L1)", () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-rec-notify-"));
    await RecommendationInit(fakeSpan, {
      DATA_DIR: tmpDir,
      LLM_API_KEY: "test-key",
      LLM_API_URL: "https://example.invalid/chat",
      LLM_MODEL: "test-model",
      LLM_THINKING_MODE: "disabled",
      LLM_RECOMMENDATION_SCHEDULE_CRON: "20 0 * * *",
      LLM_RECOMMENDATION_STARTUP_DELAY_MINUTES: 0,
      LLM_RECOMMENDATION_PERIOD_HOURS: 24,
      LLM_RECOMMENDATION_SAMPLE_CAP: 20000,
      LLM_RECOMMENDATION_TIMEOUT_SECONDS: 5,
      SCHEDULED_JOB_JITTER_MINUTES: 0,
      SCHEDULED_JOB_OVERLAP_WAIT_MINUTES: 30,
    } as never);
  });

  afterAll(async () => {
    await fs.remove(tmpDir);
  });

  it("caches the recommendation and logs only a notification error", async () => {
    postMock.mockResolvedValue({
      data: {
        choices: [
          {
            message: {
              content:
                "## Analysis\nAll good.\n\n## Recommendations\n- Keep monitoring.",
            },
          },
        ],
      },
    });
    (NotificationSendRecommendation as jest.Mock).mockRejectedValue(
      new Error("notification service unavailable"),
    );

    await RecommendationGenerate();

    const cachePath = path.join(tmpDir, "recommendation.json");
    expect(await fs.pathExists(cachePath)).toBe(true);
    const cached = await fs.readJson(cachePath);
    expect(typeof cached.generatedAt).toBe("string");
    expect(cached.generatedAt.length).toBeGreaterThan(0);

    expect(NotificationSendRecommendation).toHaveBeenCalled();

    const errorMessages = (mockModuleLogger.error as jest.Mock).mock.calls.map(
      (call) => String(call[0]),
    );
    expect(
      errorMessages.some((message) =>
        message.includes("Failed to send recommendation notification"),
      ),
    ).toBe(true);
    expect(
      errorMessages.some((message) =>
        message.includes("Failed to generate recommendation"),
      ),
    ).toBe(false);
  });
});
