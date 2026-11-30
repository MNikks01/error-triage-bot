import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { runDigest } from "./modules/digest/service.js";
import { runHintJobs } from "./modules/hints/jobs.js";
import { HintRepository } from "./modules/hints/repository.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const { pool, hints, digestStores, digestOptions } = await createRuntime(config, log, 5, "error-triage-worker");
const hintStore = new HintRepository(pool);
const metrics = createMetrics();
if (!hints) log.warn("ANTHROPIC_API_KEY not set: fix hints disabled");
if (!config.SLACK_WEBHOOK_URL) log.warn("SLACK_WEBHOOK_URL not set: digests disabled");

let lastTick = Date.now();
const stop = new AbortController();

const health = createServer((req, res) => {
  void (async () => {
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
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Finish the current hint or digest; an unfinished hint job is reclaimed by the next worker after 10 minutes.
  async () => {
    stop.abort();
    await loopDone;
  },
  () => closeServer(health),
  () => pool.end(),
]);

async function loop() {
  while (!stop.signal.aborted) {
    try {
      // Drain the hint queue, then check whether a digest is due.
      while (!stop.signal.aborted && (await runHintJobs(hintStore, hints, metrics, log)) > 0);
      await runDigest(digestStores, metrics, log, digestOptions);
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastTick = Date.now();
    metrics.workerLastTick.set(lastTick / 1000);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, config.WORKER_TICK_SECONDS * 1000);
      stop.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
  }
}

loopDone = loop();
await loopDone;
