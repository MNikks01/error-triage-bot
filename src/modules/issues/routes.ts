import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { DigestOutcome } from "../digest/service.js";
import type { IssueRepository } from "./repository.js";

const IssuesQuery = z.object({
  windowHours: z.coerce.number().int().min(1).max(720).default(24),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
  project: z.string().max(100).optional(),
});
const IdParams = z.object({ id: z.uuid() });

/** Ranked issues and an on-demand digest, behind API-key auth. */
export function issueRoutes(deps: {
  issues: Pick<IssueRepository, "rankIssues" | "getIssue">;
  authenticate: RequestHandler;
  triggerDigest: () => Promise<DigestOutcome>;
  digestLimit: RequestHandler;
}): Router {
  const router = Router();

  router.get("/v1/issues", deps.authenticate, async (req, res) => {
    const q = IssuesQuery.parse(req.query);
    res.json({ windowHours: q.windowHours, limit: q.limit, offset: q.offset, issues: await deps.issues.rankIssues(q) });
  });

  router.get("/v1/issues/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const issue = params.success ? await deps.issues.getIssue(params.data.id) : undefined;
    if (!issue) return void res.status(404).json({ error: "Not found" });
    res.json(issue);
  });

  router.post(
    "/v1/digest",
    deps.digestLimit,
    deps.authenticate,
    async (_req, res) => void res.json({ status: await deps.triggerDigest() }),
  );

  return router;
}
