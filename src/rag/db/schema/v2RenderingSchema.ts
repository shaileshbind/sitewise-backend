/**
 * v2 Phase 9 schema (JavaScript rendering, ADR-064).
 *
 * - rag_crawl_urls.rendered: the stored text came from the page as rendered in the browser.
 * - rag_crawl_jobs.rendered: how many of a crawl's pages were rendered (shown with the other counters).
 *
 * The rendering setting itself lives in rag_websites.indexing_config, so it needs no column.
 */

export const V2_RENDERING_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
ALTER TABLE rag_crawl_urls ADD COLUMN rendered boolean NOT NULL DEFAULT false;
ALTER TABLE rag_crawl_jobs ADD COLUMN rendered integer NOT NULL DEFAULT 0 CHECK (rendered >= 0);
`

export const V2_RENDERING_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DO $$ BEGIN
  IF to_regclass('rag_crawl_urls') IS NOT NULL THEN
    ALTER TABLE rag_crawl_urls DROP COLUMN IF EXISTS rendered;
  END IF;
  IF to_regclass('rag_crawl_jobs') IS NOT NULL THEN
    ALTER TABLE rag_crawl_jobs DROP COLUMN IF EXISTS rendered;
  END IF;
  -- Websites set to render go back to the default: the older code's strict settings schema doesn't know the key.
  IF to_regclass('rag_websites') IS NOT NULL THEN
    UPDATE rag_websites SET indexing_config = indexing_config - 'rendering' WHERE indexing_config ? 'rendering';
  END IF;
END $$;
`
