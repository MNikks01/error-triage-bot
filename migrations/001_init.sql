CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

CREATE TABLE issues (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project          text NOT NULL,
  title            text NOT NULL,
  error_type       text NOT NULL,
  message          text NOT NULL,
  frames           jsonb NOT NULL,
  embedding        vector(256) NOT NULL,
  first_seen       timestamptz NOT NULL DEFAULT now(),
  last_seen        timestamptz NOT NULL DEFAULT now(),
  event_count      bigint NOT NULL DEFAULT 0,
  sample           jsonb NOT NULL,
  hint             text,
  hint_status      text NOT NULL CHECK (hint_status IN ('disabled', 'pending', 'running', 'done', 'failed', 'refused')),
  hint_attempts    int NOT NULL DEFAULT 0,
  hint_started_at  timestamptz
);
CREATE INDEX issues_embedding_idx ON issues USING hnsw (embedding vector_cosine_ops);
CREATE INDEX issues_project_idx ON issues (project, last_seen DESC);
CREATE INDEX issues_hint_queue_idx ON issues (first_seen) WHERE hint_status IN ('pending', 'running');

-- Every fingerprint seen maps to one issue; embedding merges add aliases, so repeats skip the vector search.
CREATE TABLE issue_fingerprints (
  project      text NOT NULL,
  fingerprint  char(64) NOT NULL,
  issue_id     uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  PRIMARY KEY (project, fingerprint)
);

-- event_id is the primary key so a redelivered webhook is counted once.
CREATE TABLE issue_events (
  event_id     char(32) PRIMARY KEY,
  issue_id     uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  user_hash    char(64),
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issue_events_issue_time_idx ON issue_events (issue_id, received_at DESC);
CREATE INDEX issue_events_time_idx ON issue_events (received_at);

CREATE TABLE digests (
  id           bigserial PRIMARY KEY,
  sent_at      timestamptz NOT NULL DEFAULT now(),
  issue_count  int NOT NULL,
  status       text NOT NULL CHECK (status IN ('sent', 'error', 'empty')),
  error        text
);
