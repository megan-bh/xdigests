-- Drop log-shaped tables and their pg_cron cleanup jobs.
--
-- Rationale: at ~5K users the per-request auth + error inserts are a real
-- Supabase cost driver with no operational use. Logs now flow to stdout
-- (Railway captures the container output) and Sentry (indexed search,
-- grouping, alerting). See src/lib/audit.ts and src/lib/error-logger.ts.
--
-- Also: sync_jobs is kept but is active-only. Rows are deleted on terminal
-- state by the sync engine; the block below purges any historical junk that
-- accumulated before that change shipped.

-- --- auth_audit_logs ------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cleanup-audit-logs') THEN
    PERFORM cron.unschedule('cleanup-audit-logs');
  END IF;
EXCEPTION WHEN undefined_table THEN
  -- pg_cron not installed; nothing to unschedule.
  NULL;
END $$;

DROP TABLE IF EXISTS auth_audit_logs CASCADE;

-- --- error_logs -----------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cleanup-error-logs') THEN
    PERFORM cron.unschedule('cleanup-error-logs');
  END IF;
EXCEPTION WHEN undefined_table THEN
  NULL;
END $$;

DROP TABLE IF EXISTS error_logs CASCADE;

-- profiles.is_admin was only used by the removed admin errors dashboard.
-- Keep the column (dropping it needs the app roll-out to have landed first)
-- but any future migration can safely remove it if unused.

-- --- sync_jobs: purge historical terminal rows ----------------------------
-- Going forward the sync engine deletes rows on terminal state; this line
-- clears the backlog written before that change shipped.
DELETE FROM sync_jobs
 WHERE status IN ('completed', 'failed')
   AND COALESCE(completed_at, created_at) < NOW() - INTERVAL '1 hour';
