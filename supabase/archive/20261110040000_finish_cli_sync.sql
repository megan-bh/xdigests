-- The CLI's way to end a sync, now that it can't write the rows itself.
--
-- 20260802000000_lock_profile_writes.sql removed every user-writable UPDATE on
-- profiles (letting a client write bookmarks_count / last_sync_at bypassed
-- every plan limit), and sync_jobs only has INSERT + SELECT policies. The CLI
-- kept issuing those updates, and they failed silently:
--   * its sync_jobs row stayed 'running', so every web sync for that user got
--     409 "A sync is already in progress" until the 10-minute stale cleanup,
--     and the CLI's own next run hit idx_sync_jobs_one_running_per_user;
--   * profiles never recorded the finished import, so the web app's import
--     phase (src/lib/x-api/sync-phase.ts) stayed `restart` and the next web
--     sync re-paginated the whole library at X-API cost.
--
-- Every effect here can only make the caller's state more honest or stricter,
-- never looser:
--   * acts on auth.uid() only;
--   * releases a job row only by its id, and only the caller's own row;
--   * last_sync_at = now() (it can't be cleared, so a fake "first sync" is impossible);
--   * bookmarks_count is recounted, not trusted from the client;
--   * backfill_complete only moves false → true (reopening a backfill would
--     waive cooldowns and caps; closing one makes later syncs incremental);
--   * usage only increases (it tightens the caller's own monthly allowance).
CREATE OR REPLACE FUNCTION public.finish_cli_sync(
  p_job_id UUID,
  p_succeeded BOOLEAN,
  p_cursor TEXT DEFAULT NULL,
  p_new_bookmarks INTEGER DEFAULT 0,
  p_import_complete BOOLEAN DEFAULT FALSE
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'finish_cli_sync: not authenticated' USING ERRCODE = '42501';
  END IF;

  -- sync_jobs is active-only: a terminal state is a deleted row.
  IF p_job_id IS NOT NULL THEN
    DELETE FROM sync_jobs WHERE id = p_job_id AND user_id = v_uid;
  END IF;

  IF NOT COALESCE(p_succeeded, FALSE) THEN
    RETURN;
  END IF;

  UPDATE profiles SET
    last_sync_at = now(),
    bookmarks_count = (SELECT count(*) FROM bookmarks WHERE user_id = v_uid),
    last_sync_cursor = COALESCE(NULLIF(p_cursor, ''), last_sync_cursor),
    backfill_complete = COALESCE(backfill_complete, FALSE) OR COALESCE(p_import_complete, FALSE),
    sync_resume_token = CASE WHEN p_import_complete THEN NULL ELSE sync_resume_token END,
    sync_resume_token_at = CASE WHEN p_import_complete THEN NULL ELSE sync_resume_token_at END,
    updated_at = now()
  WHERE id = v_uid;

  IF COALESCE(p_new_bookmarks, 0) > 0 THEN
    -- Same period key as the server (src/lib/usage-period.ts): UTC month start.
    PERFORM increment_sync_usage(
      v_uid,
      (date_trunc('month', now() AT TIME ZONE 'utc'))::date,
      p_new_bookmarks,
      0
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.finish_cli_sync(UUID, BOOLEAN, TEXT, INTEGER, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finish_cli_sync(UUID, BOOLEAN, TEXT, INTEGER, BOOLEAN) TO authenticated;
