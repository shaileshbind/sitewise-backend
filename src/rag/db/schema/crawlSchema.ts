/**
 * Phase 4 schema: content sources, documents, crawl jobs and the crawl URL frontier.
 *
 * Composite foreign keys (project_id, parent_id) make it impossible for a row to point at another project's parent:
 * the database rejects it even if application code is wrong. Every table gets forced row-level security with the
 * same tenant policy as the core tables.
 *
 * The script runs as one implicit transaction (a single multi-statement query), so the transaction-local
 * app.scope set at the top lets the backfill below see and write existing clients' rows.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const CRAWL_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

CREATE TABLE rag_content_sources (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id          uuid NOT NULL DEFAULT gen_random_uuid(),
  project_id         uuid NOT NULL REFERENCES rag_clients (project_id),
  kind               text NOT NULL CHECK (kind IN ('website', 'payload_remote')),
  config             jsonb NOT NULL DEFAULT '{}',
  token_enc          bytea,
  token_kv           smallint,
  webhook_secret_enc bytea,
  webhook_secret_kv  smallint,
  enabled            boolean NOT NULL DEFAULT true,
  last_synced_at     timestamptz,
  sync_cursor        jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_content_sources_public_id_key UNIQUE (public_id),
  CONSTRAINT rag_content_sources_project_id_key UNIQUE (project_id, id),
  CONSTRAINT rag_content_sources_token_pair CHECK ((token_enc IS NULL) = (token_kv IS NULL)),
  CONSTRAINT rag_content_sources_webhook_pair CHECK ((webhook_secret_enc IS NULL) = (webhook_secret_kv IS NULL))
);
-- Each client has exactly one website source (its one primary URL).
CREATE UNIQUE INDEX rag_content_sources_one_website ON rag_content_sources (project_id) WHERE kind = 'website';

CREATE TABLE rag_crawl_jobs (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id            uuid NOT NULL REFERENCES rag_clients (project_id),
  kind                  text NOT NULL CHECK (kind IN ('initial', 'full', 'incremental', 'scheduled')),
  state                 text NOT NULL DEFAULT 'queued'
                        CHECK (state IN ('queued', 'running', 'paused', 'cancelled', 'completed', 'failed')),
  -- Transactional outbox: set when the worker must (re)enqueue work for this job; cleared when it has.
  dispatch_requested_at timestamptz DEFAULT now(),
  seed_url              text NOT NULL,
  max_pages             integer NOT NULL CHECK (max_pages > 0),
  max_depth             integer NOT NULL CHECK (max_depth >= 0),
  robots_txt            text CHECK (length(robots_txt) <= 512000),
  robots_status         smallint,
  crawl_delay_ms        integer NOT NULL DEFAULT 0,
  -- True when the page cap cut discovery short: pages not seen may still exist, so they are not tombstoned.
  frontier_truncated    boolean NOT NULL DEFAULT false,
  total                 integer NOT NULL DEFAULT 0,
  processed             integer NOT NULL DEFAULT 0,
  unchanged             integer NOT NULL DEFAULT 0,
  failed                integer NOT NULL DEFAULT 0,
  skipped               integer NOT NULL DEFAULT 0,
  started_at            timestamptz,
  finished_at           timestamptz,
  error                 text CHECK (length(error) <= 1000),
  created_by            text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_crawl_jobs_project_id_key UNIQUE (project_id, id)
);
-- At most one unfinished crawl per client.
CREATE UNIQUE INDEX rag_crawl_jobs_one_active ON rag_crawl_jobs (project_id) WHERE state IN ('queued', 'running', 'paused');
CREATE INDEX rag_crawl_jobs_project_idx ON rag_crawl_jobs (project_id, created_at DESC);
CREATE INDEX rag_crawl_jobs_dispatch_idx ON rag_crawl_jobs (dispatch_requested_at) WHERE dispatch_requested_at IS NOT NULL;
CREATE INDEX rag_crawl_jobs_state_idx ON rag_crawl_jobs (state);

CREATE TABLE rag_documents (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id         uuid NOT NULL REFERENCES rag_clients (project_id),
  source_id          bigint NOT NULL,
  source_type        text NOT NULL CHECK (source_type IN ('website', 'payload')),
  source_collection  text,
  source_record_id   text,
  source_url         text NOT NULL CHECK (length(source_url) <= 2048),
  normalized_url     text NOT NULL CHECK (length(normalized_url) <= 2048),
  title              text CHECK (length(title) <= 1000),
  language           text CHECK (length(language) <= 35),
  -- Cleaned, structured text (headings, lists, tables kept). Chunked and embedded in Phase 6.
  body               text NOT NULL CHECK (length(body) <= 1000000),
  metadata           jsonb NOT NULL DEFAULT '{}',
  content_hash       bytea NOT NULL CHECK (length(content_hash) = 32),
  http_etag          text CHECK (length(http_etag) <= 512),
  http_last_modified text CHECK (length(http_last_modified) <= 128),
  status             text NOT NULL CHECK (status IN ('pending', 'indexed', 'superseded', 'tombstoned', 'failed')),
  superseded_by      bigint,
  miss_count         smallint NOT NULL DEFAULT 0,
  tombstoned_at      timestamptz,
  last_seen_crawl_id bigint,
  last_fetched_at    timestamptz,
  last_indexed_at    timestamptz,
  error              text CHECK (length(error) <= 1000),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_documents_project_id_key UNIQUE (project_id, id),
  CONSTRAINT rag_documents_source_fk FOREIGN KEY (project_id, source_id) REFERENCES rag_content_sources (project_id, id),
  CONSTRAINT rag_documents_superseded_fk FOREIGN KEY (project_id, superseded_by) REFERENCES rag_documents (project_id, id),
  CONSTRAINT rag_documents_tombstone_state CHECK ((status = 'tombstoned') = (tombstoned_at IS NOT NULL))
);
CREATE UNIQUE INDEX rag_documents_website_url_key ON rag_documents (project_id, normalized_url) WHERE source_type = 'website';
CREATE UNIQUE INDEX rag_documents_cms_record_key ON rag_documents (project_id, source_collection, source_record_id) WHERE source_type = 'payload';
CREATE INDEX rag_documents_status_idx ON rag_documents (project_id, status);
CREATE INDEX rag_documents_source_idx ON rag_documents (project_id, source_id);
CREATE INDEX rag_documents_superseded_idx ON rag_documents (project_id, superseded_by) WHERE superseded_by IS NOT NULL;

CREATE TABLE rag_crawl_urls (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      uuid NOT NULL,
  crawl_job_id    bigint NOT NULL,
  url             text NOT NULL CHECK (length(url) <= 2048),
  depth           smallint NOT NULL CHECK (depth >= 0),
  discovered_from text NOT NULL CHECK (discovered_from IN ('seed', 'sitemap', 'link')),
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'fetching', 'done', 'unchanged', 'skipped', 'failed', 'blocked', 'gone')),
  http_status     smallint,
  sitemap_lastmod timestamptz,
  final_url       text CHECK (length(final_url) <= 2048),
  document_id     bigint,
  attempts        smallint NOT NULL DEFAULT 0,
  error           text CHECK (length(error) <= 500),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_crawl_urls_job_url_key UNIQUE (project_id, crawl_job_id, url),
  CONSTRAINT rag_crawl_urls_job_fk FOREIGN KEY (project_id, crawl_job_id) REFERENCES rag_crawl_jobs (project_id, id) ON DELETE CASCADE,
  CONSTRAINT rag_crawl_urls_document_fk FOREIGN KEY (project_id, document_id) REFERENCES rag_documents (project_id, id) ON DELETE SET NULL (document_id)
);
CREATE INDEX rag_crawl_urls_status_idx ON rag_crawl_urls (project_id, crawl_job_id, status);
CREATE INDEX rag_crawl_urls_document_idx ON rag_crawl_urls (project_id, document_id) WHERE document_id IS NOT NULL;

${tenantPolicy('rag_content_sources')}
${tenantPolicy('rag_crawl_jobs')}
${tenantPolicy('rag_documents')}
${tenantPolicy('rag_crawl_urls')}

-- Every existing client gets its website source.
INSERT INTO rag_content_sources (project_id, kind) SELECT project_id, 'website' FROM rag_clients;
`

export const CRAWL_DOWN = /* sql */ `
DROP TABLE IF EXISTS rag_crawl_urls;
DROP TABLE IF EXISTS rag_documents;
DROP TABLE IF EXISTS rag_crawl_jobs;
DROP TABLE IF EXISTS rag_content_sources;
`
