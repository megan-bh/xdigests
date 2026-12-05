-- Grace syncs immediately after an upgrade.
--
-- A user who upgrades has just synced on their old plan, so `last_sync_at` is
-- minutes old and the new plan's cooldown refuses them straight away — the
-- worst possible first impression of a plan they just paid for. The webhook
-- sets this to a small allowance on activation; runBookmarkSync spends one per
-- run and skips the cooldown while any remain.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS post_upgrade_syncs INTEGER NOT NULL DEFAULT 0;
