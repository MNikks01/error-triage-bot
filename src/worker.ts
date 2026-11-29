import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { runDigest, runHintJobs } from "./jobs.js";
import { createMetrics } from "./metrics.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const { pool, repo, hints } = await createRuntime(config, 5);
const metrics = createMetrics();
if (!hints) log.warn("ANTHROPIC_API_KEY not set: fix hints disabled");
if (!config.SLACK_WEBHOOK_URL) log.warn("SLACK_WEBHOOK_URL not set: digests disabled");

let stopping = false;
let wake: (() => void) | undefined;
let lastTick = Date.now();

const health = createServer(async (req, res) => {
  if (req.url === "/metrics") {
    res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
    return;
  }
  if (req.url !== "/healthz") {
    res.writeHead(404).end();
    return;
  }
  const stalled = Date.now() - lastTick > config.WORKER_TICK_SECONDS * 10_000;
  res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
});
health.listen(config.WORKER_PORT, config.HOST);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    log.info({ signal }, "stopping after current tick");
    stopping = true;
    wake?.();
  });
}

while (!stopping) {
  try {
    // Drain the hint queue, then check whether a digest is due.
    while (!stopping && (await runHintJobs(repo, hints, metrics, log)) > 0);
    await runDigest(repo, metrics, log, { slackWebhookUrl: config.SLACK_WEBHOOK_URL, intervalHours: config.DIGEST_INTERVAL_HOURS, topN: config.DIGEST_TOP_N });
  } catch (err) {
    log.error({ err: (err as Error).message }, "worker tick failed");
  }
  lastTick = Date.now();
  await new Promise<void>((r) => {
    wake = r;
    setTimeout(r, config.WORKER_TICK_SECONDS * 1000).unref();
  });
}

health.close();
await pool.end();
