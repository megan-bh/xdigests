-- Daily auto-sync is removed as a product feature: syncing is user-initiated
-- (one click) on every plan, and Premium syncs exclusively through the Chrome
-- extension. Drop the cron plumbing so nothing can silently spend X API money.
DROP FUNCTION IF EXISTS claim_profiles_for_auto_sync(INT, INT);
DROP INDEX IF EXISTS idx_subscriptions_active_paid;
ALTER TABLE profiles DROP COLUMN IF EXISTS last_auto_sync_at;
