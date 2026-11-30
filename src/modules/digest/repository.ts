import type pg from "pg";

/** Digest history and the advisory lock that keeps replicas from double-posting. */
export class DigestRepository {
  constructor(readonly pool: pg.Pool) {}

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
