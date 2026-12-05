-- Category Briefs: AI-synthesized cheat sheets for bookmark categories
CREATE TABLE category_briefs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category_id UUID NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  content JSONB NOT NULL,
  bookmark_count_at_generation INT NOT NULL,
  bookmark_ids UUID[] NOT NULL,
  model TEXT NOT NULL DEFAULT 'grok-4-1-fast',
  tokens_used INT,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(category_id)
);

ALTER TABLE category_briefs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can read own briefs" ON category_briefs
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own briefs" ON category_briefs
  FOR INSERT WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own briefs" ON category_briefs
  FOR UPDATE USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own briefs" ON category_briefs
  FOR DELETE USING (auth.uid() = user_id);

CREATE INDEX idx_category_briefs_category ON category_briefs(category_id);
CREATE INDEX idx_category_briefs_user ON category_briefs(user_id);
