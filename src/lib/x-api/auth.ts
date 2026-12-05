import { createHash, randomBytes } from 'crypto';

/**
 * OAuth 2.0 PKCE (Proof Key for Code Exchange) utilities.
 * Required for X OAuth 2.0 public clients.
 */

/**
 * Generates a cryptographically secure random state parameter.
 * Used to prevent CSRF attacks in OAuth flow.
 */
export function generateState(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Generates a code verifier for PKCE.
 * Must be between 43-128 characters, URL-safe base64.
 */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Generates a code challenge from the code verifier.
 * Uses SHA-256 hash, base64url encoded (S256 method).
 */
export function generateCodeChallenge(codeVerifier: string): string {
  const hash = createHash('sha256').update(codeVerifier).digest();
  return hash.toString('base64url');
}

/**
 * Generates all PKCE parameters needed for OAuth flow.
 */
export function generatePKCE(): {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
} {
  const state = generateState();
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);

  return { state, codeVerifier, codeChallenge };
}

/**
 * Validates that a state matches the expected value.
 * Returns true if valid, false if potential CSRF attack.
 */
export function validateState(received: string, expected: string): boolean {
  if (!received || !expected) return false;
  
  // Constant-time comparison to prevent timing attacks
  if (received.length !== expected.length) return false;
  
  let result = 0;
  for (let i = 0; i < received.length; i++) {
    result |= received.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  
  return result === 0;
}

/**
 * Cookie names for storing OAuth state during the flow.
 */
export const OAUTH_STATE_COOKIE = 'x_oauth_state';
export const OAUTH_VERIFIER_COOKIE = 'x_oauth_verifier';
export const OAUTH_REDIRECT_COOKIE = 'x_oauth_redirect';

/**
 * Cookie options for secure OAuth state storage.
 */
export const OAUTH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 60 * 10, // 10 minutes
  path: '/',
};

/**
 * Resolves the origin used to build `redirect_uri` and every redirect this
 * flow issues.
 *
 * `x-forwarded-host` is attacker-controllable, and these routes redirect to
 * `${origin}/login?error=...` on every failure path — trusting the header
 * turns that into an open redirect. In production the origin is pinned to
 * NEXT_PUBLIC_APP_URL; headers are only consulted in development, where the
 * port varies and there is no trust boundary to cross.
 */
export function resolveOrigin(request: Request): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (configured) {
    return configured.replace(/\/+$/, '');
  }

  if (process.env.NODE_ENV === 'production') {
    // Fail loudly rather than silently trusting a spoofable header in prod.
    throw new Error('NEXT_PUBLIC_APP_URL must be set in production for OAuth redirects');
  }

  const url = new URL(request.url);
  const proto = request.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '');
  const host = request.headers.get('x-forwarded-host') ?? url.host;
  return `${proto}://${host}`;
}
