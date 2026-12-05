import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createHmac } from 'crypto';
import { isAuthError, isAuthRetryableFetchError } from '@supabase/supabase-js';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { XApiClient, exchangeCodeForTokens, revokeToken } from '@/lib/x-api/client';
import { validateState, resolveOrigin, OAUTH_STATE_COOKIE, OAUTH_VERIFIER_COOKIE, OAUTH_REDIRECT_COOKIE } from '@/lib/x-api/auth';
import { encryptToken, decryptToken } from '@/lib/crypto/tokens';
import { logAuthEvent, getRequestMeta } from '@/lib/audit';
import { trackGrowthEvent } from '@/lib/growth-events';
import { safeRedirectPath } from '@/lib/safe-redirect';

/**
 * Whether a Supabase Auth error means the service didn't answer, as opposed to
 * answering "no" (wrong password, no such user).
 *
 * The sign-in chain below treats "no" as "try the next password, then sign
 * up". An outage must not take that path: the project being paused or
 * unreachable fails signUp the same way, and the user was told "Unable to
 * sign in" for something that was not theirs to fix.
 *
 *   AuthRetryableFetchError  network failure (status 0) or 502/503/504
 *   AuthUnknownError         a non-JSON response (gateway / paused-project page)
 *   status >= 500            any other server error
 *   status 429               Auth is rate-limiting this server
 *
 * GoTrue answers bad credentials with a JSON 400 (`invalid_credentials`),
 * which is none of the above.
 */
function isAuthServiceFailure(error: unknown): boolean {
  if (!error) return false;
  if (isAuthRetryableFetchError(error)) return true;
  if (!isAuthError(error)) return false;
  if (error.name === 'AuthUnknownError') return true;
  const status = error.status;
  return typeof status === 'number' && (status >= 500 || status === 429);
}

/** Best-effort revocation of a stored (encrypted) token, unless it is the one being kept. */
async function revokeStoredToken(
  encrypted: string | null | undefined,
  kind: 'access_token' | 'refresh_token',
  keep: string
): Promise<void> {
  if (!encrypted) return;
  try {
    const token = decryptToken(encrypted);
    if (token !== keep) await revokeToken(token, kind);
  } catch {
    // Best-effort — never block a login on revoking a token we're discarding.
  }
}

/**
 * GET /api/auth/x/callback
 * Handles OAuth 2.0 callback from X.
 * Exchanges code for tokens, fetches user info, and creates/updates profile.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = resolveOrigin(request);
  const { searchParams } = url;
  const code = searchParams.get('code');
  const state = searchParams.get('state');
  const error = searchParams.get('error');

  // Handle OAuth errors
  if (error) {
    console.error('OAuth error:', error, searchParams.get('error_description'));
    return NextResponse.redirect(`${origin}/login?error=oauth_denied`);
  }

  if (!code || !state) {
    return NextResponse.redirect(`${origin}/login?error=missing_params`);
  }

  const cookieStore = await cookies();
  const storedState = cookieStore.get(OAUTH_STATE_COOKIE)?.value;
  const codeVerifier = cookieStore.get(OAUTH_VERIFIER_COOKIE)?.value;

  // Validate state to prevent CSRF
  if (!storedState || !validateState(state, storedState)) {
    return NextResponse.redirect(`${origin}/login?error=invalid_state`);
  }

  if (!codeVerifier) {
    return NextResponse.redirect(`${origin}/login?error=missing_verifier`);
  }

  // Read post-login redirect before clearing cookies
  const postLoginRedirect = cookieStore.get(OAUTH_REDIRECT_COOKIE)?.value;

  // Clear OAuth cookies
  cookieStore.delete(OAUTH_STATE_COOKIE);
  cookieStore.delete(OAUTH_VERIFIER_COOKIE);
  cookieStore.delete(OAUTH_REDIRECT_COOKIE);

  try {
    const redirectUri = `${origin}/api/auth/x/callback`;

    // Exchange code for tokens
    const tokens = await exchangeCodeForTokens(code, codeVerifier, redirectUri);

    // Fetch user info from X
    const xClient = new XApiClient({ accessToken: tokens.access_token });
    const xUser = await xClient.getMe();

    // Get or create Supabase user using X ID as identifier
    const supabase = await createClient();
    const adminSupabaseAuth = createAdminClient();
    
    // Generate a unique email based on X user ID
    const generatedEmail = `${xUser.id}@x.user.local`;
    
    // Password derivation: use dedicated SUPABASE_AUTH_SECRET (decoupled from token encryption key)
    const authSecret = process.env.SUPABASE_AUTH_SECRET;
    const encryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new Error('TOKEN_ENCRYPTION_KEY is not configured');
    }

    // Current password: derived from SUPABASE_AUTH_SECRET (or falls back to TOKEN_ENCRYPTION_KEY if not set yet)
    const currentKey = authSecret || encryptionKey;
    const currentPassword = createHmac('sha256', currentKey)
      .update(`supabase_auth:${xUser.id}`)
      .digest('base64');

    // Previous password: derived from TOKEN_ENCRYPTION_KEY (for migration when SUPABASE_AUTH_SECRET is newly added)
    const previousPassword = authSecret
      ? createHmac('sha256', encryptionKey).update(`supabase_auth:${xUser.id}`).digest('base64')
      : null;

    // Legacy password for oldest users
    const legacyPassword = `x_${xUser.id}_${encryptionKey.slice(0, 16)}`;

    let userId: string;
    let isNewUser = false;
    const reqMeta = getRequestMeta(request);

    const serviceUnavailable = async (authError: unknown) => {
      console.error('Supabase Auth unavailable during sign-in:', authError);
      await logAuthEvent(null, 'login_failed', {
        ...reqMeta,
        x_username: xUser.username,
        reason: 'service_unavailable',
        error: authError instanceof Error ? authError.message : String(authError),
      });
      return NextResponse.redirect(`${origin}/login?error=service_unavailable`);
    };

    // Try sign-in chain: current password → previous password → legacy password → signup.
    // Each step falls through only on a real "no"; an outage stops the chain.
    const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
      email: generatedEmail,
      password: currentPassword,
    });
    if (isAuthServiceFailure(signInError)) return serviceUnavailable(signInError);

    if (signInData?.user) {
      userId = signInData.user.id;
      await logAuthEvent(userId, 'login', { ...reqMeta, x_username: xUser.username });
    } else if (previousPassword) {
      // Try with TOKEN_ENCRYPTION_KEY-derived password (user created before SUPABASE_AUTH_SECRET)
      const { data: prevSignIn, error: prevSignInError } = await supabase.auth.signInWithPassword({
        email: generatedEmail,
        password: previousPassword,
      });
      if (isAuthServiceFailure(prevSignInError)) return serviceUnavailable(prevSignInError);

      if (prevSignIn?.user) {
        userId = prevSignIn.user.id;
        await adminSupabaseAuth.auth.admin.updateUserById(userId, {
          password: currentPassword,
        });
        await logAuthEvent(userId, 'password_migrated', { ...reqMeta, x_username: xUser.username, migration: 'encryption_key_to_auth_secret' });
        await logAuthEvent(userId, 'login', { ...reqMeta, x_username: xUser.username });
      } else {
        // Try legacy password
        const { data: legacySignIn, error: legacySignInError } = await supabase.auth.signInWithPassword({
          email: generatedEmail,
          password: legacyPassword,
        });
        if (isAuthServiceFailure(legacySignInError)) return serviceUnavailable(legacySignInError);

        if (legacySignIn?.user) {
          userId = legacySignIn.user.id;
          await adminSupabaseAuth.auth.admin.updateUserById(userId, {
            password: currentPassword,
          });
          await logAuthEvent(userId, 'password_migrated', { ...reqMeta, x_username: xUser.username, migration: 'legacy_to_auth_secret' });
          await logAuthEvent(userId, 'login', { ...reqMeta, x_username: xUser.username });
        } else {
          // New user
          const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
            email: generatedEmail,
            password: currentPassword,
            options: { data: { x_user_id: xUser.id, x_username: xUser.username } },
          });

          if (isAuthServiceFailure(signUpError)) return serviceUnavailable(signUpError);
          if (signUpError) {
            console.error('Supabase auth error:', signUpError);
            await logAuthEvent(null, 'login_failed', { ...reqMeta, x_username: xUser.username, error: signUpError.message });
            return NextResponse.redirect(`${origin}/login?error=auth_failed`);
          }

          userId = signUpData.user!.id;
          isNewUser = true;
          await logAuthEvent(userId, 'signup', { ...reqMeta, x_username: xUser.username });
        }
      }
    } else {
      // No SUPABASE_AUTH_SECRET set — try legacy password fallback
      const { data: legacySignIn, error: legacySignInError } = await supabase.auth.signInWithPassword({
        email: generatedEmail,
        password: legacyPassword,
      });
      if (isAuthServiceFailure(legacySignInError)) return serviceUnavailable(legacySignInError);

      if (legacySignIn?.user) {
        userId = legacySignIn.user.id;
        await adminSupabaseAuth.auth.admin.updateUserById(userId, {
          password: currentPassword,
        });
        await logAuthEvent(userId, 'password_migrated', { ...reqMeta, x_username: xUser.username, migration: 'legacy_to_hmac' });
        await logAuthEvent(userId, 'login', { ...reqMeta, x_username: xUser.username });
      } else {
        // New user
        const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
          email: generatedEmail,
          password: currentPassword,
          options: { data: { x_user_id: xUser.id, x_username: xUser.username } },
        });

        if (isAuthServiceFailure(signUpError)) return serviceUnavailable(signUpError);
        if (signUpError) {
          console.error('Supabase auth error:', signUpError);
          await logAuthEvent(null, 'login_failed', { ...reqMeta, x_username: xUser.username, error: signUpError.message });
          return NextResponse.redirect(`${origin}/login?error=auth_failed`);
        }

        userId = signUpData.user!.id;
        isNewUser = true;
        await logAuthEvent(userId, 'signup', { ...reqMeta, x_username: xUser.username });
      }
    }

    // Token replacement is save-then-revoke. Revoking first meant a failed save
    // left the profile holding tokens X had already killed: every sync failed
    // until the user happened to log in again.
    const adminSupabase = createAdminClient();
    const { data: existingProfile } = await adminSupabase
      .from('profiles')
      .select('x_access_token_encrypted, x_refresh_token_encrypted')
      .eq('id', userId)
      .single();

    // Encrypt tokens before storing
    const encryptedAccessToken = encryptToken(tokens.access_token);
    const encryptedRefreshToken = encryptToken(tokens.refresh_token);
    const expiresAt = new Date(Date.now() + tokens.expires_in * 1000).toISOString();

    // Upsert profile with X user info using admin client (bypasses RLS)
    const { error: profileError } = await adminSupabase
      .from('profiles')
      .upsert({
        id: userId,
        x_username: xUser.username,
        x_user_id: xUser.id,
        x_name: xUser.name,
        x_avatar_url: xUser.profile_image_url,
        x_access_token_encrypted: encryptedAccessToken,
        x_refresh_token_encrypted: encryptedRefreshToken,
        x_token_expires_at: expiresAt,
        updated_at: new Date().toISOString(),
      }, {
        onConflict: 'id',
      });

    if (profileError) {
      // Without the new tokens the account can't sync, so this login failed.
      // The old tokens are untouched (nothing was revoked), and the new ones
      // will never be stored, so retire those instead.
      console.error('Profile upsert error:', profileError);
      await logAuthEvent(userId, 'login_failed', {
        ...reqMeta,
        x_username: xUser.username,
        reason: 'profile_save_failed',
        error: profileError.message,
      });
      await Promise.allSettled([
        revokeToken(tokens.access_token, 'access_token'),
        revokeToken(tokens.refresh_token, 'refresh_token'),
      ]);
      // End the session this callback just created; otherwise middleware
      // bounces /login straight to /bookmarks and the error is never shown.
      await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
      return NextResponse.redirect(`${origin}/login?error=callback_failed`);
    }

    // The new tokens are saved — now retire the old ones to stay under X's
    // 3-active-token limit.
    await revokeStoredToken(existingProfile?.x_access_token_encrypted, 'access_token', tokens.access_token);
    await revokeStoredToken(existingProfile?.x_refresh_token_encrypted, 'refresh_token', tokens.refresh_token);

    // Redirect to the stored destination (query string included, e.g. the
    // extension's /bookmarks?auto_sync=true) or default to the Library.
    // safeRedirectPath re-validates: same-origin relative paths only.
    let destination = safeRedirectPath(postLoginRedirect) ?? '/bookmarks';

    // Auto-sync on first login: check if profile has never synced
    const adminForSyncCheck = createAdminClient();
    const { data: syncCheckProfile } = await adminForSyncCheck
      .from('profiles')
      .select('last_sync_at')
      .eq('id', userId)
      .single();

    if (!syncCheckProfile?.last_sync_at && destination === '/bookmarks') {
      destination = '/bookmarks?auto_sync=true';
    }

    if (isNewUser) {
      await trackGrowthEvent('signup_completed', { request, userId });
    }

    return NextResponse.redirect(`${origin}${destination}`);

  } catch (err) {
    console.error('OAuth callback error:', err);
    await logAuthEvent(null, 'login_failed', {
      ...getRequestMeta(request),
      error: err instanceof Error ? err.message : 'Unknown error',
    });
    return NextResponse.redirect(`${origin}/login?error=callback_failed`);
  }
}
