import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression: the X OAuth callback revoked the profile's old X tokens BEFORE
 * saving the new ones, and a failed save was logged and ignored ("Continuing
 * despite profile error..."). The profile was left holding tokens X had just
 * killed, so every sync failed until the user happened to log in again — and
 * they were sent into the app as if sign-in had worked. Now the new tokens
 * are saved first; a failed save ends the login with `callback_failed` and
 * leaves the old tokens untouched, and only a successful save revokes them.
 */

const ROUTE = '@/app/api/auth/x/callback/route';

const mocks = vi.hoisted(() => ({
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  signOut: vi.fn(),
  updateUserById: vi.fn(),
  upsert: vi.fn(),
  revokeToken: vi.fn(),
  exchangeCodeForTokens: vi.fn(),
  logAuthEvent: vi.fn(),
  existingTokens: null as Record<string, string> | null,
  /** The post-login destination cookie set by /api/auth/x, if any. */
  redirectCookie: null as string | null,
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => {
      const values: Record<string, string> = {
        x_oauth_state: 'state-1',
        x_oauth_verifier: 'verifier-1',
        ...(mocks.redirectCookie ? { x_oauth_redirect: mocks.redirectCookie } : {}),
      };
      return values[name] ? { value: values[name] } : undefined;
    },
    delete: vi.fn(),
  })),
}));

vi.mock('@/lib/x-api/auth', () => ({
  validateState: () => true,
  resolveOrigin: () => 'https://app.test',
  OAUTH_STATE_COOKIE: 'x_oauth_state',
  OAUTH_VERIFIER_COOKIE: 'x_oauth_verifier',
  OAUTH_REDIRECT_COOKIE: 'x_oauth_redirect',
}));

vi.mock('@/lib/x-api/client', () => ({
  exchangeCodeForTokens: mocks.exchangeCodeForTokens,
  revokeToken: mocks.revokeToken,
  XApiClient: class {
    async getMe() {
      return { id: '42', username: 'reader', name: 'Reader', profile_image_url: 'https://img.test/a.png' };
    }
  },
}));

vi.mock('@/lib/crypto/tokens', () => ({
  encryptToken: (t: string) => `enc:${t}`,
  decryptToken: (t: string) => t.replace(/^enc:/, ''),
}));

vi.mock('@/lib/audit', () => ({
  logAuthEvent: mocks.logAuthEvent,
  getRequestMeta: () => ({}),
}));

vi.mock('@/lib/growth-events', () => ({ trackGrowthEvent: vi.fn(async () => {}) }));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: {
      signInWithPassword: mocks.signInWithPassword,
      signUp: mocks.signUp,
      signOut: mocks.signOut,
    },
  })),
  createAdminClient: vi.fn(() => ({
    auth: { admin: { updateUserById: mocks.updateUserById } },
    from: vi.fn(() => ({
      select: vi.fn((cols: string) => ({
        eq: vi.fn(() => ({
          single: vi.fn(async () =>
            cols.includes('x_access_token_encrypted')
              ? { data: mocks.existingTokens, error: null }
              : { data: { last_sync_at: '2026-11-01T00:00:00.000Z' }, error: null }
          ),
        })),
      })),
      upsert: mocks.upsert,
    })),
  })),
}));

function callback() {
  return new Request('https://app.test/api/auth/x/callback?code=code-1&state=state-1');
}

describe('GET /api/auth/x/callback — token replacement is save-then-revoke', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('SUPABASE_AUTH_SECRET', 'auth-secret');
    mocks.exchangeCodeForTokens.mockResolvedValue({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 7200,
    });
    mocks.signInWithPassword.mockResolvedValue({
      data: { user: { id: 'user-123' }, session: {} },
      error: null,
    });
    mocks.signOut.mockResolvedValue({ error: null });
    mocks.revokeToken.mockResolvedValue(undefined);
    mocks.existingTokens = {
      x_access_token_encrypted: 'enc:old-access',
      x_refresh_token_encrypted: 'enc:old-refresh',
    };
    mocks.redirectCookie = null;
  });

  it('a failed token save fails the login and leaves the old tokens alive', async () => {
    mocks.upsert.mockResolvedValue({ error: { message: 'database unavailable' } });
    const { GET } = await import(ROUTE);

    const res = await GET(callback());

    expect(res.headers.get('location')).toBe('https://app.test/login?error=callback_failed');
    // The profile still holds the old tokens, so they must not be revoked.
    expect(mocks.revokeToken).not.toHaveBeenCalledWith('old-access', expect.anything());
    expect(mocks.revokeToken).not.toHaveBeenCalledWith('old-refresh', expect.anything());
    // The session this callback created is ended, or middleware would bounce
    // /login → /bookmarks and hide the error.
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('revokes the old tokens only after the new ones are saved', async () => {
    mocks.upsert.mockResolvedValue({ error: null });
    const { GET } = await import(ROUTE);

    const res = await GET(callback());

    expect(res.headers.get('location')).toBe('https://app.test/bookmarks');
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user-123',
        x_access_token_encrypted: 'enc:new-access',
        x_refresh_token_encrypted: 'enc:new-refresh',
      }),
      { onConflict: 'id' }
    );
    expect(mocks.revokeToken).toHaveBeenCalledWith('old-access', 'access_token');
    expect(mocks.revokeToken).toHaveBeenCalledWith('old-refresh', 'refresh_token');

    const saved = mocks.upsert.mock.invocationCallOrder[0];
    for (const order of mocks.revokeToken.mock.invocationCallOrder) {
      expect(order).toBeGreaterThan(saved);
    }
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it('a revocation failure after a successful save does not block the login', async () => {
    mocks.upsert.mockResolvedValue({ error: null });
    mocks.revokeToken.mockRejectedValue(new Error('X revoke endpoint down'));
    const { GET } = await import(ROUTE);

    const res = await GET(callback());

    expect(res.headers.get('location')).toBe('https://app.test/bookmarks');
  });

  it('lands on the stored destination with its query string (the extension’s auto_sync link)', async () => {
    mocks.upsert.mockResolvedValue({ error: null });
    mocks.redirectCookie = '/bookmarks?auto_sync=true';
    const { GET } = await import(ROUTE);

    const res = await GET(callback());

    expect(res.headers.get('location')).toBe('https://app.test/bookmarks?auto_sync=true');
  });

  it('never follows a stored destination off the site', async () => {
    mocks.upsert.mockResolvedValue({ error: null });
    const { GET } = await import(ROUTE);
    for (const evil of ['//evil.example', '/\\evil.example', 'https://evil.example/x', '/\t/evil.example']) {
      mocks.redirectCookie = evil;
      const res = await GET(callback());
      expect(res.headers.get('location')).toBe('https://app.test/bookmarks');
    }
  });
});
