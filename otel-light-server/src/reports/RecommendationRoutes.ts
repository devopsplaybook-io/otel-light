import { FastifyInstance } from "fastify";
import {
  AuthHasScope,
  AuthMustBeAdmin,
} from "@devopsplaybook.io/common-utils";
import { OTelLogger } from "../OTelContext";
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

const logger = OTelLogger().createModuleLogger("RecommendationRoutes");

// The cached payload and the LLM text include log totals, per-severity
// counts and top error messages: both the `traces` and `logs` scopes are
// required (the logs endpoints grant the same data only with `logs`).
export class RecommendationRoutes {
  //
  public async getRoutes(fastify: FastifyInstance): Promise<void> {
    //
    fastify.get("/", async (req, res) => {
      try {
        await AuthHasScope(req, res, "traces");
        await AuthHasScope(req, res, "logs");
      } catch {
        return;
      }
      const cached = await RecommendationGetCached();
      if (!cached) {
        return res.status(200).send({
          generatedAt: null,
          periodHours: null,
          stats: null,
          analysis: null,
          recommendations: null,
        });
      }
      return res.status(200).send(cached);
    });

    fastify.get("/status", async (req, res) => {
      try {
        await AuthMustBeAdmin(req, res);
      } catch {
        return;
      }
      return res.status(200).send(RecommendationGetStatus());
    });

    fastify.post("/regenerate", async (req, res) => {
      try {
        await AuthMustBeAdmin(req, res);
      } catch {
        return;
      }
      if (!RecommendationIsConfigured()) {
        return res
          .status(503)
          .send({ error: "LLM recommendation is not configured" });
      }
      if (RecommendationIsGenerating()) {
        return res
          .status(409)
          .send({ error: "Recommendation generation is already running" });
      }
      // Generation can take up to LLM_RECOMMENDATION_TIMEOUT_SECONDS: accept
      // and run in the background, serialized with the scheduled jobs and
      // other admin-triggered regenerations. Clients poll GET /api/recommendation
      // and GET /api/recommendation/status for the outcome.
      void ScheduledJobRunExclusive(
        "llm-recommendation-regenerate",
        RecommendationGenerate,
        ScheduledJobOverlapWaitMinutes(),
      )
        .then(async (outcome) => {
          if (outcome === "skipped") {
            await RecommendationMarkSkipped();
          }
        })
        .catch((err) =>
          logger.error(
            `Failed to regenerate recommendation: ${err.message}`,
            err,
          ),
        );
      return res.status(202).send({ started: true });
    });
  }
}
