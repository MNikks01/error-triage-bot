import { setTimeout as sleep } from "node:timers/promises";
import pino from "pino";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { applyServerTimeouts, closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { runDigest } from "./modules/digest/service.js";
import { HashingEmbedder } from "./modules/ingest/embed.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const { pool, hints, digestStores, digestOptions } = await createRuntime(config, log, 10, "error-triage-api");
const metrics = createMetrics();

let isShuttingDown = () => false;
const app = buildApp({
  config,
  pool,
  metrics,
  embedder: new HashingEmbedder(),
  hintsEnabled: hints !== null,
  isShuttingDown: () => isShuttingDown(),
  triggerDigest: () => runDigest(digestStores, metrics, log, { ...digestOptions, force: true }),
});
const server = app.listen(config.PORT, config.HOST, (err) => {
  // Express 5 hands a failed listen to this callback instead of throwing.
  if (err) throw err;
  log.info({ port: config.PORT }, "listening");
});
applyServerTimeouts(server);

({ isShuttingDown } = installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Readiness now fails; give the load balancer a moment to stop routing here before closing.
  () => sleep(Math.min(2_000, config.SHUTDOWN_TIMEOUT_MS / 4)),
  () => closeServer(server),
  () => pool.end(),
]));
