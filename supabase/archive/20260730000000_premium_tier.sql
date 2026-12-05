-- Add the Premium family: Free / Pro / Premium, each paid family with a
-- monthly and an annual row.
--
-- 1. plan_tier CHECK — accept premium_monthly / premium_annual
-- 2. claim_profiles_for_auto_sync() + its index — stop enumerating Pro tiers
--
-- Without (1) the webhook's UPDATE fails the constraint and a paying Premium
-- customer silently stays on free. Without (2) the daily cron skips them.

-- ---------------------------------------------------------------------------
-- 1. Tier list
-- ---------------------------------------------------------------------------
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_plan_tier_check;

-- Retired names, in case a row predates the collapse migration.
UPDATE subscriptions SET plan_tier = 'pro_monthly' WHERE plan_tier IN ('casual', 'power');
UPDATE subscriptions SET plan_tier = 'pro_annual'  WHERE plan_tier = 'pro';
UPDATE subscriptions SET plan_tier = 'premium_annual' WHERE plan_tier = 'premium';
UPDATE subscriptions SET plan_tier = 'free'
  WHERE plan_tier IS NULL
     OR plan_tier NOT IN ('free', 'pro_monthly', 'pro_annual', 'premium_monthly', 'premium_annual');

ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_plan_tier_check
  CHECK (plan_tier IN ('free', 'pro_monthly', 'pro_annual', 'premium_monthly', 'premium_annual'));

-- ---------------------------------------------------------------------------
-- 2. Auto-sync claim: every paid tier, not a hardcoded list
-- ---------------------------------------------------------------------------
-- `plan_tier <> 'free'` rather than an IN list, so adding a paid tier does not
-- silently exclude it from the cron the way the old predicate just did. This
-- mirrors `dailyAutoSync` in src/lib/plans.ts, which is true for every paid
-- family; a future tier that sells *without* auto-sync would need this to
-- become an explicit list again.
DROP INDEX IF EXISTS idx_subscriptions_active_pro;

CREATE INDEX IF NOT EXISTS idx_subscriptions_active_paid
  ON subscriptions(plan_tier, user_id)
  WHERE status IN ('active', 'trialing') AND plan_tier <> 'free';

CREATE OR REPLACE FUNCTION claim_profiles_for_auto_sync(
  p_limit INT DEFAULT 50,
  p_stale_hours INT DEFAULT 20
) RETURNS TABLE (id UUID) AS $$
BEGIN
  RETURN QUERY
  WITH candidate AS (
    SELECT c.id
    FROM profiles c
    JOIN subscriptions s ON s.user_id = c.id
    WHERE s.status IN ('active', 'trialing')
      AND s.plan_tier <> 'free'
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

-- CREATE OR REPLACE preserves the existing ACL, but re-assert it so this
-- migration is safe to run against a database where the function was dropped.
REVOKE ALL ON FUNCTION claim_profiles_for_auto_sync(INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_profiles_for_auto_sync(INT, INT) TO service_role;
