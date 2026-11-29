import { setTimeout as sleep } from "node:timers/promises";
import pino from "pino";
import { buildApp } from "./api/app.js";
import { loadConfig } from "./config.js";
import { HashingEmbedder } from "./domain/embed.js";
import { runDigest } from "./jobs.js";
import { applyServerTimeouts, closeServer, installShutdown } from "./lifecycle.js";
import { createMetrics } from "./metrics.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const { pool, repo, hints } = await createRuntime(config, log, 10, "error-triage-api");
const digestMetrics = createMetrics();

let isShuttingDown = () => false;
const app = buildApp({
  config,
  repo,
  embedder: new HashingEmbedder(),
  hintsEnabled: hints !== null,
  isShuttingDown: () => isShuttingDown(),
  triggerDigest: () =>
    runDigest(repo, digestMetrics, log, {
      slackWebhookUrl: config.SLACK_WEBHOOK_URL,
      intervalHours: config.DIGEST_INTERVAL_HOURS,
      topN: config.DIGEST_TOP_N,
      force: true,
    }),
});
const server = app.listen(config.PORT, config.HOST, () => log.info({ port: config.PORT }, "listening"));
applyServerTimeouts(server);

({ isShuttingDown } = installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Readiness now fails; give the load balancer a moment to stop routing here before closing.
  () => sleep(Math.min(2_000, config.SHUTDOWN_TIMEOUT_MS / 4)),
  () => closeServer(server),
  () => pool.end(),
]));
