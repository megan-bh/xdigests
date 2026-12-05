-- CLI session handoff tokens
-- Used by the CLI to pass Supabase session tokens to the web app browser.
-- Tokens are single-use with a 5-minute TTL.

CREATE TABLE IF NOT EXISTS cli_session_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  used BOOLEAN NOT NULL DEFAULT FALSE
);

-- No RLS — this table is only accessed by the admin client on the server
-- and by the CLI via Supabase client with the anon key.
ALTER TABLE cli_session_tokens ENABLE ROW LEVEL SECURITY;

-- Allow insert from authenticated users (CLI pushes tokens after auth)
CREATE POLICY "Authenticated users can insert session tokens"
  ON cli_session_tokens
  FOR INSERT
  TO authenticated
  WITH CHECK (true);

-- Only the service role can read/update (web app server-side)
-- The anon/authenticated role cannot read tokens (prevents token theft)
CREATE POLICY "Service role can manage session tokens"
  ON cli_session_tokens
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Auto-cleanup: delete tokens older than 10 minutes
-- Run via pg_cron if available, otherwise manual cleanup
CREATE OR REPLACE FUNCTION cleanup_expired_cli_tokens()
RETURNS void AS $$
BEGIN
  DELETE FROM cli_session_tokens
  WHERE created_at < NOW() - INTERVAL '10 minutes';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
