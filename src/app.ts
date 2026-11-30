import express, { type Request } from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import type { DigestOutcome } from "./modules/digest/service.js";
import { healthRoutes } from "./modules/health/routes.js";
import type { Embedder } from "./modules/ingest/embed.js";
import { ingestRoutes } from "./modules/ingest/routes.js";
import { IngestService } from "./modules/ingest/service.js";
import { IssueRepository } from "./modules/issues/repository.js";
import { issueRoutes } from "./modules/issues/routes.js";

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
    | "CORS_ORIGINS"
  >;
  pool: pg.Pool;
  embedder: Embedder;
  hintsEnabled: boolean;
  triggerDigest: () => Promise<DigestOutcome>;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({
  config,
  pool,
  embedder,
  hintsEnabled,
  triggerDigest,
  metrics = createMetrics(),
  isShuttingDown = () => false,
}: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
    redact: ['req.headers["sentry-hook-signature"]'],
  });
  const keys = new ApiKeyRepository(pool);
  const issues = new IssueRepository(pool);

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  // Keep the exact bytes: Sentry signs the raw body, and re-serialising JSON would break the HMAC.
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buf) => void ((req as Request & { rawBody?: string }).rawBody = buf.toString("utf8")),
    }),
  );
  // Webhooks get their own, higher limit and are not counted against the API limit.
  app.use(
    ingestRoutes({
      service: new IngestService(
        issues,
        embedder,
        { userHashSalt: config.USER_HASH_SALT, maxDistance: config.CLUSTER_DISTANCE, hintsEnabled },
        metrics,
      ),
      secret: config.SENTRY_CLIENT_SECRET,
      limit: perMinute(config.WEBHOOK_RATE_LIMIT_PER_MINUTE),
    }),
  );
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(issueRoutes({ issues, authenticate: bearerAuth((k) => keys.findActiveId(k)), triggerDigest, digestLimit: perMinute(5) }));
  return finish(app);
}
