-- Pricing Tiers Migration: Stripe → Dodo Payments
-- Adds plan_tier, sync_usage tracking, archive_purchases

-- 1. Add plan_tier to subscriptions
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_tier TEXT DEFAULT 'free'
  CHECK (plan_tier IN ('free', 'casual', 'power', 'pro_annual'));

-- 2. Drop Stripe-specific columns and rename to Dodo
ALTER TABLE subscriptions DROP COLUMN IF EXISTS stripe_price_id;

-- Rename stripe columns to dodo (safe: checks if old column exists)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'subscriptions' AND column_name = 'stripe_customer_id') THEN
    ALTER TABLE subscriptions RENAME COLUMN stripe_customer_id TO dodo_customer_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'subscriptions' AND column_name = 'stripe_subscription_id') THEN
    ALTER TABLE subscriptions RENAME COLUMN stripe_subscription_id TO dodo_subscription_id;
  END IF;
END $$;

-- Drop old Stripe index and create Dodo index
DROP INDEX IF EXISTS idx_subscriptions_stripe_customer_id;
CREATE INDEX IF NOT EXISTS idx_subscriptions_dodo_customer_id ON subscriptions(dodo_customer_id);

-- 3. Sync usage tracking table
CREATE TABLE IF NOT EXISTS sync_usage (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  bookmarks_synced INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, period_start)
);

CREATE INDEX IF NOT EXISTS idx_sync_usage_user_period ON sync_usage(user_id, period_start);

ALTER TABLE sync_usage ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own sync usage" ON sync_usage
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Service role can manage sync usage" ON sync_usage
  FOR ALL USING (auth.role() = 'service_role');

-- Atomic increment function for sync usage
CREATE OR REPLACE FUNCTION increment_sync_usage(
  p_user_id UUID,
  p_period_start DATE,
  p_count INT
) RETURNS VOID AS $$
BEGIN
  INSERT INTO sync_usage (user_id, period_start, bookmarks_synced)
  VALUES (p_user_id, p_period_start, p_count)
  ON CONFLICT (user_id, period_start)
  DO UPDATE SET
    bookmarks_synced = sync_usage.bookmarks_synced + p_count,
    updated_at = NOW();
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 4. Archive purchases table
CREATE TABLE IF NOT EXISTS archive_purchases (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  dodo_payment_id TEXT UNIQUE,
  package_id TEXT NOT NULL,
  bookmark_limit INT NOT NULL,
  amount_cents INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed', 'refunded')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_archive_purchases_user ON archive_purchases(user_id);
CREATE INDEX IF NOT EXISTS idx_archive_purchases_status ON archive_purchases(user_id, status);

ALTER TABLE archive_purchases ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own archive purchases" ON archive_purchases
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Service role can manage archive purchases" ON archive_purchases
  FOR ALL USING (auth.role() = 'service_role');

-- Trigger for updated_at on new tables
CREATE TRIGGER update_sync_usage_updated_at
  BEFORE UPDATE ON sync_usage
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_archive_purchases_updated_at
  BEFORE UPDATE ON archive_purchases
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
