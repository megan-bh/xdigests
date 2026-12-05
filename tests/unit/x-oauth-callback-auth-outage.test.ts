import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthUnknownError,
} from '@supabase/supabase-js';
import { ERROR_MESSAGES, getErrorMessage } from '@/lib/errors';

/**
 * Regression (the bug that started the Nov 10 session): the callback ignored
 * every `signInWithPassword` error. When Supabase itself was down — project
 * paused, unreachable, a 5xx — each sign-in "failed", the chain fell through
 * to `signUp`, that failed the same way, and the user saw `auth_failed`:
 * "Unable to sign in. Please try again." for an outage that wasn't theirs.
 * Infrastructure failures now stop the chain with `service_unavailable`;
 * a real "wrong password / no such user" still falls through exactly as before.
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
  lastSyncAt: null as string | null,
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => {
      const values: Record<string, string> = {
        x_oauth_state: 'state-1',
        x_oauth_verifier: 'verifier-1',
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
              ? { data: null, error: { code: 'PGRST116' } }
              : { data: { last_sync_at: mocks.lastSyncAt }, error: null }
          ),
        })),
      })),
      upsert: mocks.upsert,
    })),
  })),
}));

const noUser = { data: { user: null, session: null } };
const wrongPassword = () => ({
  ...noUser,
  error: new AuthApiError('Invalid login credentials', 400, 'invalid_credentials'),
});
const signedIn = { data: { user: { id: 'user-123' }, session: {} }, error: null };

function callback() {
  return new Request('https://app.test/api/auth/x/callback?code=code-1&state=state-1');
}

async function run() {
  const { GET } = await import(ROUTE);
  const res = await GET(callback());
  return res.headers.get('location');
}

describe('GET /api/auth/x/callback — Supabase outage vs wrong credentials', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('SUPABASE_AUTH_SECRET', 'auth-secret');
    mocks.lastSyncAt = null;
    mocks.exchangeCodeForTokens.mockResolvedValue({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 7200,
    });
    mocks.upsert.mockResolvedValue({ error: null });
    mocks.updateUserById.mockResolvedValue({ data: {}, error: null });
    mocks.signOut.mockResolvedValue({ error: null });
    mocks.revokeToken.mockResolvedValue(undefined);
    // If an outage leaked through to signUp, it would fail the same way.
    mocks.signUp.mockResolvedValue({
      ...noUser,
      error: new AuthRetryableFetchError('fetch failed', 0),
    });
  });

  it.each([
    ['network failure (project unreachable)', () => new AuthRetryableFetchError('fetch failed', 0)],
    ['503 from the gateway', () => new AuthRetryableFetchError('Service Unavailable', 503)],
    ['500 from GoTrue', () => new AuthApiError('Internal server error', 500, 'unexpected_failure')],
    ['540 project paused', () => new AuthApiError('Project paused', 540, undefined)],
    ['non-JSON error page', () => new AuthUnknownError('Unexpected token <', new SyntaxError('<'))],
    ['auth rate-limiting this server', () => new AuthApiError('Too many requests', 429, 'over_request_rate_limit')],
  ])('%s → service_unavailable, without falling through to signUp', async (_label, makeError) => {
    mocks.signInWithPassword.mockResolvedValue({ ...noUser, error: makeError() });

    expect(await run()).toBe('https://app.test/login?error=service_unavailable');
    expect(mocks.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(mocks.signUp).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('an outage on a later password in the chain also stops it', async () => {
    mocks.signInWithPassword
      .mockResolvedValueOnce(wrongPassword())
      .mockResolvedValueOnce({ ...noUser, error: new AuthRetryableFetchError('fetch failed', 0) });

    expect(await run()).toBe('https://app.test/login?error=service_unavailable');
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  it('an outage at signUp is service_unavailable, not auth_failed', async () => {
    mocks.signInWithPassword.mockResolvedValue(wrongPassword());

    expect(await run()).toBe('https://app.test/login?error=service_unavailable');
    expect(mocks.signUp).toHaveBeenCalledTimes(1);
  });

  it('a real signUp rejection is still auth_failed', async () => {
    mocks.signInWithPassword.mockResolvedValue(wrongPassword());
    mocks.signUp.mockResolvedValue({
      ...noUser,
      error: new AuthApiError('User already registered', 422, 'user_already_exists'),
    });

    expect(await run()).toBe('https://app.test/login?error=auth_failed');
  });

  it('unchanged: a new user (every password wrong) signs up', async () => {
    mocks.signInWithPassword.mockResolvedValue(wrongPassword());
    mocks.signUp.mockResolvedValue({ data: { user: { id: 'new-user' }, session: {} }, error: null });

    expect(await run()).toBe('https://app.test/bookmarks?auto_sync=true');
    // current → previous (TOKEN_ENCRYPTION_KEY) → legacy, then signUp.
    expect(mocks.signInWithPassword).toHaveBeenCalledTimes(3);
    expect(mocks.signUp).toHaveBeenCalledTimes(1);
    expect(mocks.logAuthEvent).toHaveBeenCalledWith('new-user', 'signup', expect.anything());
  });

  it('unchanged: an existing user signs in with the current password', async () => {
    mocks.lastSyncAt = '2026-11-01T00:00:00.000Z';
    mocks.signInWithPassword.mockResolvedValue(signedIn);

    expect(await run()).toBe('https://app.test/bookmarks');
    expect(mocks.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(mocks.signUp).not.toHaveBeenCalled();
    expect(mocks.logAuthEvent).toHaveBeenCalledWith('user-123', 'login', expect.anything());
  });

  it('unchanged: a legacy-password user is migrated and signed in', async () => {
    mocks.lastSyncAt = '2026-11-01T00:00:00.000Z';
    mocks.signInWithPassword
      .mockResolvedValueOnce(wrongPassword())
      .mockResolvedValueOnce(wrongPassword())
      .mockResolvedValueOnce(signedIn);

    expect(await run()).toBe('https://app.test/bookmarks');
    expect(mocks.updateUserById).toHaveBeenCalledWith('user-123', { password: expect.any(String) });
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  it('has user-facing copy for service_unavailable', () => {
    expect(ERROR_MESSAGES.service_unavailable).toBe(
      'xDigests is temporarily unavailable. Please try again in a few minutes.'
    );
    expect(getErrorMessage('service_unavailable')).toBe(ERROR_MESSAGES.service_unavailable);
  });
});
