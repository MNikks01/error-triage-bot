import Anthropic from "@anthropic-ai/sdk";
import pg from "pg";
import type { Config } from "./config.js";
import { migrate } from "./db/migrate.js";
import { PgRepository } from "./db/repository.js";
import { ClaudeHintProvider, type HintProvider } from "./hints/hints.js";

/** Shared wiring for the API and worker processes. */
export async function createRuntime(config: Config, poolSize: number) {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: poolSize });
  await migrate(pool);
  const repo = new PgRepository(pool);
  const hints: HintProvider | null = config.ANTHROPIC_API_KEY ? new ClaudeHintProvider(new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, maxRetries: 2 }), config.HINT_MODEL) : null;
  return { pool, repo, hints };
}
