import type { Metrics } from "../../lib/metrics.js";
import type { HintProvider } from "./provider.js";
import type { HintRepository } from "./repository.js";

type Store = Pick<HintRepository, "claimHintJobs" | "finishHint">;
type Log = { info(o: object, m: string): void; warn(o: object, m: string): void };

const MAX_HINT_ATTEMPTS = 3;

/** Generates fix hints for newly created issues. Failed attempts go back to the queue up to three times. */
export async function runHintJobs(store: Store, provider: HintProvider | null, metrics: Metrics, log: Log, batch = 5): Promise<number> {
  if (!provider) return 0;
  const jobs = await store.claimHintJobs(batch);
  metrics.hintQueue.set(jobs.length);
  for (const job of jobs) {
    try {
      const result = await metrics.track("anthropic", () => provider.suggest(job));
      await store.finishHint(job.id, result);
      metrics.hints.inc({ status: result.status });
    } catch (err) {
      const status = job.attempts >= MAX_HINT_ATTEMPTS ? "failed" : "pending";
      await store.finishHint(job.id, { status });
      metrics.hints.inc({ status: "error" });
      log.warn({ issueId: job.id, attempt: job.attempts, err: (err as Error).message }, "hint generation failed");
    }
  }
  return jobs.length;
}
