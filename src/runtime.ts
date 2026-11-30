import Anthropic from "@anthropic-ai/sdk";
import type { Logger } from "pino";
import type { Config } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { DigestRepository } from "./modules/digest/repository.js";
import type { DigestOptions } from "./modules/digest/service.js";
import { ClaudeHintProvider, type HintProvider } from "./modules/hints/provider.js";
import { IssueRepository } from "./modules/issues/repository.js";

/** Shared wiring for the API and worker processes. */
export async function createRuntime(config: Config, log: Logger, poolSize: number, name: string) {
  initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
  const pool = createPool({ ...config, DB_POOL_MAX: Math.min(config.DB_POOL_MAX, poolSize) }, log, name);
  await migrate(pool);
  const hints: HintProvider | null = config.ANTHROPIC_API_KEY
    ? new ClaudeHintProvider(new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 60_000 }), config.HINT_MODEL)
    : null;
  const digestStores = { digests: new DigestRepository(pool), issues: new IssueRepository(pool) };
  const digestOptions: DigestOptions = {
    slackWebhookUrl: config.SLACK_WEBHOOK_URL,
    intervalHours: config.DIGEST_INTERVAL_HOURS,
    topN: config.DIGEST_TOP_N,
  };
  return { pool, hints, digestStores, digestOptions };
}
