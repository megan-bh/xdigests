-- Re-embed every bookmark after switching the embedding model/provider.
--
-- Why: vectors from different models live in different spaces. Rows embedded
-- by gemini-embedding-001 cannot be compared with query vectors from
-- text-embedding-3-small (src/lib/ai/client.ts), even at the same 768 dims —
-- semantic search would rank nonsense. Flipping the rows back to "needs
-- embedding" makes the app re-embed them with the current model.
--
-- What picks them up: the in-process scheduler's backlog sweep
-- (src/lib/scheduler.ts, every ~10 min) finds users with
-- `embedding IS NULL AND embedding_attempts < 5` and runs embedPendingBookmarks
-- for them; every sync / extension import also kicks it. Until a row is
-- re-embedded, hybrid search simply treats it as keyword-only.
--
-- When: run it ONCE, right after the deploy that switches the provider is
-- live. (Run before, and the old container could re-embed a few rows with the
-- old model in between.)
--
-- Safe to re-run: UPDATE only, no schema change, no deletes. A second run just
-- re-embeds everything again (~$0.01 per 5,000 bookmarks). It bumps
-- bookmarks.updated_at through the existing trigger, exactly as writing the new
-- vector does anyway; nothing in the app orders or filters by that column.
--
-- Columns: embedding / embedding_generated_at (20260728120000),
-- embedding_attempts / embedding_last_error_at (20261110020000). Resetting the
-- attempt counter also re-arms rows the old provider had retired.

UPDATE public.bookmarks
SET embedding = NULL,
    embedding_generated_at = NULL,
    embedding_attempts = 0,
    embedding_last_error_at = NULL
WHERE embedding IS NOT NULL
   OR embedding_attempts <> 0
   OR embedding_last_error_at IS NOT NULL;

-- Check progress afterwards (re-run until pending reaches ~0):
-- SELECT count(*) FILTER (WHERE embedding IS NULL) AS pending,
--        count(*) FILTER (WHERE embedding IS NOT NULL) AS embedded
-- FROM public.bookmarks;
