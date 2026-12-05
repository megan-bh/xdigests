-- The CLI's write path into the canonical bookmark merge.
--
-- Every importer must write through upsert_bookmarks(): it refreshes X-owned
-- metadata but preserves bookmarked_at / imported_at (first write wins) and all
-- user state. The CLI used a plain PostgREST .upsert(), which overwrote
-- bookmarked_at on every re-import and reshuffled the library's order — the
-- exact failure CLAUDE.md's "Shared invariants" warns about.
--
-- upsert_bookmarks(p_user_id, ...) can't be granted to users as-is: it is
-- SECURITY DEFINER and takes an arbitrary user id, so it would let anyone
-- write into anyone's library. This wrapper binds it to auth.uid(). It grants
-- nothing new — RLS already lets a user insert/update their own bookmarks —
-- it only gives the CLI the correct merge semantics.
CREATE OR REPLACE FUNCTION public.upsert_my_bookmarks(p_bookmarks JSONB)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'upsert_my_bookmarks: not authenticated' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_bookmarks) IS DISTINCT FROM 'array' OR jsonb_array_length(p_bookmarks) > 1000 THEN
    RAISE EXCEPTION 'upsert_my_bookmarks: expected an array of at most 1000 bookmarks' USING ERRCODE = '22023';
  END IF;
  RETURN upsert_bookmarks(v_uid, p_bookmarks);
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_my_bookmarks(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_my_bookmarks(JSONB) TO authenticated;
