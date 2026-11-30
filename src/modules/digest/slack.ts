import type { RankedIssue } from "../issues/repository.js";

/** Slack mrkdwn escaping: neutralises <!channel>, <@user> and <url|text> injection from error text. */
export const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function buildDigest(issues: RankedIssue[], windowHours: number) {
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: `Top frontend errors, last ${windowHours}h` } },
    { type: "context", elements: [{ type: "mrkdwn", text: "Ranked by users affected, then events. Duplicates are grouped." }] },
  ];
  issues.forEach((i, n) => {
    const link = i.sample.sentryUrl?.startsWith("https://") ? ` · <${encodeURI(i.sample.sentryUrl)}|Sentry>` : "";
    const lines = [
      `*${n + 1}. ${escapeSlack(clip(i.title, 200))}*`,
      `${i.usersAffected} users · ${i.events} events${i.isNew ? " · *new*" : ""} · ${escapeSlack(i.project)}${link}`,
    ];
    if (i.frames[0]) lines.push(`\`${escapeSlack(clip(i.frames[0], 120))}\``);
    if (i.hint) lines.push(`>${escapeSlack(clip(i.hint, 1200)).replace(/\n/g, "\n>")}`);
    blocks.push({ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: clip(lines.join("\n"), 2900) } });
  });
  return { text: `Top ${issues.length} frontend errors in the last ${windowHours}h`, blocks };
}

export async function postToSlack(webhookUrl: string, payload: unknown, timeoutMs = 10_000): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Slack responded ${res.status}`);
}
