# Error Triage Bot

Takes Sentry error events, groups duplicates, ranks the groups by how many users they hit, adds an LLM fix hint to each new group, and posts a daily Slack digest of the top ones.

## Features

- **Sentry webhook** at `POST /webhooks/sentry` for the `error` and `event_alert` resources of a Sentry internal integration. Each request's `sentry-hook-signature` is checked as an HMAC of the raw body.
- **Clustering** in three steps:
  1. **Fingerprint:** a hash of error type, masked message and top three in-app frames. Hashed bundle names, URLs, numbers, IDs, emails and IPs are normalised out first.
  2. **Embedding merge:** if the fingerprint is new, the event joins the nearest issue of the same type, by pgvector cosine distance, within `CLUSTER_DISTANCE` (default 0.2). This catches the same bug with a different property name or minified function.
  3. **New issue:** if neither step matches, the event starts a new issue.
- **Impact ranking:** issues are ranked by distinct users affected in the window, then by event count. A redelivered event is counted once.
- **Fix hints:** a worker asks Claude for a short cause and fix for each new issue. It retries a failed request up to 3 times and records refusals. Hints are on when `ANTHROPIC_API_KEY` is set.
- **Slack digest:** the top N issues, with users, events, the top frame, the hint and a Sentry link, posted every `DIGEST_INTERVAL_HOURS` or on demand.

| Endpoint                                                   | Auth             | Purpose                                                                       |
| ---------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------- |
| `POST /webhooks/sentry`                                    | Sentry signature | Ingest an event                                                               |
| `GET /v1/issues?windowHours=24&limit=20&offset=0&project=` | Bearer key       | Ranked issues, paginated                                                      |
| `GET /v1/issues/:id`                                       | Bearer key       | One issue with its hint                                                       |
| `POST /v1/digest`                                          | Bearer key       | Send the Slack digest now                                                     |
| `GET /healthz`, `/readyz`, `/metrics`                      | no               | Liveness, DB readiness, Prometheus (worker: `:9091/healthz`, `:9091/metrics`) |

## Run

```bash
cp .env.example .env          # set POSTGRES_PASSWORD, SENTRY_CLIENT_SECRET, USER_HASH_SALT; optionally SLACK_WEBHOOK_URL, ANTHROPIC_API_KEY
docker compose up -d --build  # postgres (pgvector), api on :3000, worker
docker compose exec api node dist/keys.js my-team   # prints an API key once
curl -H "authorization: Bearer etb_..." localhost:3000/v1/issues
```

In Sentry, create an internal integration (Settings > Developer Settings) with the webhook URL `https://<host>/webhooks/sentry` and either the Errors webhook enabled or an alert rule action that sends to the integration. Put the integration's client secret in `SENTRY_CLIENT_SECRET`.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install && pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # needs pgvector; integration tests skip without it
k6 run -e API_KEY=etb_... -e SENTRY_CLIENT_SECRET=... load/k6.js           # raise RATE_LIMIT_PER_MINUTE and WEBHOOK_RATE_LIMIT_PER_MINUTE for one load-test IP
```

## Tech

TypeScript (ESM, strict), Express 5 with helmet, express-rate-limit and pino-http, Postgres 17 with pgvector (HNSW index), the Anthropic TypeScript SDK, zod, prom-client, Vitest + supertest, k6. The API and the worker share one image. The worker takes hint jobs from Postgres with `FOR UPDATE SKIP LOCKED` and guards the digest with an advisory lock, so replicas are safe.

```
src/modules/ingest/   webhook route → ingest service; Sentry signature check, masking, fingerprinting, local embedder
src/modules/issues/   ranking routes and the pgvector repository (ingest, ranking)
src/modules/hints/    HintProvider (Claude), Postgres hint queue and the hint job
src/modules/digest/   digest service, Slack blocks and delivery, digest history
src/modules/auth/     hashed API keys
src/modules/health/   /healthz, /readyz, /metrics
src/lib/              Express setup, pool, migrations, lifecycle, metrics, error tracking
src/app.ts, worker.ts composition roots; runtime.ts shared wiring; config.ts is the only reader of process.env
ops/prometheus/       scrape config (API + worker), p95/p99 recording rules, alerts
scripts/              smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`. ESLint runs with typescript-eslint's type-checked rules, including no floating promises. Every SQL query has a typed row shape, and zod validates env, webhooks and API inputs.

**Operations:**

- **Database pool:** bounded with connect, idle and per-statement timeouts.
- **API shutdown:** SIGTERM first fails readiness and drains in-flight requests, then closes keep-alive sockets and the pool, under a hard deadline (30 s by default).
- **Worker shutdown:** the worker finishes the hint call it is running before it exits. A hint job left unfinished is reclaimed after 10 minutes.
- **Crashes and timeouts:** unhandled errors take the same shutdown path and exit 1. HTTP servers have request, header and keep-alive timeouts, and Claude calls time out after 60 s.
- **Image and code scanning:** CI scans every image with Trivy and fails on fixable HIGH or CRITICAL CVEs. CodeQL runs on pushes, pull requests and weekly. Runtime images drop npm and corepack, and the Node base image is pinned by digest.
- **Updates:** Dependabot covers npm packages, Actions and the base image.

**Reliability:**

- **Idempotent ingest:** the Sentry event id is the primary key of `issue_events`, so a redelivered or retried webhook is counted once. A concurrent redelivery resolves to `duplicate`. There's no client-facing create endpoint, so `Idempotency-Key` isn't needed.
- **Bounded retries:** Claude calls retry twice in the SDK, with a 60 s timeout. A failed hint job is retried at most 3 times, and a stuck one is reclaimed after 10 minutes.
- **Pagination:** issue lists page with `limit` (max 100) and `offset`.
- **Database pool:** the API keeps up to 10 connections and the worker up to 5. Keep (API replicas × 10 + workers × 5) below Postgres `max_connections`.

**Monitoring and error tracking:**

- **Metrics:** per-route latency, `dependency_up` and latency for Postgres, Anthropic and Slack, ingest outcomes, hint and digest counters, and the worker's last tick.
- **Prometheus:** `ops/prometheus` records p95 and p99 per route. It alerts on the API or worker being down, 5xx rate above 2%, p99 above 1 s, a failing dependency, a stalled worker, and a failed digest. Start it with `docker compose --profile monitoring up` (port 9090). Rules are validated with `promtool` in CI.
- **Error tracking:** set `SENTRY_DSN` to report this service's own 5xx errors and crashes.
- **What to watch in production:** `ApiDown`, because Sentry webhooks are lost while the API is down. Also watch `events_ingested_total` by outcome and `dependency_up{dependency="anthropic"}`.

**Backups, staging and rollback:**

- **Backups:** `scripts/backup.sh` and `scripts/restore.sh` wrap `pg_dump` and `pg_restore`, including the pgvector columns. `scripts/backup-restore-test.sh` restores into a scratch database and compares row counts per table. CI runs it.
- **Staging smoke test:** `scripts/smoke.sh <base-url> <api-key> <sentry-secret>` sends a signed webhook and checks that its redelivery is deduplicated. It also checks that a bad signature is rejected and that the issue appears in the ranking. CI runs it against the Compose stack.
- **Rollback:** CI tags images with the git SHA, so you can redeploy the previous SHA to roll back. Migrations are additive only, so the previous image keeps working.

Security and privacy:

- **Webhook check:** each webhook is HMAC-verified against the raw bytes with a constant-time comparison.
- **What is stored:** only type, masked message, frames, URL without its query string, browser, release and environment. Request bodies, headers, cookies, breadcrumbs and user fields are dropped, and users are kept only as a salted SHA-256.
- **LLM input:** the model sees only the masked report, wrapped as untrusted data.
- **Slack output:** error text and hints are Slack-escaped, so an error message cannot ping `@channel` or inject links. The Slack URL must be `https://hooks.slack.com/`.
- **Access control:** API keys are stored hashed. There are per-IP rate limits, with a separate limit for webhooks, and a 1 MB body limit.
- **Hardening:** helmet headers, and CORS limited to `CORS_ORIGINS` (none by default). Authorization, cookie and signature headers are redacted from logs. One error handler returns safe 4xx messages and hides 5xx details.
- **Runtime:** containers run non-root on a read-only filesystem.
- **CI:** runs `pnpm audit`, a circular-dependency check, lint, typecheck, build, tests against pgvector, rule validation, an end-to-end stack check and an SHA-tagged Docker build. The end-to-end check covers the smoke test, backup and restore, and a graceful stop that must exit 0.

**Measured** on an M-series laptop with the API on the host and Postgres in Docker. The load was 100 signed webhooks/s (6 errors from 5 call sites by 500 users) plus 10 users polling the ranking, for 40 s. That gave 0 errors, with a 95th-percentile latency of 9 ms for webhooks and 21 ms for rankings. The 4,791 events grouped into exactly 6 issues. The same test through Docker Desktop's port forwarding on macOS showed 0.5–5 s tails that were absent on the host, so measure on Linux before sizing.

## Tradeoffs

- **The embedding is lexical, not semantic.** Signed feature hashing runs locally, which means no vendor, no cost and no data leaving the process, and it is good at "same error, different identifier". It will not group errors that mean the same thing in different words. A semantic model can replace it behind `Embedder`, but the vector size is fixed at 256 in the migration.
- **Grouping only merges.** A wrongly merged issue isn't split later. Tune `CLUSTER_DISTANCE`; there is no manual merge or split yet.
- **Hint model:** hints use `claude-opus-5-5` at low effort, with server-side refusal fallbacks enabled. Set `HINT_MODEL` for a cheaper model. Only new issues get a hint, once.
- **The live Claude call was not run here** because no API key was available. It is covered by unit tests against a mocked SDK client.
- **No Redis/BullMQ.** The Postgres queue is enough at one hint per new issue.
- **No UI.** Slack is the interface for the MVP.
- **Single tenant:** one Sentry secret and one Slack channel per deployment, while issues are still separated by Sentry project.
- **No retention job yet** for `issue_events`.
- **In-memory rate limits** apply per instance.
