-- Auth audit logs for tracking authentication events
-- Retention: 7 days (cleaned up daily via pg_cron)

CREATE TABLE IF NOT EXISTS auth_audit_logs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  metadata JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_created ON auth_audit_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON auth_audit_logs(created_at);

-- RLS
ALTER TABLE auth_audit_logs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can view own audit logs" ON auth_audit_logs FOR SELECT USING (auth.uid() = user_id);

-- 7-day cleanup via pg_cron (runs daily at 3am UTC)
CREATE EXTENSION IF NOT EXISTS pg_cron;
SELECT cron.schedule(
  'cleanup-audit-logs',
  '0 3 * * *',
  $$DELETE FROM auth_audit_logs WHERE created_at < NOW() - INTERVAL '7 days'$$
);
