-- evict_overflow_bookmarks() changed its "protected" predicate in
-- 20261110000000_category_source.sql (only hand filings are protected now).
-- idx_bookmarks_evictable (20260731000000) still encodes the OLD predicate,
-- so the planner can't use it for the new query. This adds an index whose
-- predicate matches the function's WHERE clause exactly.
--
-- The old index is left in place on purpose: dropping it is a separate change
-- that needs explicit approval (it costs only write overhead meanwhile).
--   DROP INDEX IF EXISTS public.idx_bookmarks_evictable;   -- pending approval
CREATE INDEX IF NOT EXISTS idx_bookmarks_evictable_v2
  ON public.bookmarks (user_id, bookmarked_at)
  WHERE NOT is_starred
    AND NOT is_archived
    AND COALESCE(user_notes, '') = ''
    AND NOT (
      COALESCE(category_source, 'user') = 'user'
      AND (user_category_id IS NOT NULL OR user_subcategory_id IS NOT NULL)
    );
