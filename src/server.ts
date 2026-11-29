import { buildApp } from "./api/app.js";
import { loadConfig } from "./config.js";
import { HashingEmbedder } from "./domain/embed.js";
import { runDigest } from "./jobs.js";
import { createMetrics } from "./metrics.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig();
const { pool, repo, hints } = await createRuntime(config, 10);
const digestMetrics = createMetrics();
const app = await buildApp({
  config,
  repo,
  embedder: new HashingEmbedder(),
  hintsEnabled: hints !== null,
  triggerDigest: () => runDigest(repo, digestMetrics, app.log, { slackWebhookUrl: config.SLACK_WEBHOOK_URL, intervalHours: config.DIGEST_INTERVAL_HOURS, topN: config.DIGEST_TOP_N, force: true }),
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, "shutting down");
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

await app.listen({ host: config.HOST, port: config.PORT });
