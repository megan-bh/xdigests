-- Contact form submissions.
--
-- Deliberately has NO row-level policies. RLS is enabled, and with no policy
-- the default is deny — so neither `anon` nor `authenticated` can read or write
-- this table through PostgREST. Every path goes through POST /api/contact using
-- the service role, which is where validation and rate limiting live.
--
-- That matters because the landing-page form is public: a table with a public
-- INSERT policy would be an open write endpoint with no throttle in front of it,
-- and a public SELECT would leak every message and email address ever sent.
CREATE TABLE IF NOT EXISTS contact_messages (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Null for landing-page submissions from logged-out visitors.
  user_id    UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  email      TEXT NOT NULL,
  message    TEXT NOT NULL,
  -- 'landing' | 'app' — which form it came from, so replies can carry context.
  source     TEXT NOT NULL DEFAULT 'landing',
  handled    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE contact_messages ENABLE ROW LEVEL SECURITY;

-- The admin view reads newest-first.
CREATE INDEX IF NOT EXISTS idx_contact_messages_created_at
  ON contact_messages(created_at DESC);
