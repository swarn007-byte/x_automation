CREATE EXTENSION IF NOT EXISTS vector;
  CREATE TABLE IF NOT EXISTS agev0_sources (
    account_id text NOT NULL,
    id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('post', 'document')),
    label text NOT NULL,
    link text,
    post_scope text,
    revision text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, id)
  );
  CREATE TABLE IF NOT EXISTS agev0_chunks (
    account_id text NOT NULL,
    source_id text NOT NULL,
    position integer NOT NULL,
    excerpt text NOT NULL,
    location text,
    terms tsvector NOT NULL,
    embedding vector(384),
    PRIMARY KEY (account_id, source_id, position),
    FOREIGN KEY (account_id, source_id) REFERENCES agev0_sources ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS agev0_terms_idx ON agev0_chunks USING gin (terms);
  CREATE TABLE IF NOT EXISTS agev0_profile_cursors (
    account_id text NOT NULL,
    provider text NOT NULL,
    since_id numeric(20,0) NOT NULL,
    PRIMARY KEY (account_id, provider)
  );
  CREATE TABLE IF NOT EXISTS agev0_profile_checkpoints (
    account_id text PRIMARY KEY,
    started_at timestamptz NOT NULL,
    since_id numeric(20,0)
  );
  CREATE TABLE IF NOT EXISTS agev0_public_inbox (
    account_id text NOT NULL,
    thread_id text NOT NULL,
    updated_at timestamptz NOT NULL,
    thread jsonb NOT NULL,
    PRIMARY KEY (account_id, thread_id)
  );
  CREATE INDEX IF NOT EXISTS agev0_public_inbox_recent_idx ON agev0_public_inbox(account_id, updated_at DESC);
