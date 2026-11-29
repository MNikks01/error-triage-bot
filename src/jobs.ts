import type { PgRepository } from "./db/repository.js";
import type { HintProvider } from "./hints/hints.js";
import type { Metrics } from "./metrics.js";
import { buildDigest, postToSlack } from "./slack/digest.js";

type Store = Pick<PgRepository, "claimHintJobs" | "finishHint" | "tryLock" | "lastDigestAt" | "recordDigest" | "rankIssues">;
type Log = { info(o: object, m: string): void; warn(o: object, m: string): void };

const MAX_HINT_ATTEMPTS = 3;

/** Generates fix hints for newly created issues. Failed attempts go back to the queue up to three times. */
export async function runHintJobs(store: Store, provider: HintProvider | null, metrics: Metrics, log: Log, batch = 5): Promise<number> {
  if (!provider) return 0;
  const jobs = await store.claimHintJobs(batch);
  for (const job of jobs) {
    try {
      const result = await provider.suggest(job);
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

export interface DigestOptions {
  slackWebhookUrl?: string;
  intervalHours: number;
  topN: number;
  force?: boolean;
  send?: typeof postToSlack;
}

export type DigestOutcome = "sent" | "empty" | "skipped" | "disabled" | "error";

/** Posts the top issues to Slack once per interval; an advisory lock keeps replicas from double-posting. */
export async function runDigest(store: Store, metrics: Metrics, log: Log, opts: DigestOptions): Promise<DigestOutcome> {
  if (!opts.slackWebhookUrl) return "disabled";
  const release = await store.tryLock("digest");
  if (!release) return "skipped";
  try {
    const last = await store.lastDigestAt();
    if (!opts.force && last && Date.now() - last.getTime() < opts.intervalHours * 3_600_000) return "skipped";
    const issues = await store.rankIssues({ windowHours: opts.intervalHours, limit: opts.topN });
    if (issues.length === 0) {
      await store.recordDigest("empty", 0);
      metrics.digests.inc({ status: "empty" });
      return "empty";
    }
    try {
      await (opts.send ?? postToSlack)(opts.slackWebhookUrl, buildDigest(issues, opts.intervalHours));
      await store.recordDigest("sent", issues.length);
      metrics.digests.inc({ status: "sent" });
      log.info({ issues: issues.length }, "digest sent");
      return "sent";
    } catch (err) {
      await store.recordDigest("error", issues.length, (err as Error).message);
      metrics.digests.inc({ status: "error" });
      log.warn({ err: (err as Error).message }, "digest failed");
      return "error";
    }
  } finally {
    await release();
  }
}
