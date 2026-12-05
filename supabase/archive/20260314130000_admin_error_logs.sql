-- Add is_admin flag to profiles
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_admin boolean NOT NULL DEFAULT false;

-- Error logs table for admin monitoring
CREATE TABLE error_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL,           -- e.g. 'sync', 'studio', 'search', 'auth'
  message text NOT NULL,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  metadata jsonb,                 -- request details, stack trace, etc.
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Index for admin page queries (recent errors, filter by source)
CREATE INDEX error_logs_created_at ON error_logs (created_at DESC);
CREATE INDEX error_logs_source ON error_logs (source, created_at DESC);

-- RLS: only service role can write, admin users can read
ALTER TABLE error_logs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admin users can read error logs"
  ON error_logs FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM profiles
      WHERE profiles.id = auth.uid()
      AND profiles.is_admin = true
    )
  );

-- Service role inserts (no RLS policy needed — service role bypasses RLS)

-- 1-day cleanup via pg_cron (runs daily at 3:15am UTC)
SELECT cron.schedule(
  'cleanup-error-logs',
  '15 3 * * *',
  $$DELETE FROM error_logs WHERE created_at < NOW() - INTERVAL '1 day'$$
);
