import express, { type Request } from "express";
import { z } from "zod";
import type { Config } from "../config.js";
import type { Repository } from "../db/repository.js";
import { embeddingText, type Embedder } from "../domain/embed.js";
import { normalizeEvent } from "../domain/normalize.js";
import type { DigestOutcome } from "../jobs.js";
import { createMetrics } from "../metrics.js";
import { extractEvent, INGESTED_RESOURCES, verifySentrySignature } from "../sentry/webhook.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./http.js";

export interface AppDeps {
  config: Pick<
    Config,
    | "LOG_LEVEL"
    | "RATE_LIMIT_PER_MINUTE"
    | "WEBHOOK_RATE_LIMIT_PER_MINUTE"
    | "TRUST_PROXY"
    | "SENTRY_CLIENT_SECRET"
    | "USER_HASH_SALT"
    | "CLUSTER_DISTANCE"
  >;
  repo: Repository;
  embedder: Embedder;
  hintsEnabled: boolean;
  triggerDigest: () => Promise<DigestOutcome>;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

type RawRequest = Request & { rawBody?: string };

const IssuesQuery = z.object({
  windowHours: z.coerce.number().int().min(1).max(720).default(24),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  project: z.string().max(100).optional(),
});
const IdParams = z.object({ id: z.uuid() });

export function buildApp({ config, repo, embedder, hintsEnabled, triggerDigest, isShuttingDown = () => false }: AppDeps) {
  const metrics = createMetrics();
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    httpDuration: metrics.httpDuration,
    redact: ['req.headers["sentry-hook-signature"]'],
  });
  const authenticate = bearerAuth((k) => repo.findActiveKeyId(k));

  // Operational endpoints sit before the rate limiter.
  app.get("/healthz", (_req, res) => void res.json({ status: "ok" }));
  app.get("/readyz", async (_req, res) => {
    if (isShuttingDown()) return void res.status(503).json({ status: "shutting_down" });
    try {
      await repo.ping();
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });
  app.get("/metrics", async (_req, res) => void res.type(metrics.registry.contentType).send(await metrics.registry.metrics()));

  // Keep the exact bytes: Sentry signs the raw body, and re-serialising JSON would break the HMAC.
  app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => void ((req as RawRequest).rawBody = buf.toString("utf8")) }));

  // Webhooks get their own, higher limit and are not counted against the API limit.
  app.post("/webhooks/sentry", perMinute(config.WEBHOOK_RATE_LIMIT_PER_MINUTE), async (req: RawRequest, res) => {
    const signature = req.headers["sentry-hook-signature"];
    if (!verifySentrySignature(req.rawBody ?? "", typeof signature === "string" ? signature : undefined, config.SENTRY_CLIENT_SECRET)) {
      return void res.status(401).json({ error: "Invalid signature" });
    }
    const resource = req.headers["sentry-hook-resource"];
    if (typeof resource !== "string" || !INGESTED_RESOURCES.has(resource)) return void res.status(202).json({ status: "ignored" });

    const event = extractEvent(req.body);
    if (!event) return void res.status(400).json({ error: "Payload has no usable error event" });

    const normalized = normalizeEvent(event, config.USER_HASH_SALT);
    const embedding = await embedder.embed(embeddingText(normalized));
    const result = await repo.ingest(normalized, embedding, { maxDistance: config.CLUSTER_DISTANCE, hintsEnabled });
    metrics.ingested.inc({ outcome: result.status });
    res.status(202).json(result);
  });

  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));

  app.get("/v1/issues", authenticate, async (req, res) => {
    const q = IssuesQuery.parse(req.query);
    res.json({
      windowHours: q.windowHours,
      issues: await repo.rankIssues({ windowHours: q.windowHours, limit: q.limit, project: q.project }),
    });
  });

  app.get("/v1/issues/:id", authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const issue = params.success ? await repo.getIssue(params.data.id) : undefined;
    if (!issue) return void res.status(404).json({ error: "Not found" });
    res.json(issue);
  });

  app.post("/v1/digest", perMinute(5), authenticate, async (_req, res) => void res.json({ status: await triggerDigest() }));

  return finish(app);
}
