-- Rolling library window: syncs may temporarily exceed a plan's advertised
-- libraryLimit by a hidden buffer (100, defined in src/lib/x-api/sync.ts);
-- after each completed sync this trims the oldest UNTOUCHED bookmarks back
-- down to the advertised limit, so the library becomes "your latest N" rather
-- than "the first N you ever imported".
--
-- "Untouched" is the load-bearing word: anything the user starred, archived,
-- annotated, or hand-filed is never evicted. Those are the fields the
-- canonical upsert deliberately preserves as user-owned state — silently
-- deleting them would read as data loss, not as a rolling window. When every
-- bookmark over the limit is protected, this deletes nothing and the sync
-- engine's hard ceiling (limit + buffer) becomes a true stop.
CREATE OR REPLACE FUNCTION evict_overflow_bookmarks(
  p_user_id UUID,
  p_keep INT
) RETURNS INT AS $$
DECLARE
  v_deleted INT;
BEGIN
  WITH total AS (
    SELECT count(*) AS n FROM bookmarks WHERE user_id = p_user_id
  ),
  victims AS (
    SELECT id FROM bookmarks
    WHERE user_id = p_user_id
      AND NOT is_starred
      AND NOT is_archived
      AND COALESCE(user_notes, '') = ''
      AND user_category_id IS NULL
      AND user_subcategory_id IS NULL
    ORDER BY bookmarked_at ASC
    LIMIT GREATEST((SELECT n FROM total) - p_keep, 0)
  ),
  deleted AS (
    DELETE FROM bookmarks b USING victims v WHERE b.id = v.id RETURNING b.id
  )
  SELECT count(*)::INT INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- SECURITY DEFINER + p_user_id argument: server-side only, or any logged-in
-- user could trim someone else's library through PostgREST.
REVOKE ALL ON FUNCTION evict_overflow_bookmarks(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION evict_overflow_bookmarks(UUID, INT) TO service_role;

-- The eviction ordering scans (user_id, bookmarked_at) on unprotected rows.
CREATE INDEX IF NOT EXISTS idx_bookmarks_evictable
  ON bookmarks(user_id, bookmarked_at)
  WHERE NOT is_starred AND NOT is_archived
    AND COALESCE(user_notes, '') = ''
    AND user_category_id IS NULL AND user_subcategory_id IS NULL;
