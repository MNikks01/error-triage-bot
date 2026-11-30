import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Process, per-route latency, per-dependency health and triage metrics. One registry per process. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const dependencyUp = new Gauge({
    name: "dependency_up",
    help: "1 if the last call to the dependency succeeded",
    labelNames: ["dependency"],
    registers: [registry],
  });
  const dependencyLatency = new Histogram({
    name: "dependency_latency_seconds",
    help: "Latency of calls to a dependency",
    labelNames: ["dependency"],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30],
    registers: [registry],
  });

  /** Times a call to a dependency and records whether it succeeded. */
  async function track<T>(dependency: string, fn: () => Promise<T>): Promise<T> {
    const end = dependencyLatency.startTimer({ dependency });
    try {
      const result = await fn();
      dependencyUp.set({ dependency }, 1);
      return result;
    } catch (err) {
      dependencyUp.set({ dependency }, 0);
      throw err;
    } finally {
      end();
    }
  }

  const ingested = new Counter({
    name: "events_ingested_total",
    help: "Sentry events by clustering outcome",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const hints = new Counter({ name: "hints_total", help: "Fix hint attempts by outcome", labelNames: ["status"], registers: [registry] });
  const hintQueue = new Gauge({ name: "hint_jobs_claimed", help: "Hint jobs claimed in the last worker pass", registers: [registry] });
  const digests = new Counter({ name: "digests_total", help: "Slack digests by outcome", labelNames: ["status"], registers: [registry] });
  const workerLastTick = new Gauge({
    name: "worker_last_tick_timestamp_seconds",
    help: "Unix time of the worker's last completed tick",
    registers: [registry],
  });

  return { registry, httpDuration, track, ingested, hints, hintQueue, digests, workerLastTick };
}

export type Metrics = ReturnType<typeof createMetrics>;
