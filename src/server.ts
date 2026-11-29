import pino from "pino";
import { buildApp } from "./api/app.js";
import { loadConfig } from "./config.js";
import { HashingEmbedder } from "./domain/embed.js";
import { runDigest } from "./jobs.js";
import { createMetrics } from "./metrics.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const { pool, repo, hints } = await createRuntime(config, 10);
const digestMetrics = createMetrics();
const app = buildApp({
  config,
  repo,
  embedder: new HashingEmbedder(),
  hintsEnabled: hints !== null,
  triggerDigest: () => runDigest(repo, digestMetrics, log, { slackWebhookUrl: config.SLACK_WEBHOOK_URL, intervalHours: config.DIGEST_INTERVAL_HOURS, topN: config.DIGEST_TOP_N, force: true }),
});
const server = app.listen(config.PORT, config.HOST, () => log.info({ port: config.PORT }, "listening"));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    log.info({ signal }, "shutting down");
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  });
}
