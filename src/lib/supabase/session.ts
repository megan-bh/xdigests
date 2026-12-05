import type { CookieOptions } from '@supabase/ssr';

/**
 * Session cookie policy — one definition shared by every Supabase client.
 *
 * Target: a user who signs in with X stays signed in for 30 days, and the
 * window slides forward every time they come back. Only someone who disappears
 * for a full 30 days is asked to authorize again.
 *
 * Two things are worth knowing before touching this:
 *
 * 1. `@supabase/ssr` IGNORES `cookieOptions.maxAge`. Both its browser and
 *    server storage adapters build the write options as
 *    `{...DEFAULT_COOKIE_OPTIONS, ...cookieOptions, maxAge: DEFAULT.maxAge}` —
 *    the hardcoded 400 days always wins (see node_modules/@supabase/ssr
 *    /dist/main/cookies.js). Passing maxAge through `cookieOptions` looks like
 *    it works and does nothing. The only place it can actually be set is inside
 *    our own `setAll`, which is why this helper exists and why it is applied
 *    there rather than at client construction.
 *
 * 2. The cookie is only a client-side hint. What really decides whether a
 *    session survives is the refresh token, whose lifetime lives in Supabase
 *    project settings (Authentication → Sessions). A 30-day cookie cannot keep
 *    a user signed in if the project times sessions out sooner, and cannot log
 *    them out if it never expires refresh tokens. Both halves have to agree.
 */
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

/**
 * Applies the session policy to one cookie write.
 *
 * `value` matters: `@supabase/ssr` signs a user out by writing an empty value
 * with `maxAge: 0`. Forcing 30 days onto that would make sign-out silently
 * fail — the browser would keep a cookie the server thinks it deleted — so
 * deletions are passed through untouched.
 */
export function sessionCookieOptions(
  value: string,
  options: CookieOptions | undefined
): CookieOptions {
  const isDeletion = value === '' || options?.maxAge === 0;
  if (isDeletion) return options ?? {};

  return {
    ...options,
    maxAge: SESSION_MAX_AGE_SECONDS,
    sameSite: options?.sameSite ?? 'lax',
    // Never set httpOnly: the browser client reads these cookies out of
    // document.cookie to hydrate and refresh the session. Making them
    // httpOnly breaks client-side auth in a way that looks like a random
    // logout, which is exactly what this file is trying to eliminate.
    secure: options?.secure ?? process.env.NODE_ENV === 'production',
  };
}
