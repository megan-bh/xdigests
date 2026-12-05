import { describe, it, expect } from 'vitest';
import { sessionCookieOptions, SESSION_MAX_AGE_SECONDS } from '@/lib/supabase/session';

/**
 * These cookies are the whole login session. Getting the write options wrong
 * either signs everyone out early or makes sign-out fail to sign anyone out,
 * and neither shows up in a type check.
 */

// What @supabase/ssr hands to setAll for a normal write vs a sign-out.
const LIBRARY_WRITE = { path: '/', sameSite: 'lax' as const, httpOnly: false, maxAge: 400 * 24 * 60 * 60 };
const LIBRARY_DELETE = { path: '/', sameSite: 'lax' as const, httpOnly: false, maxAge: 0 };

describe('sessionCookieOptions', () => {
  it('is a 30-day window', () => {
    expect(SESSION_MAX_AGE_SECONDS).toBe(2_592_000);
  });

  it("overrides the library's 400-day default down to 30 days", () => {
    const opts = sessionCookieOptions('token-value', LIBRARY_WRITE);
    expect(opts.maxAge).toBe(SESSION_MAX_AGE_SECONDS);
    // The value the library actually wants is far longer, which is the point:
    // passing it through cookieOptions is ignored, so we override it here.
    expect(LIBRARY_WRITE.maxAge).toBeGreaterThan(SESSION_MAX_AGE_SECONDS);
  });

  it('leaves a deletion alone so sign-out actually clears the cookie', () => {
    const opts = sessionCookieOptions('', LIBRARY_DELETE);
    // Not 30 days. Forcing a lifetime onto the delete write would leave the
    // browser holding a cookie the server believes it removed.
    expect(opts.maxAge).toBe(0);
  });

  it('treats maxAge 0 as a deletion even when a value is present', () => {
    expect(sessionCookieOptions('leftover', LIBRARY_DELETE).maxAge).toBe(0);
  });

  it('treats an empty value as a deletion even without maxAge 0', () => {
    expect(sessionCookieOptions('', { path: '/' }).maxAge).toBeUndefined();
  });

  it('never sets httpOnly, which would break the browser client', () => {
    // The browser client reads these out of document.cookie; httpOnly hides
    // them from it and the user appears randomly logged out.
    expect(sessionCookieOptions('v', LIBRARY_WRITE).httpOnly).toBe(false);
    expect(sessionCookieOptions('v', {}).httpOnly).toBeUndefined();
  });

  it('defaults sameSite to lax so the OAuth redirect back from X carries it', () => {
    // 'strict' would drop the cookie on the cross-site return leg of the X
    // OAuth flow, forcing a re-authorize on every login.
    expect(sessionCookieOptions('v', {}).sameSite).toBe('lax');
  });

  it('preserves explicit caller options rather than clobbering them', () => {
    const opts = sessionCookieOptions('v', { ...LIBRARY_WRITE, path: '/custom', domain: 'x.test' });
    expect(opts.path).toBe('/custom');
    expect(opts.domain).toBe('x.test');
  });

  it('is not secure in development, or local http login would break', () => {
    // NODE_ENV is 'test' here, i.e. not production.
    expect(sessionCookieOptions('v', {}).secure).toBe(false);
  });
});
