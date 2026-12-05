-- Studio question quota: a per-plan monthly cap on Studio asks, the cost
-- guard for LLM spend (each question is two model calls; the unbounded tail
-- is the risk, not the average user). Same monthly period row sync uses.
ALTER TABLE sync_usage ADD COLUMN IF NOT EXISTS studio_questions INT NOT NULL DEFAULT 0;

COMMENT ON COLUMN sync_usage.studio_questions IS
  'Studio questions asked this period. Capped per plan (plans.ts '
  'studioMonthlyQuestions); refused attempts are not counted.';

-- Atomic check-and-consume: increments only while under the limit, so two
-- concurrent questions at the boundary cannot both slip through, and a
-- refused question never burns quota.
CREATE OR REPLACE FUNCTION try_consume_studio_question(
  p_user_id UUID,
  p_period_start DATE,
  p_limit INT
) RETURNS BOOLEAN AS $$
DECLARE
  v_ok BOOLEAN := false;
BEGIN
  IF p_limit <= 0 THEN
    RETURN false;
  END IF;

  INSERT INTO sync_usage (user_id, period_start, bookmarks_synced, posts_read, studio_questions)
  VALUES (p_user_id, p_period_start, 0, 0, 1)
  ON CONFLICT (user_id, period_start)
  DO UPDATE SET
    studio_questions = sync_usage.studio_questions + 1,
    updated_at       = NOW()
  WHERE sync_usage.studio_questions < p_limit
  RETURNING true INTO v_ok;

  RETURN COALESCE(v_ok, false);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- SECURITY DEFINER + p_user_id argument: server-side only, or any logged-in
-- user could burn another user's quota through PostgREST.
REVOKE ALL ON FUNCTION try_consume_studio_question(UUID, DATE, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION try_consume_studio_question(UUID, DATE, INT) TO service_role;
