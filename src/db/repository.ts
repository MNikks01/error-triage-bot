import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { NormalizedEvent } from "../domain/normalize.js";

export const hashKey = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const generateKey = () => `etb_${randomBytes(32).toString("base64url")}`;

export type IngestResult = { status: "duplicate" } | { status: "joined" | "merged" | "created"; issueId: string };

export interface RankedIssue {
  id: string;
  project: string;
  title: string;
  usersAffected: number;
  events: number;
  totalEvents: number;
  firstSeen: string;
  lastSeen: string;
  isNew: boolean;
  hint: string | null;
  hintStatus: string;
  sample: NormalizedEvent["sample"];
  frames: string[];
}

export interface HintJob {
  id: string;
  errorType: string;
  message: string;
  frames: string[];
  sample: NormalizedEvent["sample"];
  attempts: number;
}

/** Storage port for the HTTP layer and worker; Postgres + pgvector is the only adapter. */
export interface Repository {
  ping(): Promise<void>;
  findActiveKeyId(rawKey: string): Promise<number | undefined>;
  ingest(e: NormalizedEvent, embedding: number[], opts: { maxDistance: number; hintsEnabled: boolean }): Promise<IngestResult>;
  rankIssues(opts: { windowHours: number; limit: number; project?: string }): Promise<RankedIssue[]>;
  getIssue(id: string): Promise<RankedIssue | undefined>;
}

/** Row shapes as node-postgres returns them: bigint counts as string, timestamptz as Date, jsonb parsed. */
interface IssueRow {
  id: string;
  project: string;
  title: string;
  event_count: string;
  first_seen: Date;
  last_seen: Date;
  hint: string | null;
  hint_status: string;
  sample: NormalizedEvent["sample"];
  frames: string[];
  events: string;
  users: string;
}
interface HintRow {
  id: string;
  error_type: string;
  message: string;
  frames: string[];
  sample: NormalizedEvent["sample"];
  hint_attempts: number;
}

const vec = (v: number[]) => `[${v.map((x) => x.toFixed(6)).join(",")}]`;

const RANK_SQL = `
  SELECT i.id, i.project, i.title, i.event_count, i.first_seen, i.last_seen, i.hint, i.hint_status, i.sample, i.frames,
         count(e.event_id) AS events, count(DISTINCT e.user_hash) AS users
  FROM issues i JOIN issue_events e ON e.issue_id = i.id AND e.received_at > now() - make_interval(hours => $1)
  WHERE ($3::text IS NULL OR i.project = $3)
  GROUP BY i.id
  ORDER BY users DESC, events DESC, i.last_seen DESC
  LIMIT $2`;

export class PgRepository implements Repository {
  constructor(readonly pool: pg.Pool) {}

  async ping() {
    await this.pool.query("SELECT 1");
  }

  async createKey(name: string) {
    const raw = generateKey();
    await this.pool.query("INSERT INTO api_keys (name, key_hash) VALUES ($1, $2)", [name, hashKey(raw)]);
    return raw;
  }

  async findActiveKeyId(rawKey: string) {
    const { rows } = await this.pool.query<{ id: string }>("SELECT id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL", [
      hashKey(rawKey),
    ]);
    return rows[0] ? Number(rows[0].id) : undefined;
  }

  /**
   * Assigns an event to an issue in one transaction: exact fingerprint first, then the nearest issue by
   * embedding within maxDistance, else a new issue. Only unseen fingerprints take an advisory lock, scoped to
   * project and error type, so two near-duplicates first seen at the same moment still land in one issue.
   * The event_id primary key drops redeliveries.
   */
  async ingest(e: NormalizedEvent, embedding: number[], opts: { maxDistance: number; hintsEnabled: boolean }): Promise<IngestResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if ((await client.query("SELECT 1 FROM issue_events WHERE event_id = $1", [e.eventId])).rowCount) {
        await client.query("ROLLBACK");
        return { status: "duplicate" };
      }

      let status: "joined" | "merged" | "created" = "joined";
      const findAlias = async () =>
        (
          await client.query<{ issue_id: string }>("SELECT issue_id FROM issue_fingerprints WHERE project = $1 AND fingerprint = $2", [
            e.project,
            e.fingerprint,
          ])
        ).rows[0]?.issue_id;
      let issueId = await findAlias();

      if (!issueId) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${e.project}:${e.errorType}`]);
        issueId = await findAlias(); // another transaction may have created it while we waited
      }
      if (!issueId) {
        const near = await client.query<{ id: string; d: number }>(
          "SELECT id, embedding <=> $2::vector AS d FROM issues WHERE project = $1 AND error_type = $3 ORDER BY embedding <=> $2::vector LIMIT 1",
          [e.project, vec(embedding), e.errorType],
        );
        const hit = near.rows[0];
        if (hit && Number(hit.d) <= opts.maxDistance) {
          issueId = hit.id;
          status = "merged";
        } else {
          const created = await client.query<{ id: string }>(
            `INSERT INTO issues (project, title, error_type, message, frames, embedding, sample, hint_status)
             VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8) RETURNING id`,
            [
              e.project,
              e.title,
              e.errorType,
              e.message,
              JSON.stringify(e.frames),
              vec(embedding),
              e.sample,
              opts.hintsEnabled ? "pending" : "disabled",
            ],
          );
          issueId = created.rows[0]!.id;
          status = "created";
        }
        await client.query("INSERT INTO issue_fingerprints (project, fingerprint, issue_id) VALUES ($1, $2, $3)", [
          e.project,
          e.fingerprint,
          issueId,
        ]);
      }

      await client.query("UPDATE issues SET last_seen = now(), event_count = event_count + 1, sample = $2 WHERE id = $1", [
        issueId,
        e.sample,
      ]);
      await client.query("INSERT INTO issue_events (event_id, issue_id, user_hash) VALUES ($1, $2, $3)", [e.eventId, issueId, e.userHash]);
      await client.query("COMMIT");
      return { status, issueId };
    } catch (err) {
      await client.query("ROLLBACK");
      if ((err as { code?: string }).code === "23505") return { status: "duplicate" }; // concurrent redelivery
      throw err;
    } finally {
      client.release();
    }
  }

  private toRanked(r: IssueRow, windowHours: number): RankedIssue {
    return {
      id: r.id,
      project: r.project,
      title: r.title,
      usersAffected: Number(r.users),
      events: Number(r.events),
      totalEvents: Number(r.event_count),
      firstSeen: r.first_seen.toISOString(),
      lastSeen: r.last_seen.toISOString(),
      isNew: Date.now() - r.first_seen.getTime() < windowHours * 3_600_000,
      hint: r.hint,
      hintStatus: r.hint_status,
      sample: r.sample,
      frames: r.frames,
    };
  }

  /** Issues seen in the window, ranked by distinct users affected, then event volume. */
  async rankIssues({ windowHours, limit, project }: { windowHours: number; limit: number; project?: string }) {
    const { rows } = await this.pool.query<IssueRow>(RANK_SQL, [windowHours, limit, project ?? null]);
    return rows.map((r) => this.toRanked(r, windowHours));
  }

  async getIssue(id: string) {
    const { rows } = await this.pool.query<IssueRow>(
      `SELECT i.*, (SELECT count(*) FROM issue_events e WHERE e.issue_id = i.id AND e.received_at > now() - interval '24 hours') AS events,
              (SELECT count(DISTINCT user_hash) FROM issue_events e WHERE e.issue_id = i.id AND e.received_at > now() - interval '24 hours') AS users
       FROM issues i WHERE i.id = $1`,
      [id],
    );
    return rows[0] ? this.toRanked(rows[0], 24) : undefined;
  }

  // ---- worker ----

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

  async tryLock(name: string): Promise<(() => Promise<void>) | null> {
    const client = await this.pool.connect();
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [name]);
    if (!rows[0]?.ok) {
      client.release();
      return null;
    }
    return async () => {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [name]).catch(() => {});
      client.release();
    };
  }

  async lastDigestAt(): Promise<Date | null> {
    const { rows } = await this.pool.query<{ t: Date | null }>("SELECT max(sent_at) AS t FROM digests WHERE status IN ('sent', 'empty')");
    return rows[0]?.t ?? null;
  }

  async recordDigest(status: "sent" | "error" | "empty", issueCount: number, error?: string) {
    await this.pool.query("INSERT INTO digests (status, issue_count, error) VALUES ($1, $2, $3)", [
      status,
      issueCount,
      error?.slice(0, 1000) ?? null,
    ]);
  }
}
