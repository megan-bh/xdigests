import { SupabaseClient } from '@supabase/supabase-js';
import { decryptToken, encryptToken } from '@/lib/crypto/tokens';
import { refreshAccessToken, revokeToken, XApiError } from '@/lib/x-api/client';
import { logAuthEvent } from '@/lib/audit';
import { logError } from '@/lib/error-logger';
import type { Profile } from '@/types';

/**
 * Every failure in here means the same thing to the user: their X connection
 * can't be used and they need to reconnect. We normalize all of them to an
 * `XApiError(401)` so `classifyXApiError` (sync.ts) maps them to `auth_expired`
 * — the one code that renders the "Reconnect" button. Without this:
 *  - a revoked refresh token returns HTTP 400 `invalid_grant`, not 401, so it
 *    fell through to a generic "Sync failed" with no recovery path;
 *  - a rotated TOKEN_ENCRYPTION_KEY made decryptToken throw a plain Error →
 *    also generic "failed" for every user, with no prompt to re-login.
 */
class TokenAuthError extends XApiError {
  constructor(message: string) {
    super(message, 401);
    this.name = 'TokenAuthError';
  }
}

function decryptOrReauth(encrypted: string): string {
  try {
    return decryptToken(encrypted);
  } catch {
    throw new TokenAuthError('Stored X token could not be decrypted');
  }
}

/** Refresh this long before the stored expiry, so a token can't lapse mid-sync. */
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

/**
 * Whether a stored `x_token_expires_at` means the access token must be
 * refreshed before use. An unknown expiry (NULL, unparseable) counts as
 * expired: it used to skip the refresh entirely, so such a row kept using its
 * access token until X rejected it and the user was told to reconnect, even
 * though a perfectly good refresh token was sitting next to it.
 */
export function tokenNeedsRefresh(
  expiresAt: string | null | undefined,
  now: number = Date.now()
): boolean {
  if (!expiresAt) return true;
  const expiry = new Date(expiresAt).getTime();
  if (Number.isNaN(expiry)) return true;
  return now + REFRESH_BUFFER_MS >= expiry;
}

type TokenColumns = Pick<
  Profile,
  'x_access_token_encrypted' | 'x_refresh_token_encrypted' | 'x_token_expires_at'
>;

/**
 * Ensures the X API access token is fresh.
 * Decrypts the stored token, checks expiration, and refreshes if needed.
 * Returns a valid access token ready for API calls.
 *
 * The refresh write is a compare-and-set on the expiry this call read, and
 * its result decides what happens next:
 *
 *   row updated     → saved; use the new token
 *   0 rows (race)   → another request or a fresh login wrote newer tokens
 *                     first; the row is the truth, so use what it now holds
 *   write error     → the new tokens exist only in this request. X has
 *                     already rotated the refresh token, so throwing would
 *                     waste the one working credential without saving
 *                     anything: use it for this request and report loudly.
 *                     The next refresh surfaces Reconnect if it is needed.
 */
export async function ensureFreshTokens(
  supabase: SupabaseClient,
  userId: string,
  profile: TokenColumns
): Promise<string> {
  if (!profile.x_access_token_encrypted) {
    throw new TokenAuthError('No access token available');
  }

  const accessToken = decryptOrReauth(profile.x_access_token_encrypted);

  if (!tokenNeedsRefresh(profile.x_token_expires_at)) {
    return accessToken;
  }

  if (!profile.x_refresh_token_encrypted) {
    throw new TokenAuthError('No refresh token available');
  }

  try {
    // Re-read profile to get latest tokens (another device may have refreshed)
    const { data: freshProfile } = await supabase
      .from('profiles')
      .select('x_access_token_encrypted, x_refresh_token_encrypted, x_token_expires_at')
      .eq('id', userId)
      .single<TokenColumns>();

    if (
      freshProfile?.x_access_token_encrypted &&
      !tokenNeedsRefresh(freshProfile.x_token_expires_at)
    ) {
      // Another device already refreshed — use the newer token
      return decryptOrReauth(freshProfile.x_access_token_encrypted);
    }

    // The expiry the compare-and-set below must still find. The re-read is
    // newer than the caller's snapshot when it succeeded.
    const seenExpiry = freshProfile
      ? freshProfile.x_token_expires_at
      : profile.x_token_expires_at;

    // Revoke old access token before refreshing to stay under X's 3-active-token limit
    try {
      await revokeToken(accessToken, 'access_token');
    } catch {
      // Best-effort revocation
    }

    const refreshToken = decryptOrReauth(
      (freshProfile?.x_refresh_token_encrypted || profile.x_refresh_token_encrypted)!
    );

    let newTokens;
    try {
      newTokens = await refreshAccessToken(refreshToken);
    } catch (refreshErr) {
      // X returns 400 invalid_grant for a revoked/expired refresh token
      // (not 401). Normalize to 401 so the user is prompted to reconnect
      // rather than hitting a generic, actionless "Sync failed".
      const status = refreshErr instanceof XApiError ? refreshErr.status : 0;
      if (status === 400 || status === 401 || status === 403) {
        throw new TokenAuthError('X refresh token is expired or revoked');
      }
      throw refreshErr; // transient (429/5xx/network) — let backoff handle it
    }

    // Only update if no other device refreshed in the meantime. A NULL expiry
    // never satisfies `lte`, so it is matched with `is null` instead.
    const write = supabase
      .from('profiles')
      .update({
        x_access_token_encrypted: encryptToken(newTokens.access_token),
        x_refresh_token_encrypted: encryptToken(newTokens.refresh_token),
        x_token_expires_at: new Date(Date.now() + newTokens.expires_in * 1000).toISOString(),
      })
      .eq('id', userId);
    const { data: written, error: writeError } = await (seenExpiry
      ? write.lte('x_token_expires_at', new Date(seenExpiry).toISOString())
      : write.is('x_token_expires_at', null)
    ).select('id');

    if (writeError) {
      await logError('auth', 'Refreshed X tokens could not be saved', {
        userId,
        metadata: { error: writeError.message },
      });
      await logAuthEvent(userId, 'token_refresh_failed', {
        stage: 'save',
        error: writeError.message,
      });
      return newTokens.access_token;
    }

    if (!written || written.length === 0) {
      // Lost the race. Don't revoke our pair: revoking a refresh token can
      // take down every token from the same grant, the winner's included.
      const { data: winner } = await supabase
        .from('profiles')
        .select('x_access_token_encrypted, x_refresh_token_encrypted, x_token_expires_at')
        .eq('id', userId)
        .single<TokenColumns>();

      await logAuthEvent(userId, 'token_refresh', { outcome: 'lost_race' });
      if (winner?.x_access_token_encrypted && !tokenNeedsRefresh(winner.x_token_expires_at)) {
        return decryptOrReauth(winner.x_access_token_encrypted);
      }
      // Couldn't see the winner's token; ours is valid right now.
      return newTokens.access_token;
    }

    await logAuthEvent(userId, 'token_refresh');
    return newTokens.access_token;
  } catch (err) {
    await logAuthEvent(userId, 'token_refresh_failed', {
      error: err instanceof Error ? err.message : 'Unknown error',
    });
    throw err;
  }
}
