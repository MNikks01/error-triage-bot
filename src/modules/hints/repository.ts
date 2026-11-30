import type pg from "pg";
import type { NormalizedEvent } from "../ingest/normalize.js";

export interface HintJob {
  id: string;
  errorType: string;
  message: string;
  frames: string[];
  sample: NormalizedEvent["sample"];
  attempts: number;
}

interface HintRow {
  id: string;
  error_type: string;
  message: string;
  frames: string[];
  sample: NormalizedEvent["sample"];
  hint_attempts: number;
}

/** Postgres-backed hint queue (FOR UPDATE SKIP LOCKED). */
export class HintRepository {
  constructor(readonly pool: pg.Pool) {}

  /** Claims up to `limit` issues needing a hint; a run stuck for 10 minutes is reclaimed. */
  async claimHintJobs(limit: number): Promise<HintJob[]> {
    const { rows } = await this.pool.query<HintRow>(
      `UPDATE issues SET hint_status = 'running', hint_started_at = now(), hint_attempts = hint_attempts + 1
       WHERE id IN (
         SELECT id FROM issues
         WHERE hint_status = 'pending' OR (hint_status = 'running' AND hint_started_at < now() - interval '10 minutes')
         ORDER BY first_seen LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id, error_type, message, frames, sample, hint_attempts`,
      [limit],
    );
    return rows.map((r) => ({
      id: r.id,
      errorType: r.error_type,
      message: r.message,
      frames: r.frames,
      sample: r.sample,
      attempts: r.hint_attempts,
    }));
  }

  async finishHint(id: string, result: { status: "done" | "refused" | "failed" | "pending"; hint?: string }) {
    await this.pool.query("UPDATE issues SET hint_status = $2, hint = COALESCE($3, hint) WHERE id = $1", [
      id,
      result.status,
      result.hint ?? null,
    ]);
  }
}
