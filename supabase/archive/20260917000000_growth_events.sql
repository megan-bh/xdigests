-- Minimal, privacy-conscious acquisition and activation funnel.
-- This deliberately stores event metadata/counts, never bookmark content,
-- search queries, OAuth tokens, or raw IP addresses.
CREATE TABLE growth_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_name TEXT NOT NULL CHECK (event_name IN (
    'oauth_started',
    'signup_completed',
    'bookmark_import_completed',
    'first_search_submitted',
    'first_studio_answered'
  )),
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  source TEXT,
  campaign TEXT,
  referrer_host TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE growth_events ENABLE ROW LEVEL SECURITY;

CREATE INDEX idx_growth_events_name_created_at
  ON growth_events (event_name, created_at DESC);
CREATE INDEX idx_growth_events_user_created_at
  ON growth_events (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;
