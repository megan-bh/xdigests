import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureFreshTokens, tokenNeedsRefresh } from '@/lib/x-api/token-refresh';

/**
 * Regressions in ensureFreshTokens:
 *  1. A NULL `x_token_expires_at` skipped the refresh entirely, so the row
 *     kept using its access token until X rejected it — even with a good
 *     refresh token sitting next to it. Unknown expiry now means "refresh".
 *  2. The compare-and-set write of the refreshed tokens was never checked.
 *     A failed write was reported as a successful refresh; a lost race
 *     returned this request's tokens while the row held another request's.
 */

const mocks = vi.hoisted(() => ({
  refreshAccessToken: vi.fn(),
  revokeToken: vi.fn(),
  logAuthEvent: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('@/lib/x-api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x-api/client')>()),
  refreshAccessToken: mocks.refreshAccessToken,
  revokeToken: mocks.revokeToken,
}));

vi.mock('@/lib/crypto/tokens', () => ({
  encryptToken: (t: string) => `enc:${t}`,
  decryptToken: (t: string) => t.replace(/^enc:/, ''),
}));

vi.mock('@/lib/audit', () => ({ logAuthEvent: mocks.logAuthEvent }));
vi.mock('@/lib/error-logger', () => ({ logError: mocks.logError }));

const USER = 'user-123';
const HOUR = 3_600_000;

type Row = {
  x_access_token_encrypted: string | null;
  x_refresh_token_encrypted: string | null;
  x_token_expires_at: string | null;
};

/**
 * A profiles table that answers reads from a queue of rows and records the
 * filter chain of every update. `writeResult` is what the update resolves to.
 */
function fakeDb(reads: Row[], writeResult: { data: unknown; error: unknown }) {
  const updates: Array<{ payload: Record<string, unknown>; filters: Array<[string, unknown[]]> }> = [];
  const client = {
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => {
            const row = reads.length > 1 ? reads.shift()! : reads[0];
            return { data: row ?? null, error: row ? null : { message: 'not found' } };
          },
        }),
      }),
      update: (payload: Record<string, unknown>) => {
        const entry = { payload, filters: [] as Array<[string, unknown[]]> };
        updates.push(entry);
        const chain = {
          eq: (...a: unknown[]) => { entry.filters.push(['eq', a]); return chain; },
          lte: (...a: unknown[]) => { entry.filters.push(['lte', a]); return chain; },
          is: (...a: unknown[]) => { entry.filters.push(['is', a]); return chain; },
          select: (...a: unknown[]) => { entry.filters.push(['select', a]); return chain; },
          then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
            Promise.resolve(writeResult).then(resolve, reject),
        };
        return chain;
      },
    }),
  };
  return { client: client as never, updates };
}

const expiringSoon = () => new Date(Date.now() + 60_000).toISOString();
const freshExpiry = () => new Date(Date.now() + 2 * HOUR).toISOString();

describe('ensureFreshTokens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.revokeToken.mockResolvedValue(undefined);
    mocks.refreshAccessToken.mockResolvedValue({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 7200,
    });
  });

  it('refreshes a token whose expiry is unknown (NULL)', async () => {
    const stored: Row = {
      x_access_token_encrypted: 'enc:old-access',
      x_refresh_token_encrypted: 'enc:old-refresh',
      x_token_expires_at: null,
    };
    const db = fakeDb([stored], { data: [{ id: USER }], error: null });

    const token = await ensureFreshTokens(db.client, USER, stored);

    expect(mocks.refreshAccessToken).toHaveBeenCalledWith('old-refresh');
    expect(token).toBe('new-access');
    // The compare-and-set must be able to match a NULL expiry.
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].filters).toContainEqual(['is', ['x_token_expires_at', null]]);
    expect(mocks.logAuthEvent).toHaveBeenCalledWith(USER, 'token_refresh');
  });

  it('does not report a failed save as a successful refresh', async () => {
    const stored: Row = {
      x_access_token_encrypted: 'enc:old-access',
      x_refresh_token_encrypted: 'enc:old-refresh',
      x_token_expires_at: expiringSoon(),
    };
    const db = fakeDb([stored], { data: null, error: { message: 'connection reset' } });

    const token = await ensureFreshTokens(db.client, USER, stored);

    // X already rotated the refresh token, so the new access token is the
    // only working credential — this request still gets it.
    expect(token).toBe('new-access');
    expect(mocks.logError).toHaveBeenCalledWith(
      'auth',
      expect.stringMatching(/could not be saved/),
      expect.objectContaining({ userId: USER })
    );
    expect(mocks.logAuthEvent).toHaveBeenCalledWith(
      USER,
      'token_refresh_failed',
      expect.objectContaining({ stage: 'save' })
    );
    expect(mocks.logAuthEvent).not.toHaveBeenCalledWith(USER, 'token_refresh');
  });

  it('uses the stored winner when another request refreshed first', async () => {
    const stored: Row = {
      x_access_token_encrypted: 'enc:old-access',
      x_refresh_token_encrypted: 'enc:old-refresh',
      x_token_expires_at: expiringSoon(),
    };
    const winner: Row = {
      x_access_token_encrypted: 'enc:winner-access',
      x_refresh_token_encrypted: 'enc:winner-refresh',
      x_token_expires_at: freshExpiry(),
    };
    // 1st read (pre-refresh) still shows the old row; the CAS then matches 0
    // rows; the 2nd read shows what the winner wrote.
    const db = fakeDb([stored, winner], { data: [], error: null });

    const token = await ensureFreshTokens(db.client, USER, stored);

    expect(token).toBe('winner-access');
    expect(db.updates[0].filters).toContainEqual(['lte', ['x_token_expires_at', stored.x_token_expires_at]]);
    // Never revoke our pair on a lost race: revoking a refresh token can take
    // down every token of the grant, the winner's included.
    expect(mocks.revokeToken).not.toHaveBeenCalledWith('new-refresh', expect.anything());
    expect(mocks.revokeToken).not.toHaveBeenCalledWith('new-access', expect.anything());
  });

  it('a won compare-and-set saves and returns the new token', async () => {
    const stored: Row = {
      x_access_token_encrypted: 'enc:old-access',
      x_refresh_token_encrypted: 'enc:old-refresh',
      x_token_expires_at: expiringSoon(),
    };
    const db = fakeDb([stored], { data: [{ id: USER }], error: null });

    const token = await ensureFreshTokens(db.client, USER, stored);

    expect(token).toBe('new-access');
    expect(db.updates[0].payload).toMatchObject({
      x_access_token_encrypted: 'enc:new-access',
      x_refresh_token_encrypted: 'enc:new-refresh',
    });
    expect(mocks.logAuthEvent).toHaveBeenCalledWith(USER, 'token_refresh');
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it('leaves a token that is not near expiry alone', async () => {
    const stored: Row = {
      x_access_token_encrypted: 'enc:old-access',
      x_refresh_token_encrypted: 'enc:old-refresh',
      x_token_expires_at: freshExpiry(),
    };
    const db = fakeDb([stored], { data: [], error: null });

    expect(await ensureFreshTokens(db.client, USER, stored)).toBe('old-access');
    expect(mocks.refreshAccessToken).not.toHaveBeenCalled();
    expect(db.updates).toHaveLength(0);
  });
});

describe('tokenNeedsRefresh', () => {
  const now = Date.parse('2026-11-10T12:00:00.000Z');

  it('treats an unknown expiry as needing a refresh', () => {
    expect(tokenNeedsRefresh(null, now)).toBe(true);
    expect(tokenNeedsRefresh(undefined, now)).toBe(true);
    expect(tokenNeedsRefresh('not a date', now)).toBe(true);
  });

  it('refreshes inside the 5-minute buffer, not before it', () => {
    expect(tokenNeedsRefresh('2026-11-10T12:04:59.000Z', now)).toBe(true);
    expect(tokenNeedsRefresh('2026-11-10T12:05:01.000Z', now)).toBe(false);
    expect(tokenNeedsRefresh('2026-11-10T11:00:00.000Z', now)).toBe(true);
  });
});
