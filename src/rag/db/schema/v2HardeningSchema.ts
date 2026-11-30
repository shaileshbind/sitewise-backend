/**
 * v2 Phase 8 schema (hardening, PLAN_V2 §22).
 *
 * - rag_page_refresh_requests keeps a URL until its refresh job has finished (`dispatched_at`), so the per-website
 *   cap counts work in flight and a URL is never fetched by two jobs at once. A politeness wait puts the row back
 *   with `not_before` instead of queueing another job.
 */

export const V2_HARDENING_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
ALTER TABLE rag_page_refresh_requests ADD COLUMN dispatched_at timestamptz, ADD COLUMN not_before timestamptz;
`

export const V2_HARDENING_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DO $$ BEGIN
  IF to_regclass('rag_page_refresh_requests') IS NOT NULL THEN
    ALTER TABLE rag_page_refresh_requests DROP COLUMN IF EXISTS dispatched_at, DROP COLUMN IF EXISTS not_before;
  END IF;
END $$;
`
