/**
 * v2 Phase 4 schema: Markdown versions and index generations (PLAN_V2 §4.2, §7, §8; ADR-045/046).
 *
 * - rag_document_versions: every revision of a page's Markdown. Two triggers keep it complete: a page's
 *   current_version goes up exactly when its content hash changes, and that revision is archived in the same
 *   statement. The crawler and CMS code paths therefore can't forget a version.
 * - Generations: each indexing build writes its chunks under a new generation number; search reads only the page's
 *   live_generation. A build becomes live in one transaction once all its vectors exist, so a page that changed
 *   stays searchable (with its previous content) until its new index is ready.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const V2_MARKDOWN_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

CREATE TABLE rag_document_versions (
  project_id   uuid NOT NULL,
  document_id  bigint NOT NULL,
  version      integer NOT NULL CHECK (version >= 1),
  format       text NOT NULL DEFAULT 'rag-md/1' CHECK (length(format) <= 20),
  title        text CHECK (length(title) <= 1000),
  markdown     text NOT NULL CHECK (length(markdown) <= 1000000),
  content_hash bytea NOT NULL CHECK (length(content_hash) = 32),
  source_url   text NOT NULL CHECK (length(source_url) <= 2048),
  fetched_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, document_id, version),
  CONSTRAINT rag_document_versions_document_fk FOREIGN KEY (project_id, document_id) REFERENCES rag_documents (project_id, id) ON DELETE CASCADE
);
${tenantPolicy('rag_document_versions')}

ALTER TABLE rag_documents
  ADD COLUMN current_version  integer NOT NULL DEFAULT 1,
  ADD COLUMN live_version     integer,
  ADD COLUMN live_generation  integer,
  ADD COLUMN build_version    integer,
  ADD COLUMN build_generation integer;

ALTER TABLE rag_document_chunks ADD COLUMN generation integer NOT NULL DEFAULT 1;
ALTER TABLE rag_document_chunks DROP CONSTRAINT rag_document_chunks_position_key;
ALTER TABLE rag_document_chunks ADD CONSTRAINT rag_document_chunks_position_key UNIQUE (project_id, document_id, generation, chunk_index);

-- Existing pages: their text is version 1 (v1's format); indexed pages serve generation 1, which their chunks are.
INSERT INTO rag_document_versions (project_id, document_id, version, format, title, markdown, content_hash, source_url, fetched_at, created_at)
SELECT project_id, id, 1, 'v1-text', title, body, content_hash, source_url, last_fetched_at, updated_at FROM rag_documents;
UPDATE rag_documents SET live_version = 1, live_generation = 1 WHERE status = 'indexed';

CREATE FUNCTION rag_documents_version() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.current_version := 1;
    ELSIF NEW.content_hash IS DISTINCT FROM OLD.content_hash THEN
      NEW.current_version := OLD.current_version + 1;
    ELSE
      NEW.current_version := OLD.current_version;
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER rag_documents_version_number BEFORE INSERT OR UPDATE ON rag_documents
  FOR EACH ROW EXECUTE FUNCTION rag_documents_version();

CREATE FUNCTION rag_documents_archive() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN
    INSERT INTO rag_document_versions (project_id, document_id, version, title, markdown, content_hash, source_url, fetched_at)
    VALUES (NEW.project_id, NEW.id, NEW.current_version, NEW.title, NEW.body, NEW.content_hash, NEW.source_url, NEW.last_fetched_at)
    ON CONFLICT (project_id, document_id, version) DO NOTHING;
    RETURN NULL;
  END $$;
CREATE TRIGGER rag_documents_archive_insert AFTER INSERT ON rag_documents
  FOR EACH ROW EXECUTE FUNCTION rag_documents_archive();
CREATE TRIGGER rag_documents_archive_update AFTER UPDATE OF content_hash ON rag_documents
  FOR EACH ROW WHEN (OLD.content_hash IS DISTINCT FROM NEW.content_hash) EXECUTE FUNCTION rag_documents_archive();
`

export const V2_MARKDOWN_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DO $$ BEGIN
  IF to_regclass('rag_documents') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS rag_documents_archive_update ON rag_documents;
    DROP TRIGGER IF EXISTS rag_documents_archive_insert ON rag_documents;
    DROP TRIGGER IF EXISTS rag_documents_version_number ON rag_documents;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'rag_document_chunks' AND column_name = 'generation') THEN
    -- One generation per page again: the live one, or the newest if none is live.
    DELETE FROM rag_document_chunks c USING rag_documents d
    WHERE c.project_id = d.project_id AND c.document_id = d.id
      AND c.generation <> coalesce(d.live_generation,
            (SELECT max(x.generation) FROM rag_document_chunks x WHERE x.project_id = c.project_id AND x.document_id = c.document_id));
    ALTER TABLE rag_document_chunks DROP CONSTRAINT rag_document_chunks_position_key;
    ALTER TABLE rag_document_chunks ADD CONSTRAINT rag_document_chunks_position_key UNIQUE (project_id, document_id, chunk_index);
    ALTER TABLE rag_document_chunks DROP COLUMN generation;
  END IF;
  IF to_regclass('rag_documents') IS NOT NULL THEN
    ALTER TABLE rag_documents DROP COLUMN IF EXISTS current_version, DROP COLUMN IF EXISTS live_version, DROP COLUMN IF EXISTS live_generation,
      DROP COLUMN IF EXISTS build_version, DROP COLUMN IF EXISTS build_generation;
  END IF;
END $$;
DROP FUNCTION IF EXISTS rag_documents_archive();
DROP FUNCTION IF EXISTS rag_documents_version();
DROP TABLE IF EXISTS rag_document_versions;
`
