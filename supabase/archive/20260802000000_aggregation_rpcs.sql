-- Server-side aggregation RPCs for sidebar / stats loaders.
--
-- Three call sites were doing `SELECT <column> FROM bookmarks WHERE user_id=...`
-- and bucketing in JS: getBookmarkMonths, getBookmarkStats (categories +
-- authors), and the loadTags / loadTopAuthors sidebar loaders.
--
-- Two problems, one root cause:
--   1. CORRECTNESS. PostgREST caps unbounded selects at 1000 rows. Anyone with
--      more than 1K bookmarks was silently getting truncated aggregates — the
--      top-tags, top-authors and month buckets were all wrong for the users
--      who care most about them.
--   2. PERF. Even inside the cap we were shipping hundreds of KB of row data
--      per request to compute a handful of counts. Doing the GROUP BY in
--      Postgres uses the existing user_id / author_username indexes and
--      returns a few dozen rows instead of thousands.
--
-- All three functions are STABLE / SQL / SECURITY INVOKER so RLS on
-- `bookmarks` still filters by auth.uid(). We still pass p_user_id explicitly
-- for clarity and so callers can't accidentally return everyone's data if RLS
-- is ever loosened.

-- ---------------------------------------------------------------------------
-- top_tags: unnest the TEXT[] column and count per tag.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION top_tags(
  p_user_id UUID,
  p_limit INT DEFAULT 30
)
RETURNS TABLE (tag TEXT, count BIGINT)
LANGUAGE sql
STABLE
AS $$
  SELECT
    unnest(b.tags) AS tag,
    COUNT(*)::BIGINT AS count
  FROM bookmarks b
  WHERE b.user_id = p_user_id
    AND b.tags IS NOT NULL
  GROUP BY tag
  ORDER BY count DESC, tag ASC
  LIMIT p_limit;
$$;

COMMENT ON FUNCTION top_tags(UUID, INT) IS
  'Server-side tag histogram. Replaces a select-all-then-count-in-JS path '
  'that silently truncated at PostgREST''s 1000-row cap (wrong top tags for '
  'anyone with a real library) and shipped hundreds of KB per request. Uses '
  'idx_bookmarks_user_id.';

GRANT EXECUTE ON FUNCTION top_tags(UUID, INT) TO authenticated;

-- ---------------------------------------------------------------------------
-- top_authors: group by the three author fields so we can return name + avatar
-- alongside the count without a second round trip.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION top_authors(
  p_user_id UUID,
  p_limit INT DEFAULT 30
)
RETURNS TABLE (
  author_username TEXT,
  author_name TEXT,
  author_avatar_url TEXT,
  count BIGINT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    b.author_username,
    -- MAX() rather than including these in GROUP BY: same author can have
    -- rows where name/avatar drifted over time (rename, new pfp). We want
    -- one row per username, using whatever the latest-looking value is.
    MAX(b.author_name) AS author_name,
    MAX(b.author_avatar_url) AS author_avatar_url,
    COUNT(*)::BIGINT AS count
  FROM bookmarks b
  WHERE b.user_id = p_user_id
  GROUP BY b.author_username
  ORDER BY count DESC, b.author_username ASC
  LIMIT p_limit;
$$;

COMMENT ON FUNCTION top_authors(UUID, INT) IS
  'Server-side author histogram with name + avatar. Replaces a select-all-'
  'then-count-in-JS path that silently truncated at PostgREST''s 1000-row '
  'cap. Uses idx_bookmarks_author_username.';

GRANT EXECUTE ON FUNCTION top_authors(UUID, INT) TO authenticated;

-- ---------------------------------------------------------------------------
-- bookmark_months: month buckets for the date-facet sidebar.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION bookmark_months(
  p_user_id UUID
)
RETURNS TABLE (month DATE, count BIGINT)
LANGUAGE sql
STABLE
AS $$
  SELECT
    date_trunc('month', b.tweet_created_at)::DATE AS month,
    COUNT(*)::BIGINT AS count
  FROM bookmarks b
  WHERE b.user_id = p_user_id
    AND b.is_archived = FALSE
    AND b.tweet_created_at IS NOT NULL
  GROUP BY month
  ORDER BY month DESC;
$$;

COMMENT ON FUNCTION bookmark_months(UUID) IS
  'Server-side month histogram for the date sidebar. Replaces a select-all-'
  'timestamps-then-bucket-in-JS path that silently truncated at PostgREST''s '
  '1000-row cap — users with more than 1K bookmarks were missing months.';

GRANT EXECUTE ON FUNCTION bookmark_months(UUID) TO authenticated;
