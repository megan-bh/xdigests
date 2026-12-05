-- Account-level dismissal for the import notice (the violet banner on /bookmarks).
--
-- Dismissal used to live only in localStorage, which makes the banner a
-- per-browser nag: a paying user who closed it on their laptop still gets it on
-- their phone, forever, because the condition behind it (a Pro library sitting
-- at its 500 ceiling) is a permanent state rather than an event.
--
-- Free keeps the standing banner — the plan cap IS the upsell, and it's the
-- strongest upgrade moment in the product. For paid tiers it is a one-time
-- notice, so the dismissal has to outlive the browser.
--
-- Stores the dismissed VARIANT, not a boolean/timestamp: the same banner slot
-- shows two different messages ('plan_cap' = your plan's storage ceiling is in
-- the way, 'deep_import' = you're Premium, install the extension). A single
-- flag would let a Pro user's dismissal swallow the install prompt they need
-- after upgrading — which is the one variant that's actually actionable.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS import_notice_dismissed TEXT;

ALTER TABLE profiles
  DROP CONSTRAINT IF EXISTS profiles_import_notice_dismissed_check;

ALTER TABLE profiles
  ADD CONSTRAINT profiles_import_notice_dismissed_check
  CHECK (import_notice_dismissed IS NULL OR import_notice_dismissed IN ('plan_cap', 'deep_import'));
