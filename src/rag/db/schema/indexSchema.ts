/**
 * Phase 6 schema: chunks, embedding spaces and vectors, usage metering.
 *
 * - rag_document_chunks: the text units that are embedded and retrieved. A generated tsvector column feeds keyword
 *   search (Phase 7). Composite FK to the document, so a chunk can never point at another project's document.
 * - rag_embedding_spaces: registry of (provider, model, dimensions). Each space has its own vector table, so vectors
 *   from two models are never mixed in one search (ADR-006). Space 1 = Gemini gemini-embedding-001 @ 768.
 * - rag_chunk_vectors_s<N>: one row per chunk per space, HNSW (cosine) index, project filter column, and the model,
 *   dimensions and version stored on every row.
 * - rag_usage_events: per-project metering of embedding and generation calls (quotas and cost, Phase 7/8).
 * - rag_documents.index_claimed_at / index_attempts: the document row is the indexing ledger.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const spaceTableName = (spaceId: number) => `rag_chunk_vectors_s${spaceId}`

/** DDL for one embedding space's vector table. Used by this migration and by any future model-change migration. */
export function spaceTableSql(spaceId: number, dimensions: number): string {
  if (!Number.isInteger(spaceId) || spaceId < 1 || spaceId > 999) throw new Error('invalid space id')
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 2000) throw new Error('HNSW on vector supports up to 2000 dimensions')
  const t = spaceTableName(spaceId)
  return /* sql */ `
CREATE TABLE ${t} (
  chunk_id             bigint PRIMARY KEY,
  project_id           uuid NOT NULL,
  embedding            vector(${dimensions}) NOT NULL,
  embedding_model      text NOT NULL,
  embedding_dimensions integer NOT NULL CHECK (embedding_dimensions = ${dimensions}),
  model_version        text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ${t}_chunk_fk FOREIGN KEY (project_id, chunk_id) REFERENCES rag_document_chunks (project_id, id) ON DELETE CASCADE
);
CREATE INDEX ${t}_hnsw ON ${t} USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX ${t}_project ON ${t} (project_id);
${tenantPolicy(t)}
`
}

export const INDEX_UP = /* sql */ `
ALTER TABLE rag_documents ADD COLUMN index_claimed_at timestamptz, ADD COLUMN index_attempts smallint NOT NULL DEFAULT 0;
CREATE INDEX rag_documents_pending_idx ON rag_documents (index_claimed_at) WHERE status = 'pending';

CREATE TABLE rag_embedding_spaces (
  id            smallint PRIMARY KEY CHECK (id BETWEEN 1 AND 999),
  provider      text NOT NULL,
  model         text NOT NULL,
  dimensions    integer NOT NULL CHECK (dimensions BETWEEN 1 AND 2000),
  model_version text NOT NULL,
  table_name    text NOT NULL UNIQUE CHECK (table_name ~ '^rag_chunk_vectors_s[0-9]{1,3}$'),
  status        text NOT NULL CHECK (status IN ('building', 'active', 'retired')),
  created_at    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO rag_embedding_spaces (id, provider, model, dimensions, model_version, table_name, status)
VALUES (1, 'gemini', 'gemini-embedding-001', 768, 'gemini-embedding-001@768', 'rag_chunk_vectors_s1', 'active');

ALTER TABLE rag_clients ADD COLUMN reembed_target_space smallint REFERENCES rag_embedding_spaces (id);
ALTER TABLE rag_clients ADD CONSTRAINT rag_clients_active_space_fk FOREIGN KEY (active_embedding_space) REFERENCES rag_embedding_spaces (id);

CREATE TABLE rag_document_chunks (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      uuid NOT NULL,
  document_id     bigint NOT NULL,
  chunk_index     integer NOT NULL CHECK (chunk_index >= 0),
  content         text NOT NULL CHECK (length(content) BETWEEN 1 AND 8000),
  heading_context text CHECK (length(heading_context) <= 1000),
  title           text CHECK (length(title) <= 1000),
  source_type     text NOT NULL CHECK (source_type IN ('website', 'payload')),
  source_url      text NOT NULL CHECK (length(source_url) <= 2048),
  -- Hash of exactly what is embedded (heading context + content): equal hash = reusable vector.
  content_hash    bytea NOT NULL CHECK (length(content_hash) = 32),
  token_estimate  integer NOT NULL,
  metadata        jsonb NOT NULL DEFAULT '{}',
  ts_config       regconfig NOT NULL DEFAULT 'simple',
  tsv             tsvector GENERATED ALWAYS AS (
                    setweight(to_tsvector(ts_config, coalesce(title, '')), 'A')
                    || setweight(to_tsvector(ts_config, coalesce(heading_context, '')), 'B')
                    || setweight(to_tsvector(ts_config, content), 'C')) STORED,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_document_chunks_project_id_key UNIQUE (project_id, id),
  CONSTRAINT rag_document_chunks_position_key UNIQUE (project_id, document_id, chunk_index),
  CONSTRAINT rag_document_chunks_document_fk FOREIGN KEY (project_id, document_id) REFERENCES rag_documents (project_id, id) ON DELETE CASCADE
);
CREATE INDEX rag_document_chunks_tsv_gin ON rag_document_chunks USING gin (tsv);
CREATE INDEX rag_document_chunks_hash_idx ON rag_document_chunks (project_id, content_hash);
CREATE INDEX rag_document_chunks_document_idx ON rag_document_chunks (project_id, document_id);
${tenantPolicy('rag_document_chunks')}

${spaceTableSql(1, 768)}

CREATE TABLE rag_usage_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id    uuid NOT NULL REFERENCES rag_clients (project_id),
  kind          text NOT NULL CHECK (kind IN ('embed_document', 'embed_query', 'generate')),
  provider      text NOT NULL,
  model         text NOT NULL,
  requests      integer NOT NULL DEFAULT 1 CHECK (requests >= 0),
  input_tokens  integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rag_usage_events_project_time_idx ON rag_usage_events (project_id, created_at);
${tenantPolicy('rag_usage_events')}
`

export const INDEX_DOWN = /* sql */ `
DROP TABLE IF EXISTS rag_usage_events;
-- Every embedding space's vector table (space 1 and any added by later model changes).
DO $$ DECLARE t text; BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename ~ '^rag_chunk_vectors_s[0-9]{1,3}$' LOOP
    EXECUTE format('DROP TABLE %I', t);
  END LOOP;
END $$;
DROP TABLE IF EXISTS rag_document_chunks;
DO $$ BEGIN
  IF to_regclass('rag_clients') IS NOT NULL THEN
    ALTER TABLE rag_clients DROP CONSTRAINT IF EXISTS rag_clients_active_space_fk;
    ALTER TABLE rag_clients DROP COLUMN IF EXISTS reembed_target_space;
  END IF;
  IF to_regclass('rag_documents') IS NOT NULL THEN
    DROP INDEX IF EXISTS rag_documents_pending_idx;
    ALTER TABLE rag_documents DROP COLUMN IF EXISTS index_claimed_at, DROP COLUMN IF EXISTS index_attempts;
  END IF;
END $$;
DROP TABLE IF EXISTS rag_embedding_spaces;
`
