-- Security hardening (Aug 2026 audit).
--
-- Guards (to_regclass / IF EXISTS / DO blocks) make this idempotent and safe on
-- both prod — where the cli_session_tokens feature was never applied, so that
-- table and cleanup_expired_cli_tokens() do not exist — and a fresh rebuild
-- where the 20260405 migration created them first.

-- 1. profiles UPDATE bypass: the "Users can update own profile" policy was
--    row-scoped but column-unrestricted, so any authenticated user could
--    PATCH their own bookmarks_count / last_sync_at / last_sync_cursor via
--    PostgREST. sync.ts trusts those columns as server state — nulling
--    last_sync_at masquerades as a first-time backfill and skips the cooldown,
--    daily cap, monthly cap and library ceiling (free-plan + X-API-spend
--    bypass). The only legitimate user-initiated profile write (library wipe in
--    /api/bookmarks) now goes through the admin client, so no user-writable
--    surface is needed. Every other profile writer already used the service
--    role (sync.ts, token-refresh.ts, extension ingest, the OAuth callback),
--    which bypasses RLS and is unaffected by dropping this policy.
DROP POLICY IF EXISTS "Users can update own profile" ON profiles;

-- profiles.is_admin is unreferenced since the admin dashboard was removed, and
-- was writable through the policy above. Drop it so no future code inherits a
-- self-serve privilege-escalation column.
ALTER TABLE profiles DROP COLUMN IF EXISTS is_admin;

-- 2. cli_session_tokens session fixation: the INSERT policy was
--    WITH CHECK (true) and the table had no user_id, so any authenticated user
--    could mint a handoff row holding their own session tokens under a
--    client-chosen id, then trick a victim into GET /api/auth/cli-session?code=…
--    to be silently logged into the attacker's account. Bind rows to their
--    creator and force a server-generated id. Guarded: prod never applied this
--    table.
DO $cli$
BEGIN
  IF to_regclass('public.cli_session_tokens') IS NOT NULL THEN
    EXECUTE $q$ ALTER TABLE cli_session_tokens
      ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE $q$;
    -- Pre-existing rows have no owner and cannot be safely completed.
    EXECUTE $q$ DELETE FROM cli_session_tokens WHERE user_id IS NULL $q$;
    EXECUTE $q$ ALTER TABLE cli_session_tokens ALTER COLUMN user_id SET NOT NULL $q$;
    EXECUTE $q$ ALTER TABLE cli_session_tokens ALTER COLUMN id SET DEFAULT gen_random_uuid() $q$;
    EXECUTE $q$ DROP POLICY IF EXISTS "Authenticated users can insert session tokens" ON cli_session_tokens $q$;
    EXECUTE $q$ CREATE POLICY "Users insert own handoff tokens" ON cli_session_tokens
      FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id) $q$;
    EXECUTE $q$ CREATE POLICY "Users read own handoff tokens" ON cli_session_tokens
      FOR SELECT TO authenticated USING (auth.uid() = user_id) $q$;
  END IF;
END
$cli$;

-- 3. has_active_subscription() was SECURITY DEFINER with default PUBLIC EXECUTE,
--    making it a billing-status oracle for any user id via PostgREST. It is
--    called from nowhere in the app.
DROP FUNCTION IF EXISTS has_active_subscription(UUID);

-- 4. cleanup_expired_cli_tokens() had PUBLIC EXECUTE — an unauthenticated write
--    primitive on the session-token table. Restrict to the service role.
--    Guarded: absent in prod.
DO $cln$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'cleanup_expired_cli_tokens') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION cleanup_expired_cli_tokens() FROM PUBLIC, anon, authenticated';
  END IF;
END
$cln$;

-- 5. Pin search_path on every SECURITY DEFINER function. Without it, table
--    references resolve against the caller's search_path — not reachable over
--    PostgREST today, but a standing liability for any direct-connection caller
--    and flagged by Supabase's linter (function_search_path_mutable).
DO $sp$
DECLARE fn RECORD;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef  -- SECURITY DEFINER only
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', fn.sig);
  END LOOP;
END
$sp$;
