-- Who filed a bookmark into its category: the AI classifier or the user.
--
-- Both write bookmarks.user_category_id / user_subcategory_id, so those
-- columns alone cannot tell them apart — an implicit state. The eviction
-- function read "filed" as "hand-filed, never evict", so once a library had
-- been AI-categorized nearly every row was protected, and eviction at the
-- plan cap deleted the bookmarks a sync had JUST imported (not categorized
-- yet) instead of the oldest untouched ones. The library froze at its old
-- contents and every later sync's new bookmarks were thrown away.
--
-- category_source makes it explicit:
--   NULL   not filed
--   'ai'   filed by categorize.ts — evictable like any untouched bookmark
--   'user' filed by hand (PATCH / bulk) — protected, and never overwritten
--          by a later AI pass

ALTER TABLE public.bookmarks
  ADD COLUMN IF NOT EXISTS category_source text
  CHECK (category_source IN ('ai', 'user'));

-- Backfill. A filing that matches the AI's own recorded choice is AI-filed;
-- any other filing (re-filed by hand, or filed while classification was still
-- pending) is the user's. Case-insensitive because ensureCategory matches
-- existing categories case-insensitively. Ambiguity resolves to 'user', the
-- direction that can never delete something the user curated.
UPDATE public.bookmarks b
SET category_source = CASE
  WHEN b.user_category_id IS NULL AND b.user_subcategory_id IS NULL THEN NULL
  WHEN b.category IS NOT NULL
   AND lower(b.category) = lower((SELECT c.name FROM public.categories c WHERE c.id = b.user_category_id))
   AND (
     b.user_subcategory_id IS NULL
     OR lower(coalesce(b.subcategory, '')) = lower((SELECT c.name FROM public.categories c WHERE c.id = b.user_subcategory_id))
   )
  THEN 'ai'
  ELSE 'user'
END
WHERE b.category_source IS NULL;

-- Same contract as 20260731000000_evict_overflow.sql, with "hand-filed" now
-- meaning what it says. CREATE OR REPLACE resets function settings, so the
-- search_path pin from 20260802000000_lock_profile_writes.sql is restated.
CREATE OR REPLACE FUNCTION public.evict_overflow_bookmarks(
  p_user_id UUID,
  p_keep INT
) RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
      -- Unknown source on a filed row (written by code that predates this
      -- column) counts as the user's: never delete what might be curated.
      AND NOT (
        COALESCE(category_source, 'user') = 'user'
        AND (user_category_id IS NOT NULL OR user_subcategory_id IS NOT NULL)
      )
    ORDER BY bookmarked_at ASC
    LIMIT GREATEST((SELECT n FROM total) - p_keep, 0)
  ),
  deleted AS (
    DELETE FROM bookmarks b USING victims v WHERE b.id = v.id RETURNING b.id
  )
  SELECT count(*)::INT INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.evict_overflow_bookmarks(UUID, INT) FROM PUBLIC, anon, authenticated;
