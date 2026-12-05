-- Category suppressions: names a user deleted, which the AI classifier must
-- not recreate.
--
-- Deleting a category returns its bookmarks to the pending set
-- (`category IS NULL`) so they're re-classified instead of being stranded.
-- Without this table the re-run puts the same bookmarks back into the same
-- category name and `ensureCategory` recreates the row the user just deleted:
-- a deletion loop.
--
--   DELETE /api/categories/[id]  inserts the normalized names of the deleted
--                                category and its cascaded subcategories
--   categorize.ts                tells the model not to use them, and a
--                                suppressed result files nothing (classified,
--                                intentionally unfiled → Uncategorized)
--   POST /api/categories         deletes a matching row: creating the name by
--                                hand means the user wants it back
--
-- normalized_name is `normalizeCategoryName()` from src/lib/ai/categorize.ts
-- (lowercase, '&' → 'and', letters and digits only). The app normalizes; the
-- table only stores what it is handed.
--
-- Idempotent: prod's migration history does not match the repo's.

CREATE TABLE IF NOT EXISTS public.category_suppressions (
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  normalized_name TEXT NOT NULL CHECK (normalized_name <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, normalized_name)
);

ALTER TABLE public.category_suppressions ENABLE ROW LEVEL SECURITY;

-- Owner-only. No UPDATE policy: a suppression is only ever added or removed.
DROP POLICY IF EXISTS "Users can view own category suppressions" ON public.category_suppressions;
CREATE POLICY "Users can view own category suppressions"
  ON public.category_suppressions FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can add own category suppressions" ON public.category_suppressions;
CREATE POLICY "Users can add own category suppressions"
  ON public.category_suppressions FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can remove own category suppressions" ON public.category_suppressions;
CREATE POLICY "Users can remove own category suppressions"
  ON public.category_suppressions FOR DELETE
  USING (auth.uid() = user_id);

-- Explicit grants rather than relying on Supabase's default privileges.
REVOKE ALL ON public.category_suppressions FROM PUBLIC, anon;
GRANT SELECT, INSERT, DELETE ON public.category_suppressions TO authenticated;
GRANT ALL ON public.category_suppressions TO service_role;
