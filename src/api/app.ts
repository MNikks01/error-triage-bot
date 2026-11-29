import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "../config.js";
import type { Repository } from "../db/repository.js";
import { embeddingText, type Embedder } from "../domain/embed.js";
import { normalizeEvent } from "../domain/normalize.js";
import type { DigestOutcome } from "../jobs.js";
import { createMetrics } from "../metrics.js";
import { extractEvent, INGESTED_RESOURCES, verifySentrySignature } from "../sentry/webhook.js";

export interface AppDeps {
  config: Pick<Config, "LOG_LEVEL" | "RATE_LIMIT_PER_MINUTE" | "WEBHOOK_RATE_LIMIT_PER_MINUTE" | "TRUST_PROXY" | "SENTRY_CLIENT_SECRET" | "USER_HASH_SALT" | "CLUSTER_DISTANCE">;
  repo: Repository;
  embedder: Embedder;
  hintsEnabled: boolean;
  triggerDigest: () => Promise<DigestOutcome>;
}

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const IssuesQuery = z.object({
  windowHours: z.coerce.number().int().min(1).max(720).default(24),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  project: z.string().max(100).optional(),
});
const IdParams = z.object({ id: z.uuid() });

export async function buildApp({ config, repo, embedder, hintsEnabled, triggerDigest }: AppDeps) {
  const app = Fastify({
    logger: { level: config.LOG_LEVEL, redact: ["req.headers.authorization", 'req.headers["sentry-hook-signature"]'] },
    bodyLimit: 1024 * 1024,
    trustProxy: config.TRUST_PROXY,
    requestIdHeader: "x-request-id",
  });

  // Keep the exact bytes: Sentry signs the raw body, and re-serialising JSON would break the HMAC.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    req.rawBody = body as string;
    try {
      done(null, body === "" ? undefined : JSON.parse(body as string));
    } catch {
      done(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }), undefined);
    }
  });

  const metrics = createMetrics();
  app.addHook("onResponse", async (req, reply) => {
    metrics.httpDuration.observe({ method: req.method, route: req.routeOptions.url ?? "unmatched", status_code: reply.statusCode }, reply.elapsedTime / 1000);
  });

  await app.register(helmet);
  await app.register(rateLimit, { max: config.RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" });

  app.setErrorHandler((err: { statusCode?: number; message: string }, req, reply) => {
    if (err instanceof z.ZodError) return reply.status(400).send({ error: "Invalid request", issues: z.flattenError(err) });
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, "request failed");
    return reply.status(status).send({ error: status >= 500 ? "Internal Server Error" : err.message });
  });

  const authenticate = async (req: FastifyRequest, reply: FastifyReply) => {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    const keyId = match ? await repo.findActiveKeyId(match[1]!) : undefined;
    if (keyId === undefined) return reply.status(401).send({ error: "Missing or invalid API key" });
  };

  const ops = { config: { rateLimit: false } };
  app.get("/healthz", ops, async () => ({ status: "ok" }));
  app.get("/readyz", ops, async (_req, reply) => {
    try {
      await repo.ping();
      return { status: "ready" };
    } catch {
      return reply.status(503).send({ status: "unavailable" });
    }
  });
  app.get("/metrics", ops, async (_req, reply) => reply.type(metrics.registry.contentType).send(await metrics.registry.metrics()));

  app.post("/webhooks/sentry", { config: { rateLimit: { max: config.WEBHOOK_RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" } } }, async (req, reply) => {
    const signature = req.headers["sentry-hook-signature"];
    if (!verifySentrySignature(req.rawBody ?? "", typeof signature === "string" ? signature : undefined, config.SENTRY_CLIENT_SECRET)) {
      return reply.status(401).send({ error: "Invalid signature" });
    }
    const resource = req.headers["sentry-hook-resource"];
    if (typeof resource !== "string" || !INGESTED_RESOURCES.has(resource)) return reply.status(202).send({ status: "ignored" });

    const event = extractEvent(req.body);
    if (!event) return reply.status(400).send({ error: "Payload has no usable error event" });

    const normalized = normalizeEvent(event, config.USER_HASH_SALT);
    const embedding = await embedder.embed(embeddingText(normalized));
    const result = await repo.ingest(normalized, embedding, { maxDistance: config.CLUSTER_DISTANCE, hintsEnabled });
    metrics.ingested.inc({ outcome: result.status });
    return reply.status(202).send(result);
  });

  app.get("/v1/issues", { preHandler: authenticate }, async (req) => {
    const q = IssuesQuery.parse(req.query);
    return { windowHours: q.windowHours, issues: await repo.rankIssues({ windowHours: q.windowHours, limit: q.limit, project: q.project }) };
  });

  app.get("/v1/issues/:id", { preHandler: authenticate }, async (req, reply) => {
    const params = IdParams.safeParse(req.params);
    const issue = params.success ? await repo.getIssue(params.data.id) : undefined;
    return issue ?? reply.status(404).send({ error: "Not found" });
  });

  app.post("/v1/digest", { preHandler: authenticate, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async () => ({ status: await triggerDigest() }));

  return app;
}
