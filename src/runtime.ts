import Anthropic from "@anthropic-ai/sdk";
import type { Logger } from "pino";
import type { Config } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { PgRepository } from "./db/repository.js";
import { ClaudeHintProvider, type HintProvider } from "./hints/hints.js";

/** Shared wiring for the API and worker processes. */
export async function createRuntime(config: Config, log: Logger, poolSize: number, name: string) {
  const pool = createPool({ ...config, DB_POOL_MAX: Math.min(config.DB_POOL_MAX, poolSize) }, log, name);
  await migrate(pool);
  const repo = new PgRepository(pool);
  const hints: HintProvider | null = config.ANTHROPIC_API_KEY
    ? new ClaudeHintProvider(new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 60_000 }), config.HINT_MODEL)
    : null;
  return { pool, repo, hints };
}
