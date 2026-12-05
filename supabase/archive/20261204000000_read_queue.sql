-- Read: the daily "5 for today" queue.
--
-- Read/unread already lives on bookmarks.is_read (Done sets it). What the
-- schema could not hold is *which* five were picked today: re-deriving the
-- pick on every visit reshuffles the moment anything in the pool moves (a
-- bookmark marked Done leaves the unread pool, background categorization
-- re-files a row, a sync lands new rows). So the pick is stored once per day,
-- per person, as one small JSON value:
--
--   { "day": "2026-12-04",          -- the reader's local calendar day
--     "ids": ["<uuid>", ...],       -- today's picks in display order (5, +5 per "five more")
--     "later": ["<uuid>", ...],     -- picks the reader deferred today
--     "prev": ["<uuid>", ...] }     -- yesterday's picks, avoided when choosing today's
--
-- Written only by server code with the service role (profiles has no
-- user-facing UPDATE policy since 20260802000000_lock_profile_writes.sql);
-- readable by the owner through the existing SELECT policy.
--
-- Purely additive: one nullable column, no default rewrite, no backfill.

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS read_queue jsonb;

COMMENT ON COLUMN public.profiles.read_queue IS
  'Today''s Read queue: {day, ids, later, prev}. Server-written; see src/lib/read-queue.ts.';
