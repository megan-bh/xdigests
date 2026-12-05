-- Embedding failure state.
--
-- A bookmark with `embedding IS NULL` was "pending" forever: a row the API
-- rejects on every call (a malformed input → 4xx) was re-sent on every sync
-- and, worse, failed its whole 100-row batch each time. There was no "failed"
-- state to stop on.
--
--   embedding_attempts       times the embedding API rejected THIS row (only
--                            row-attributable failures count — a transient
--                            outage/429/5xx never charges an attempt, or one
--                            outage would permanently retire a whole library).
--                            embedPendingBookmarks skips rows at the cap
--                            (MAX_EMBEDDING_ATTEMPTS in src/lib/ai/embeddings.ts)
--                            and resets it to 0 once an embedding is written.
--   embedding_last_error_at  last failed attempt of any kind (diagnostics).
--
-- Re-arm rows after fixing a systemic cause:
--   UPDATE bookmarks SET embedding_attempts = 0 WHERE embedding IS NULL;
--
-- Index: the pending query is now
--   user_id = $1 AND embedding IS NULL AND embedding_attempts < cap
-- which idx_bookmarks_needs_embedding (user_id) WHERE embedding IS NULL
-- (migration 20260728120000) still serves — its predicate is implied, and the
-- attempts check is a residual filter over the few capped rows. No new index.
--
-- Idempotent: prod's migration history does not match the repo's. A constant
-- DEFAULT makes the NOT NULL column a metadata-only change (no table rewrite).

ALTER TABLE public.bookmarks
  ADD COLUMN IF NOT EXISTS embedding_attempts SMALLINT NOT NULL DEFAULT 0;

ALTER TABLE public.bookmarks
  ADD COLUMN IF NOT EXISTS embedding_last_error_at TIMESTAMPTZ;
