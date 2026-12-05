import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression: the `library_limit` refusal told every lower-plan user "Your
 * library is full of saved and annotated bookmarks … Unstar or remove some".
 * That is wrong for a user who downgraded and is over the new cap with
 * nothing protected at all — eviction only runs after a completed sync, and
 * this refusal is what stops the sync — and unstarring never lowers the count
 * the check reads. The message now states the numbers, true in every case.
 * Control flow is unchanged (code, status, upgrade flag, zero spend).
 */

const SYNC = '@/lib/x-api/sync';

const state = vi.hoisted(() => ({
  profile: null as Record<string, unknown> | null,
  subscription: null as Record<string, unknown> | null,
  writes: [] as string[],
}));

/** Chainable PostgREST stand-in: every call returns the chain; reads resolve per table. */
function query(table: string) {
  const ops: string[] = [];
  const resolve = async () => {
    if (ops[0] === 'update' || ops[0] === 'insert' || ops[0] === 'delete') {
      state.writes.push(`${ops[0]}:${table}`);
      return { data: null, error: null };
    }
    if (table === 'profiles') return { data: state.profile, error: null };
    if (table === 'subscriptions') return { data: state.subscription, error: null };
    return { data: null, error: null, count: 0 };
  };
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'order', 'limit', 'range']) {
    chain[m] = (..._a: unknown[]) => { ops.push(m); return chain; };
  }
  chain.single = resolve;
  chain.maybeSingle = resolve;
  chain.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => resolve().then(ok, err);
  return chain;
}

vi.mock('@/lib/supabase/server', () => {
  const client = {
    from: (table: string) => query(table),
    rpc: async () => ({ data: null, error: null }),
  };
  return { createAdminClient: () => client, createClient: async () => client };
});
vi.mock('@/lib/x-api/token-refresh', () => ({ ensureFreshTokens: vi.fn(async () => 'token') }));
vi.mock('@/lib/error-logger', () => ({ logError: vi.fn(async () => {}) }));
vi.mock('@/lib/ai/categorize', () => ({
  categorizeUncategorized: vi.fn(async () => ({ processed: 0, errors: 0 })),
}));
vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }));

const clientFactory = vi.fn(() => {
  throw new Error('a refused sync must not build an X client');
});

describe('library_limit refusal message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.writes = [];
    // Cancelled Pro: no entitling subscription, so the account is Free.
    state.subscription = null;
    state.profile = {
      id: 'user-123',
      x_user_id: 'x-user-1',
      x_access_token_encrypted: 'enc-token',
      x_refresh_token_encrypted: 'enc-refresh',
      x_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      last_sync_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      last_sync_cursor: 't1',
      sync_resume_token: null,
      backfill_complete: true,
      // Downgraded from Pro: 4,054 untouched bookmarks, Free keeps 200.
      bookmarks_count: 4054,
    };
  });

  it('tells a downgraded user the truth: over the cap, not "full of saved bookmarks"', async () => {
    const { runBookmarkSync } = await import(SYNC);

    const result = await runBookmarkSync({ userId: 'user-123', clientFactory });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('library_limit');
    expect(result.status).toBe(429);
    expect(result.upgrade).toBe(true);
    expect(result.error).not.toMatch(/saved and annotated/i);
    expect(result.error).not.toMatch(/unstar/i);
    expect(result.error).toContain('4,054');
    expect(result.error).toContain('200');
    expect(result.error).toMatch(/Pro/);
    // Refused before the cooldown, and before anything was written.
    expect(state.writes).toEqual([]);
    expect(clientFactory).not.toHaveBeenCalled();
  });
});
