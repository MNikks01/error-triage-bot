import { collectDefaultMetrics, Counter, Histogram, Registry } from "prom-client";

export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  return {
    registry,
    httpDuration: new Histogram({
      name: "http_request_duration_seconds",
      help: "HTTP request duration",
      labelNames: ["method", "route", "status_code"],
      registers: [registry],
    }),
    ingested: new Counter({
      name: "events_ingested_total",
      help: "Sentry events by clustering outcome",
      labelNames: ["outcome"],
      registers: [registry],
    }),
    hints: new Counter({ name: "hints_total", help: "Fix hint attempts by outcome", labelNames: ["status"], registers: [registry] }),
    digests: new Counter({ name: "digests_total", help: "Slack digests by outcome", labelNames: ["status"], registers: [registry] }),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
