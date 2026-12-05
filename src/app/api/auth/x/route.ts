import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { generatePKCE, resolveOrigin, OAUTH_STATE_COOKIE, OAUTH_VERIFIER_COOKIE, OAUTH_REDIRECT_COOKIE, OAUTH_COOKIE_OPTIONS } from '@/lib/x-api/auth';
import { generateAuthUrl } from '@/lib/x-api/client';
import { trackGrowthEvent } from '@/lib/growth-events';
import { safeRedirectPath } from '@/lib/safe-redirect';

/**
 * GET /api/auth/x
 * Initiates OAuth 2.0 flow with X (Twitter).
 * Generates PKCE parameters and redirects to X authorization.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = resolveOrigin(request);
  const redirectUri = `${origin}/api/auth/x/callback`;

  // Generate PKCE parameters
  const { state, codeVerifier, codeChallenge } = generatePKCE();

  // Store state and verifier in secure cookies
  const cookieStore = await cookies();
  cookieStore.set(OAUTH_STATE_COOKIE, state, OAUTH_COOKIE_OPTIONS);
  cookieStore.set(OAUTH_VERIFIER_COOKIE, codeVerifier, OAUTH_COOKIE_OPTIONS);

  // Store the post-login destination if provided: a same-origin relative path,
  // query string included (no open redirects — see safeRedirectPath).
  const postLoginRedirect = safeRedirectPath(url.searchParams.get('redirect'));
  if (postLoginRedirect) {
    cookieStore.set(OAUTH_REDIRECT_COOKIE, postLoginRedirect, OAUTH_COOKIE_OPTIONS);
  }

  // Generate authorization URL and redirect
  const authUrl = generateAuthUrl(state, codeChallenge, redirectUri);

  await trackGrowthEvent('oauth_started', { request });

  return NextResponse.redirect(authUrl);
}
