-- Resilience: durable "initial import finished" marker.
--
-- An interrupted backfill (tab closed >1h so the resume token aged out, or a
-- non-transient error dropped the token) left last_sync_at set with no token,
-- so the next sync silently went incremental and stranded the older, still-
-- API-reachable bookmarks the backfill never got to. runBookmarkSync now treats
-- backfill_complete = false as "restart the backfill", and sets it true only
-- when a run finishes without a resume token pending.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS backfill_complete BOOLEAN NOT NULL DEFAULT false;

-- Existing users who already finished importing (have synced, no resume token
-- pending) are marked complete so this change does not force a needless
-- re-backfill on their next sync. Users mid-resume keep false and continue.
UPDATE profiles
  SET backfill_complete = true
  WHERE last_sync_at IS NOT NULL AND sync_resume_token IS NULL;
