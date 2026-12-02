import { createHmac } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { DigestRepository } from "../../src/modules/digest/repository.js";
import { runDigest } from "../../src/modules/digest/service.js";
import type { HintProvider } from "../../src/modules/hints/provider.js";
import { runHintJobs } from "../../src/modules/hints/jobs.js";
import { HintRepository } from "../../src/modules/hints/repository.js";
import { HashingEmbedder } from "../../src/modules/ingest/embed.js";
import { IssueRepository } from "../../src/modules/issues/repository.js";
import { inject } from "../inject.js";
import { eventId, sentryPayload } from "../helpers.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `etb_test_${process.pid}_${Date.now()}`;
const SECRET = "sentry-secret-0123456789";
const config: AppDeps["config"] = {
  LOG_LEVEL: "silent",
  RATE_LIMIT_PER_MINUTE: 1000,
  WEBHOOK_RATE_LIMIT_PER_MINUTE: 1000,
  TRUST_PROXY: false,
  SENTRY_CLIENT_SECRET: "sentry-secret-0123456789",
  USER_HASH_SALT: "salt-0123456789abcdef",
  CLUSTER_DISTANCE: 0.2,
  CORS_ORIGINS: [],
};
const silent = { info() {}, warn() {} };

describe.skipIf(!adminUrl)("ingest, clustering, ranking, hints and digest (Postgres + pgvector)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let digestStores: { digests: DigestRepository; issues: IssueRepository };
  let app: ReturnType<typeof buildApp>;
  let key: string;
  const sent: unknown[] = [];

  const post = (body: object, opts: { resource?: string; secret?: string } = {}) => {
    const raw = JSON.stringify(body);
    return inject(app, {
      method: "POST",
      url: "/webhooks/sentry",
      headers: {
        "content-type": "application/json",
        "sentry-hook-resource": opts.resource ?? "error",
        "sentry-hook-signature": createHmac("sha256", opts.secret ?? SECRET)
          .update(raw)
          .digest("hex"),
      },
      payload: raw,
    });
  };
  const ingest = async (o: Parameters<typeof sentryPayload>[0] = {}) => (await post(sentryPayload({ eventId: eventId(), ...o }))).json();
  const auth = () => ({ authorization: `Bearer ${key}` });
  const digest = (force = false) =>
    runDigest(digestStores, createMetrics(), silent, {
      slackWebhookUrl: "https://hooks.slack.com/services/T/B/x",
      intervalHours: 24,
      topN: 10,
      force,
      send: async (_u, p) => void sent.push(p),
    });

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    expect(await migrate(pool)).toEqual(["001_init.sql"]);
    digestStores = { digests: new DigestRepository(pool), issues: new IssueRepository(pool) };
    key = await new ApiKeyRepository(pool).create("test");
    app = buildApp({
      config,
      pool,
      embedder: new HashingEmbedder(),
      hintsEnabled: true,
      triggerDigest: () => digest(true),
    });
  });

  afterAll(async () => {
    await pool?.end();
    // pool.end() can resolve before the last backend disconnects; dropping WITH (FORCE) then kills it and raises an unhandled client error.
    if (admin) {
      const db = admin;
      const connected = async () =>
        (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [dbName])).rows[0]?.n;
      await vi.waitFor(async () => expect(await connected()).toBe(0));
    }
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("fails readiness once shutdown starts so traffic drains", async () => {
    let stopping = false;
    const draining = buildApp({
      config,
      pool,
      embedder: new HashingEmbedder(),
      hintsEnabled: false,
      triggerDigest: () => Promise.resolve("disabled" as const),
      isShuttingDown: () => stopping,
    });
    expect((await inject(draining, "/readyz")).statusCode).toBe(200);
    stopping = true;
    expect((await inject(draining, "/readyz")).json()).toEqual({ status: "shutting_down" });
  });

  it("reports health, readiness and metrics", async () => {
    expect((await inject(app, "/healthz")).statusCode).toBe(200);
    expect((await inject(app, "/readyz")).json()).toEqual({ status: "ready" });
    expect((await inject(app, "/metrics")).body).toContain("events_ingested_total");
  });

  it("rejects unsigned or mis-signed webhooks and ignores other resources", async () => {
    const body = sentryPayload({ eventId: eventId() });
    expect(
      (await inject(app, { method: "POST", url: "/webhooks/sentry", headers: { "sentry-hook-resource": "error" }, payload: body }))
        .statusCode,
    ).toBe(401);
    expect((await post(body, { secret: "wrong-secret-0123456789" })).statusCode).toBe(401);
    expect((await post({ action: "created", data: { installation: {} } }, { resource: "installation" })).json()).toEqual({
      status: "ignored",
    });
    expect((await post({ action: "created", data: {} })).statusCode).toBe(400);
  });

  it("groups repeats by fingerprint, merges near-duplicates by embedding and keeps different errors apart", async () => {
    const first = await ingest({ userId: "u1" });
    expect(first.status).toBe("created");
    expect(
      await ingest({ userId: "u2", value: "Cannot read properties of undefined (reading 'id') for user x@y.io at order 555" }),
    ).toEqual({ status: "joined", issueId: first.issueId });
    expect(await ingest({ userId: "u3", fn: "t" })).toEqual({ status: "merged", issueId: first.issueId }); // minified function name
    expect((await ingest({ userId: "u3", fn: "t" })).status).toBe("joined"); // alias recorded, no vector search
    const other = await ingest({ userId: "u1", value: "x.map is not a function" });
    expect(other.status).toBe("created");
    expect(other.issueId).not.toBe(first.issueId);
  });

  it("counts a redelivered event once, even when deliveries race", async () => {
    const body = sentryPayload({ eventId: eventId(), userId: "u9", value: "ResizeObserver loop limit exceeded", type: "Error" });
    const results = await Promise.all([post(body), post(body), post(body)]);
    const statuses = results.map((r) => r.json().status).sort();
    expect(statuses).toEqual(["created", "duplicate", "duplicate"]);
  });

  it("puts near-duplicates first seen at the same moment into one issue", async () => {
    const value = "Cannot read properties of null (reading 'style')";
    const results = await Promise.all(["a", "b", "c", "d"].map((fn) => ingest({ type: "RaceError", value, fn, userId: "r1" })));
    expect(new Set(results.map((r) => r.issueId)).size).toBe(1);
    expect(results.map((r) => r.status).sort()).toEqual(["created", "merged", "merged", "merged"]);
    await pool.query("DELETE FROM issues WHERE error_type = 'RaceError'"); // keep later ranking assertions simple
  });

  it("ranks issues by users affected, behind an API key", async () => {
    expect((await inject(app, "/v1/issues")).statusCode).toBe(401);
    const { issues } = (await inject(app, { url: "/v1/issues", headers: auth() })).json();
    expect(issues.map((i: { usersAffected: number }) => i.usersAffected)).toEqual([3, 1, 1]);
    expect(issues[0]).toMatchObject({
      events: 4,
      isNew: true,
      hintStatus: "pending",
      frames: ["static/js/main.chunk.js:renderCart", "static/js/main.chunk.js:CheckoutPage"],
    });
    expect(JSON.stringify(issues)).not.toMatch(/jane\.doe|203\.0\.113\.7|secret123/);
    const detail = await inject(app, { url: `/v1/issues/${issues[0].id}`, headers: auth() });
    expect(detail.json().title).toMatch(/^TypeError: Cannot read properties/);
    expect((await inject(app, { url: "/v1/issues/not-a-uuid", headers: auth() })).statusCode).toBe(404);
  });

  it("generates hints once per issue and gives up after three failed attempts", async () => {
    let calls = 0;
    const flaky: HintProvider = {
      async suggest(job) {
        calls++;
        if (job.message.includes("ResizeObserver")) throw new Error("upstream 529");
        return { status: "done", hint: `Fix for ${job.errorType}` };
      },
    };
    for (let i = 0; i < 4; i++) await runHintJobs(new HintRepository(pool), flaky, createMetrics(), silent);
    expect(calls).toBe(5); // two issues once, the failing one three times
    const { rows } = await pool.query("SELECT hint_status, count(*)::int AS n FROM issues GROUP BY 1 ORDER BY 1");
    expect(rows).toEqual([
      { hint_status: "done", n: 2 },
      { hint_status: "failed", n: 1 },
    ]);
  });

  it("posts one digest per interval, ranked, with hints", async () => {
    expect(await digest()).toBe("sent");
    expect(await digest()).toBe("skipped");
    expect((await inject(app, { method: "POST", url: "/v1/digest", headers: auth() })).json()).toEqual({ status: "sent" });
    const text = JSON.stringify(sent[0]);
    expect(text).toContain("3 users · 4 events");
    expect(text).toContain("Fix for TypeError");
    expect(text.indexOf("Cannot read properties")).toBeLessThan(text.indexOf("x.map"));
  });

  it("paginates ranked issues", async () => {
    const all = (await inject(app, { url: "/v1/issues?limit=100", headers: auth() })).json().issues;
    const page = (await inject(app, { url: "/v1/issues?limit=1&offset=1", headers: auth() })).json();
    expect(page).toMatchObject({ limit: 1, offset: 1 });
    expect(page.issues.map((i: { id: string }) => i.id)).toEqual([all[1].id]);
  });

  it("records Slack and Postgres as dependencies", async () => {
    const metrics = createMetrics();
    await runDigest(digestStores, metrics, silent, {
      slackWebhookUrl: "https://hooks.slack.com/services/T/B/x",
      intervalHours: 24,
      topN: 10,
      force: true,
      send: () => Promise.reject(new Error("slack 500")),
    });
    expect(await metrics.registry.metrics()).toMatch(/dependency_up\{dependency="slack"\} 0/);
  });

  it("reports not ready when the database is unreachable", async () => {
    const deadPool = new pg.Pool({ connectionString: "postgres://x:y@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
    const down = buildApp({
      config,
      pool: deadPool,
      embedder: new HashingEmbedder(),
      hintsEnabled: false,
      triggerDigest: () => Promise.resolve("disabled" as const),
    });
    expect((await inject(down, "/readyz")).statusCode).toBe(503);
    await deadPool.end();
  });

  it("allows CORS only for configured origins", async () => {
    const corsApp = buildApp({
      config: { ...config, CORS_ORIGINS: ["https://triage.example"] },
      pool,
      embedder: new HashingEmbedder(),
      hintsEnabled: false,
      triggerDigest: () => Promise.resolve("disabled" as const),
    });
    expect(
      (await inject(corsApp, { url: "/healthz", headers: { origin: "https://triage.example" } })).headers["access-control-allow-origin"],
    ).toBe("https://triage.example");
    expect(
      (await inject(corsApp, { url: "/healthz", headers: { origin: "https://evil.example" } })).headers["access-control-allow-origin"],
    ).toBeUndefined();
  });
});
