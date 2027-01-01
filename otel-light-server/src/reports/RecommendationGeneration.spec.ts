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
  NotificationSendRecommendation: jest.fn(async () => undefined),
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
import { DbUtilsNoTelemetryQuerySQL } from "../utils-std-ts/DbUtilsNoTelemetry";
import {
  RecommendationGenerate,
  RecommendationGetCached,
  RecommendationGetStatus,
  RecommendationInit,
  RecommendationIsConfigured,
  RecommendationIsGenerating,
  RecommendationIsValidPayload,
  RecommendationSanitizeLlmError,
} from "./Recommendation";

const postMock = axios.post as jest.Mock;
const queryMock = DbUtilsNoTelemetryQuerySQL as jest.Mock;
const fakeSpan = { end: jest.fn() } as never;
const mockModuleLogger = (
  jest.requireMock("../OTelContext") as {
    __moduleLogger: { error: jest.Mock };
  }
).__moduleLogger;

const config = (dataDir: string) =>
  ({
    DATA_DIR: dataDir,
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
  }) as never;

const llmResponse = (content: string) => ({
  data: { choices: [{ message: { content } }] },
});

describe("Recommendation generation resilience (M5)", () => {
  let tmpDir: string;
  let cachePath: string;
  let statusPath: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    queryMock.mockResolvedValue([]);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "otel-light-rec-gen-"));
    cachePath = path.join(tmpDir, "recommendation.json");
    statusPath = path.join(tmpDir, "recommendation-status.json");
    await RecommendationInit(fakeSpan, config(tmpDir));
  });

  afterEach(async () => {
    await fs.remove(tmpDir);
  });

  it("preserves the cached recommendation on LLM failure and recovers on success", async () => {
    postMock.mockResolvedValue(
      llmResponse(
        "## Analysis\nAll systems healthy and stable.\n\n## Recommendations\n- Keep monitoring latency.",
      ),
    );
    await RecommendationGenerate();
    const cachedBefore = await fs.readJson(cachePath);
    expect(cachedBefore.analysis).toContain("All systems healthy");
    expect(cachedBefore.recommendations).toContain("Keep monitoring");
    const statusBefore = RecommendationGetStatus();
    expect(statusBefore.status).toBe("success");
    expect(statusBefore.lastError).toBeNull();
    expect(statusBefore.lastSuccessAt).toBeTruthy();

    postMock.mockRejectedValue(
      new Error("connect ECONNREFUSED internal-llm.internal:8443"),
    );
    await expect(RecommendationGenerate()).rejects.toThrow(
      "LLM recommendation generation failed",
    );

    const cachedAfter = await fs.readJson(cachePath);
    expect(cachedAfter).toEqual(cachedBefore);
    const statusAfter = RecommendationGetStatus();
    expect(statusAfter.status).toBe("error");
    expect(statusAfter.lastError).toBe("LLM recommendation generation failed");
    expect(statusAfter.lastSuccessAt).toBe(statusBefore.lastSuccessAt);
    expect(JSON.stringify(await fs.readJson(statusPath))).not.toContain(
      "internal-llm",
    );
    const errorMessages = (mockModuleLogger.error as jest.Mock).mock.calls.map(
      (call) => String(call[0]),
    );
    expect(
      errorMessages.some((message) =>
        message.includes("connect ECONNREFUSED internal-llm.internal:8443"),
      ),
    ).toBe(true);

    postMock.mockResolvedValue(
      llmResponse(
        "## Analysis\nRecovered analysis after the failure.\n\n## Recommendations\n- Follow up on the outage.",
      ),
    );
    await RecommendationGenerate();

    const cachedRecovered = await fs.readJson(cachePath);
    expect(cachedRecovered.analysis).toContain("Recovered analysis");
    expect(cachedRecovered.recommendations).toContain("Follow up");
    const statusRecovered = RecommendationGetStatus();
    expect(statusRecovered.status).toBe("success");
    expect(statusRecovered.lastError).toBeNull();
    expect(statusRecovered.lastSuccessAt).toBeTruthy();
  });

  it("keeps the cache and reports a sanitized status on empty LLM output", async () => {
    postMock.mockResolvedValue(
      llmResponse(
        "## Analysis\nGood first analysis of the system.\n\n## Recommendations\n- First recommendation.",
      ),
    );
    await RecommendationGenerate();
    const cachedBefore = await fs.readJson(cachePath);

    postMock.mockResolvedValue(llmResponse(""));
    await expect(RecommendationGenerate()).rejects.toThrow(
      "LLM returned an empty response",
    );

    expect(await fs.readJson(cachePath)).toEqual(cachedBefore);
    const status = RecommendationGetStatus();
    expect(status.status).toBe("error");
    expect(status.lastError).toBe("LLM returned an empty response");
    expect(JSON.stringify(status)).not.toContain("internal");
  });

  it("logs and sanitizes statistics collection failures without touching the cache", async () => {
    postMock.mockResolvedValue(
      llmResponse(
        "## Analysis\nHealthy baseline before the DB failure.\n\n## Recommendations\n- Baseline recommendation.",
      ),
    );
    await RecommendationGenerate();
    const cachedBefore = await fs.readJson(cachePath);
    const lastSuccessBefore = RecommendationGetStatus().lastSuccessAt;

    queryMock.mockRejectedValue(
      new Error("SQLITE_ERROR database /internal/db/path failed"),
    );
    await expect(RecommendationGenerate()).rejects.toThrow("SQLITE_ERROR");

    expect(await fs.readJson(cachePath)).toEqual(cachedBefore);
    const status = RecommendationGetStatus();
    expect(status.status).toBe("error");
    expect(status.lastError).toBe(
      "Failed to collect statistics or persist the recommendation",
    );
    expect(status.lastSuccessAt).toBe(lastSuccessBefore);
    expect(JSON.stringify(await fs.readJson(statusPath))).not.toContain(
      "/internal/db/path",
    );
    const errorMessages = (mockModuleLogger.error as jest.Mock).mock.calls.map(
      (call) => String(call[0]),
    );
    expect(
      errorMessages.some((message) =>
        message.includes("Failed to generate recommendation"),
      ),
    ).toBe(true);
  });

  it("validates cached payload shapes and rejects legacy failure-text caches", async () => {
    const valid = {
      generatedAt: "2027-01-01T00:00:00.000Z",
      periodHours: 24,
      stats: {},
      analysis: "Valid analysis text",
      recommendations: "Valid recommendation text",
    };
    expect(RecommendationIsValidPayload(valid)).toBe(true);

    expect(
      RecommendationIsValidPayload({
        ...valid,
        analysis: "LLM recommendation generation failed: internal host:8443",
        recommendations: "",
      }),
    ).toBe(false);
    expect(
      RecommendationIsValidPayload({
        ...valid,
        analysis: "LLM returned an empty response. Please check API configuration.",
        recommendations: "",
      }),
    ).toBe(false);
    expect(RecommendationIsValidPayload({ ...valid, stats: null })).toBe(false);
    expect(RecommendationIsValidPayload({ ...valid, generatedAt: "" })).toBe(
      false,
    );
    expect(
      RecommendationIsValidPayload({ ...valid, periodHours: 0 }),
    ).toBe(false);
    expect(RecommendationIsValidPayload(null)).toBe(false);

    await fs.writeJson(cachePath, {
      ...valid,
      analysis: "LLM recommendation generation failed: internal host:8443",
      recommendations: "",
    });
    expect(await RecommendationGetCached()).toBeNull();

    await fs.writeJson(cachePath, valid);
    expect(await RecommendationGetCached()).toEqual(valid);
  });

  it("sanitizes LLM error categories without exposing messages", () => {
    expect(
      RecommendationSanitizeLlmError({
        message: "Request failed with status 502 at internal-host",
        response: { status: 502 },
      }),
    ).toBe("LLM request failed (HTTP 502)");
    expect(
      RecommendationSanitizeLlmError({
        code: "ECONNABORTED",
        message: "timeout of 180000ms exceeded",
      }),
    ).toBe("LLM request timed out");
    expect(
      RecommendationSanitizeLlmError(new Error("connect ECONNREFUSED secret:1")),
    ).toBe("LLM recommendation generation failed");
  });

  it("reports configured and running flags", async () => {
    expect(RecommendationIsConfigured()).toBe(true);
    expect(RecommendationIsGenerating()).toBe(false);
    const pending = new Promise(() => undefined);
    postMock.mockReturnValue(pending);
    const generation = RecommendationGenerate();
    expect(RecommendationIsGenerating()).toBe(true);
    expect(generation).toBeDefined();
    // Do not await the intentionally pending LLM call; re-init resets state.
    await RecommendationInit(fakeSpan, config(tmpDir));
    expect(RecommendationIsGenerating()).toBe(false);
  });
});
