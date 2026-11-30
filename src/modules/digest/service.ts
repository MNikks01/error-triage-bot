import type { Metrics } from "../../lib/metrics.js";
import type { IssueRepository } from "../issues/repository.js";
import type { DigestRepository } from "./repository.js";
import { buildDigest, postToSlack } from "./slack.js";

export interface DigestStores {
  digests: Pick<DigestRepository, "tryLock" | "lastDigestAt" | "recordDigest">;
  issues: Pick<IssueRepository, "rankIssues">;
}
type Log = { info(o: object, m: string): void; warn(o: object, m: string): void };

export interface DigestOptions {
  slackWebhookUrl?: string;
  intervalHours: number;
  topN: number;
  force?: boolean;
  send?: typeof postToSlack;
}

export type DigestOutcome = "sent" | "empty" | "skipped" | "disabled" | "error";

/** Posts the top issues to Slack once per interval; an advisory lock keeps replicas from double-posting. */
export async function runDigest(
  { digests, issues: issueStore }: DigestStores,
  metrics: Metrics,
  log: Log,
  opts: DigestOptions,
): Promise<DigestOutcome> {
  if (!opts.slackWebhookUrl) return "disabled";
  const release = await digests.tryLock("digest");
  if (!release) return "skipped";
  try {
    const last = await digests.lastDigestAt();
    if (!opts.force && last && Date.now() - last.getTime() < opts.intervalHours * 3_600_000) return "skipped";
    const issues = await issueStore.rankIssues({ windowHours: opts.intervalHours, limit: opts.topN });
    if (issues.length === 0) {
      await digests.recordDigest("empty", 0);
      metrics.digests.inc({ status: "empty" });
      return "empty";
    }
    try {
      const send = opts.send ?? postToSlack;
      await metrics.track("slack", () => send(opts.slackWebhookUrl!, buildDigest(issues, opts.intervalHours)));
      await digests.recordDigest("sent", issues.length);
      metrics.digests.inc({ status: "sent" });
      log.info({ issues: issues.length }, "digest sent");
      return "sent";
    } catch (err) {
      await digests.recordDigest("error", issues.length, (err as Error).message);
      metrics.digests.inc({ status: "error" });
      log.warn({ err: (err as Error).message }, "digest failed");
      return "error";
    }
  } finally {
    await release();
  }
}
