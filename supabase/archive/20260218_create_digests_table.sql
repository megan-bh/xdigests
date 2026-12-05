CREATE TABLE digests (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  digest_date date NOT NULL DEFAULT CURRENT_DATE,
  bookmark_ids uuid[] NOT NULL,
  created_at timestamptz DEFAULT now(),
  UNIQUE(user_id, digest_date)
);

CREATE INDEX idx_digests_user_date ON digests(user_id, digest_date DESC);

ALTER TABLE digests ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can read own digests"
  ON digests FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own digests"
  ON digests FOR INSERT
  WITH CHECK (auth.uid() = user_id);
