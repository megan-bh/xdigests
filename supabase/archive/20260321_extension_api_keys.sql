-- Extension API keys for Chrome extension authentication
CREATE TABLE extension_api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  name TEXT DEFAULT 'Default',
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

-- Fast lookup by hash (only active keys)
CREATE INDEX idx_ext_keys_hash ON extension_api_keys(key_hash) WHERE revoked_at IS NULL;
CREATE INDEX idx_ext_keys_user ON extension_api_keys(user_id) WHERE revoked_at IS NULL;

-- RLS: users manage their own keys
ALTER TABLE extension_api_keys ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own keys"
  ON extension_api_keys FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own keys"
  ON extension_api_keys FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own keys"
  ON extension_api_keys FOR UPDATE
  USING (auth.uid() = user_id);
