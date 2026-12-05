-- Collapse pricing to Free + Pro, and add the plumbing the hybrid import needs.
--
-- 1. plan_tier: 'free' | 'pro_monthly' | 'pro_annual'  (was free/casual/power/pro_annual)
-- 2. profiles.api_depth_limit_hit — user has more bookmarks than X's API can reach
-- 3. sync_usage.posts_read — actual API posts read, for spend telemetry + fair use
-- 4. increment_sync_usage() gains p_posts_read
-- 5. claim_profiles_for_auto_sync() — atomic claim for the daily cron

-- ---------------------------------------------------------------------------
-- 1. Tier collapse
-- ---------------------------------------------------------------------------
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_plan_tier_check;

UPDATE subscriptions SET plan_tier = 'pro_monthly' WHERE plan_tier IN ('casual', 'power');
UPDATE subscriptions SET plan_tier = 'pro_annual'  WHERE plan_tier = 'pro';
UPDATE subscriptions SET plan_tier = 'free'
  WHERE plan_tier IS NULL OR plan_tier NOT IN ('free', 'pro_monthly', 'pro_annual');

ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_plan_tier_check
  CHECK (plan_tier IN ('free', 'pro_monthly', 'pro_annual'));

-- ---------------------------------------------------------------------------
-- 2. API depth-limit flag (drives the Deep Import upsell)
-- ---------------------------------------------------------------------------
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS api_depth_limit_hit BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN profiles.api_depth_limit_hit IS
  'True when a full-history API sync exhausted pagination at X''s ~800-bookmark ceiling, '
  'meaning the user has older bookmarks only the extension can reach.';

-- Resumable pagination: where to pick up if a sync is interrupted mid-backfill.
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS sync_resume_token TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS sync_resume_token_at TIMESTAMPTZ;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS last_auto_sync_at TIMESTAMPTZ;

COMMENT ON COLUMN profiles.sync_resume_token_at IS
  'When sync_resume_token was issued. X expires pagination cursors, so a stale '
  'token is discarded rather than retried forever.';

COMMENT ON COLUMN profiles.sync_resume_token IS
  'X API pagination_token to resume an interrupted backfill. NULL when no backfill is in flight.';

-- ---------------------------------------------------------------------------
-- 3 + 4. Spend telemetry on sync_usage
-- ---------------------------------------------------------------------------
ALTER TABLE sync_usage ADD COLUMN IF NOT EXISTS posts_read INT NOT NULL DEFAULT 0;

COMMENT ON COLUMN sync_usage.posts_read IS
  'Posts actually read from the X API this period. Billing driver at $0.001/post '
  '(owned reads); bookmarks_synced counts only rows newly written.';

-- Replace the 3-arg version so PostgREST cannot resolve an ambiguous overload.
DROP FUNCTION IF EXISTS increment_sync_usage(UUID, DATE, INT);

CREATE OR REPLACE FUNCTION increment_sync_usage(
  p_user_id UUID,
  p_period_start DATE,
  p_count INT,
  p_posts_read INT DEFAULT 0
) RETURNS VOID AS $$
BEGIN
  INSERT INTO sync_usage (user_id, period_start, bookmarks_synced, posts_read)
  VALUES (p_user_id, p_period_start, p_count, p_posts_read)
  ON CONFLICT (user_id, period_start)
  DO UPDATE SET
    bookmarks_synced = sync_usage.bookmarks_synced + p_count,
    posts_read       = sync_usage.posts_read + p_posts_read,
    updated_at       = NOW();
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- MUST be revoked. This is SECURITY DEFINER and takes p_user_id as an argument,
-- and DROP FUNCTION above discarded the old ACL — Postgres re-grants EXECUTE to
-- PUBLIC by default, which PostgREST would expose to any logged-in user. Since
-- posts_read now gates syncing (FAIR_USE_MONTHLY_POST_READS), an unrevoked
-- version lets anyone push another user's counter to the ceiling and lock them
-- out of syncing for the rest of the month.
REVOKE ALL ON FUNCTION increment_sync_usage(UUID, DATE, INT, INT) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Atomic claim for the daily auto-sync cron
-- ---------------------------------------------------------------------------
-- Partial indexes keep the claim query cheap as the user table grows: we only
-- ever scan active Pro subscribers who hold X tokens.
CREATE INDEX IF NOT EXISTS idx_subscriptions_active_pro
  ON subscriptions(plan_tier, user_id)
  WHERE status IN ('active', 'trialing') AND plan_tier IN ('pro_monthly', 'pro_annual');

CREATE INDEX IF NOT EXISTS idx_profiles_auto_sync_due
  ON profiles(last_auto_sync_at NULLS FIRST)
  WHERE x_access_token_encrypted IS NOT NULL;

-- Selects Pro users due for an auto-sync and stamps last_auto_sync_at in the
-- same statement. The stamp IS the claim: two overlapping cron invocations
-- cannot return the same user, because the UPDATE takes row locks and the
-- second caller re-evaluates the staleness predicate after the first commits.
CREATE OR REPLACE FUNCTION claim_profiles_for_auto_sync(
  p_limit INT DEFAULT 50,
  p_stale_hours INT DEFAULT 20
) RETURNS TABLE (id UUID) AS $$
BEGIN
  -- The UPDATE is wrapped in a CTE so the outermost statement is a plain
  -- SELECT, which is what RETURN QUERY expects.
  RETURN QUERY
  WITH candidate AS (
    SELECT c.id
    FROM profiles c
    JOIN subscriptions s ON s.user_id = c.id
    WHERE s.status IN ('active', 'trialing')
      AND s.plan_tier IN ('pro_monthly', 'pro_annual')
      AND c.x_access_token_encrypted IS NOT NULL
      AND (
        c.last_auto_sync_at IS NULL
        OR c.last_auto_sync_at < NOW() - (p_stale_hours * INTERVAL '1 hour')
      )
    ORDER BY c.last_auto_sync_at ASC NULLS FIRST
    LIMIT p_limit
    FOR UPDATE OF c SKIP LOCKED
  ),
  claimed AS (
    UPDATE profiles p
    SET last_auto_sync_at = NOW()
    FROM candidate
    WHERE p.id = candidate.id
    RETURNING p.id
  )
  SELECT claimed.id FROM claimed;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Server-side only: the cron route calls this with the service-role key.
-- Granted explicitly so the function does not depend on PUBLIC's implicit
-- EXECUTE, which the REVOKE below removes.
REVOKE ALL ON FUNCTION claim_profiles_for_auto_sync(INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_profiles_for_auto_sync(INT, INT) TO service_role;

-- ---------------------------------------------------------------------------
-- 6. Canonical bookmark merge — the single write path for BOTH importers
-- ---------------------------------------------------------------------------
-- The API sync and the browser extension both land here, so a bookmark ends up
-- identical no matter which pipe delivered it.
--
-- A plain PostgREST .upsert() cannot express this: it rewrites every column
-- present in the payload, which silently reset bookmarked_at on re-import and
-- reshuffled the user's library ordering. Here the update list is explicit —
-- X owns the post metadata, the user owns everything else, and first write
-- wins on bookmarked_at.
CREATE OR REPLACE FUNCTION upsert_bookmarks(
  p_user_id UUID,
  p_bookmarks JSONB
) RETURNS INT AS $$
DECLARE
  v_inserted INT;
BEGIN
  WITH raw AS (
    SELECT x.*, row_number() OVER () AS rn
    FROM jsonb_to_recordset(p_bookmarks) AS x(
      tweet_id TEXT,
      author_id TEXT,
      author_username TEXT,
      author_name TEXT,
      author_avatar_url TEXT,
      content TEXT,
      tweet_url TEXT,
      tweet_created_at TIMESTAMPTZ,
      bookmarked_at TIMESTAMPTZ,
      likes_count INTEGER,
      retweets_count INTEGER,
      replies_count INTEGER,
      quotes_count INTEGER,
      has_media BOOLEAN,
      media_type TEXT,
      media_urls JSONB,
      urls JSONB,
      conversation_id TEXT,
      in_reply_to_user_id TEXT,
      is_thread_start BOOLEAN
    )
  ),
  -- A single batch can legitimately contain the same tweet twice (X has been
  -- observed repeating an item across page boundaries). ON CONFLICT cannot
  -- touch the same row twice in one statement, so de-duplicate first —
  -- otherwise one repeat aborts the entire batch. First occurrence wins.
  incoming AS (
    SELECT DISTINCT ON (raw.tweet_id) raw.*
    FROM raw
    ORDER BY raw.tweet_id, raw.rn
  ),
  upserted AS (
    INSERT INTO bookmarks (
      user_id, tweet_id, author_id, author_username, author_name,
      author_avatar_url, content, tweet_url, tweet_created_at, bookmarked_at,
      likes_count, retweets_count, replies_count, quotes_count,
      has_media, media_type, media_urls, urls,
      conversation_id, in_reply_to_user_id, is_thread_start
    )
    SELECT
      p_user_id, i.tweet_id, i.author_id, COALESCE(i.author_username, 'unknown'),
      i.author_name, i.author_avatar_url, COALESCE(i.content, ''), i.tweet_url,
      i.tweet_created_at, COALESCE(i.bookmarked_at, NOW()),
      COALESCE(i.likes_count, 0), COALESCE(i.retweets_count, 0),
      COALESCE(i.replies_count, 0), COALESCE(i.quotes_count, 0),
      COALESCE(i.has_media, false), i.media_type, i.media_urls, i.urls,
      i.conversation_id, i.in_reply_to_user_id, COALESCE(i.is_thread_start, false)
    FROM incoming i
    ON CONFLICT (user_id, tweet_id) DO UPDATE SET
      -- X owns these: refresh them so engagement counts and edits stay current.
      author_id          = EXCLUDED.author_id,
      -- ...except when the incoming username is a placeholder. When X omits the
      -- author expansion (suspended/deleted account, dropped expansion) the API
      -- transformer emits 'unknown', which would otherwise overwrite a good
      -- username captured earlier by the extension.
      author_username    = COALESCE(
                             NULLIF(NULLIF(EXCLUDED.author_username, 'unknown'), ''),
                             bookmarks.author_username
                           ),
      author_name        = EXCLUDED.author_name,
      author_avatar_url  = EXCLUDED.author_avatar_url,
      content            = EXCLUDED.content,
      -- tweet_url embeds the username, so a placeholder author poisons it too.
      tweet_url          = CASE
                             WHEN EXCLUDED.tweet_url LIKE '%/unknown/status/%'
                               OR EXCLUDED.tweet_url LIKE '%x.com//status/%'
                             THEN bookmarks.tweet_url
                             ELSE EXCLUDED.tweet_url
                           END,
      tweet_created_at   = EXCLUDED.tweet_created_at,
      likes_count        = EXCLUDED.likes_count,
      retweets_count     = EXCLUDED.retweets_count,
      replies_count      = EXCLUDED.replies_count,
      quotes_count       = EXCLUDED.quotes_count,
      has_media          = EXCLUDED.has_media,
      media_type         = EXCLUDED.media_type,
      media_urls         = EXCLUDED.media_urls,
      urls               = EXCLUDED.urls,
      conversation_id    = EXCLUDED.conversation_id,
      in_reply_to_user_id = EXCLUDED.in_reply_to_user_id,
      is_thread_start    = EXCLUDED.is_thread_start,
      updated_at         = NOW()
      -- Deliberately NOT updated, and the reason this function exists:
      --   bookmarked_at, imported_at  — first write wins, preserves ordering
      --   is_read, is_starred, is_archived, user_notes — user's own state
      --   user_category_id, user_subcategory_id — manual filing
      --   category, tags, summary, read_time_minutes — AI output, costly to redo
    RETURNING (xmax = 0) AS was_insert
  )
  SELECT COUNT(*)::INT INTO v_inserted FROM upserted WHERE was_insert;

  RETURN v_inserted;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION upsert_bookmarks(UUID, JSONB) IS
  'Canonical bookmark merge for both the X API sync and the extension ingest. '
  'Returns the count of rows genuinely inserted (not updated).';

REVOKE ALL ON FUNCTION upsert_bookmarks(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION upsert_bookmarks(UUID, JSONB) TO service_role;

-- Recreated above with a new signature, so its grants are reset too.
GRANT EXECUTE ON FUNCTION increment_sync_usage(UUID, DATE, INT, INT) TO service_role;

-- ---------------------------------------------------------------------------
-- 7. One running sync per user, enforced by the database
-- ---------------------------------------------------------------------------
-- The engine's guard is a SELECT followed by a separate INSERT, so the daily
-- cron and a user's own click can interleave between the two: both see no
-- running job, both paginate the same pages (double the API spend), and both
-- write sync_resume_token at the end — whichever commits last wins, silently
-- truncating a backfill. This index makes the guard atomic; the engine treats
-- a unique violation here as "already syncing".
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_jobs_one_running_per_user
  ON sync_jobs(user_id)
  WHERE status = 'running';
