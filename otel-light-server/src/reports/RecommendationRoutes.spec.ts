import Fastify from "fastify";

jest.mock("@devopsplaybook.io/common-utils", () => ({
  ...jest.requireActual("@devopsplaybook.io/common-utils"),
  AuthMustBeAdmin: jest.fn(),
  AuthHasScope: jest.fn(),
}));

jest.mock("../OTelContext", () => {
  const moduleLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return { OTelLogger: () => ({ createModuleLogger: () => moduleLogger }) };
});

jest.mock("../ScheduledJobs", () => ({
  ScheduledJobRunExclusive: jest.fn(),
  ScheduledJobOverlapWaitMinutes: jest.fn(() => 0),
}));

jest.mock("./Recommendation", () => ({
  RecommendationGetCached: jest.fn(),
  RecommendationGenerate: jest.fn(),
  RecommendationGetStatus: jest.fn(),
  RecommendationIsConfigured: jest.fn(),
  RecommendationIsGenerating: jest.fn(),
  RecommendationMarkSkipped: jest.fn(),
}));

import {
  AuthHasScope,
  AuthMustBeAdmin,
} from "@devopsplaybook.io/common-utils";
import {
  ScheduledJobOverlapWaitMinutes,
  ScheduledJobRunExclusive,
} from "../ScheduledJobs";
import {
  RecommendationGenerate,
  RecommendationGetCached,
  RecommendationGetStatus,
  RecommendationIsConfigured,
  RecommendationIsGenerating,
  RecommendationMarkSkipped,
} from "./Recommendation";
import { RecommendationRoutes } from "./RecommendationRoutes";

const denyAdmin = (mock: jest.Mock) =>
  mock.mockImplementation(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (_req: unknown, res: any) => {
      res.status(403).send({ error: "Access Denied" });
      throw new Error("Access Denied");
    },
  );

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("RecommendationRoutes status and regeneration errors (M5)", () => {
  let fastify: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    fastify = Fastify();
    await fastify.register(new RecommendationRoutes().getRoutes, {
      prefix: "/api/recommendation",
    });
    await fastify.ready();
  });

  afterAll(async () => {
    await fastify.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (AuthMustBeAdmin as jest.Mock).mockResolvedValue(undefined);
    (AuthHasScope as jest.Mock).mockResolvedValue(undefined);
    (ScheduledJobOverlapWaitMinutes as jest.Mock).mockReturnValue(0);
    (RecommendationGetCached as jest.Mock).mockResolvedValue(null);
    (RecommendationGenerate as jest.Mock).mockResolvedValue(undefined);
    (RecommendationGetStatus as jest.Mock).mockReturnValue({
      status: "idle",
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
    });
    (RecommendationIsConfigured as jest.Mock).mockReturnValue(true);
    (RecommendationIsGenerating as jest.Mock).mockReturnValue(false);
    (RecommendationMarkSkipped as jest.Mock).mockResolvedValue(undefined);
    (ScheduledJobRunExclusive as jest.Mock).mockResolvedValue("ran");
  });

  it("serves the generation status to admins", async () => {
    const status = {
      status: "error",
      lastAttemptAt: "2027-01-01T00:00:00.000Z",
      lastSuccessAt: null,
      lastError: "LLM recommendation generation failed",
    };
    (RecommendationGetStatus as jest.Mock).mockReturnValue(status);

    const res = await fastify.inject({
      method: "GET",
      url: "/api/recommendation/status",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(status);
    expect(AuthMustBeAdmin).toHaveBeenCalled();
  });

  it("forbids non-admins from reading the status", async () => {
    denyAdmin(AuthMustBeAdmin as jest.Mock);

    const res = await fastify.inject({
      method: "GET",
      url: "/api/recommendation/status",
    });

    expect(res.statusCode).toBe(403);
    expect(RecommendationGetStatus).not.toHaveBeenCalled();
  });

  it("answers 503 when the LLM recommendation is not configured", async () => {
    (RecommendationIsConfigured as jest.Mock).mockReturnValue(false);

    const res = await fastify.inject({
      method: "POST",
      url: "/api/recommendation/regenerate",
    });

    expect(res.statusCode).toBe(503);
    expect(res.json().error).toContain("not configured");
    expect(ScheduledJobRunExclusive).not.toHaveBeenCalled();
  });

  it("answers 409 while a recommendation generation is already running", async () => {
    (RecommendationIsGenerating as jest.Mock).mockReturnValue(true);

    const res = await fastify.inject({
      method: "POST",
      url: "/api/recommendation/regenerate",
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("already running");
    expect(ScheduledJobRunExclusive).not.toHaveBeenCalled();
  });

  it("records a mutex skip through the status endpoint", async () => {
    (ScheduledJobRunExclusive as jest.Mock).mockResolvedValue("skipped");

    const res = await fastify.inject({
      method: "POST",
      url: "/api/recommendation/regenerate",
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true });
    await flush();
    expect(ScheduledJobRunExclusive).toHaveBeenCalledWith(
      "llm-recommendation-regenerate",
      RecommendationGenerate,
      0,
    );
    expect(RecommendationMarkSkipped).toHaveBeenCalledTimes(1);
  });

  it("does not mark a skip when the generation ran", async () => {
    const res = await fastify.inject({
      method: "POST",
      url: "/api/recommendation/regenerate",
    });
    expect(res.statusCode).toBe(202);
    await flush();
    expect(RecommendationMarkSkipped).not.toHaveBeenCalled();
  });
});
