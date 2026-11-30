import { z } from "zod";

const ConfigSchema = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  WORKER_PORT: z.coerce.number().int().positive().default(9091),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  WEBHOOK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(1200),
  TRUST_PROXY: z.stringbool().default(false),
  /** Client secret of the Sentry internal integration; signs every webhook. */
  SENTRY_CLIENT_SECRET: z.string().min(16),
  /** Salt for hashing Sentry user ids / IPs before storage. */
  USER_HASH_SALT: z.string().min(16),
  /** Max cosine distance for joining an existing issue by embedding (0..2). */
  CLUSTER_DISTANCE: z.coerce.number().min(0).max(2).default(0.2),
  SLACK_WEBHOOK_URL: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://hooks.slack.com/"), "must be a https://hooks.slack.com/ incoming webhook")
    .optional(),
  DIGEST_INTERVAL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  DIGEST_TOP_N: z.coerce.number().int().min(1).max(25).default(10),
  /** LLM fix hints are on when an Anthropic key is present. */
  ANTHROPIC_API_KEY: z.string().optional(),
  HINT_MODEL: z.string().default("claude-opus-5-5"),
  WORKER_TICK_SECONDS: z.coerce.number().int().min(1).default(30),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(5000),
  /** Hard deadline for graceful shutdown; covers an in-flight LLM hint call. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  /** Comma-separated browser origins allowed by CORS; unset means no cross-origin access. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Compose passes unset optional variables as "", which must mean "not configured".
  const parsed = ConfigSchema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
