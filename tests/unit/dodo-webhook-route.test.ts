import { createRequire } from 'module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Route-level test of the Dodo webhook: the real handler wiring in
 * src/app/api/dodo/webhook/route.ts, with Dodo's signature layer and Supabase
 * replaced by in-memory fakes. Each case is a delivery-order scenario the old
 * per-event handlers got wrong.
 */

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  handlers: {} as Record<string, (payload: { data: Record<string, unknown> }) => Promise<void>>,
  subscriptions: [] as Row[],
  profiles: [] as Row[],
  profileUpdateError: null as { message: string } | null,
  remote: null as Row | null,
}));

// The route loads these with CommonJS require() (lazy, build-safe), which
// vi.mock does not intercept — so seed Node's require cache instead.
const nodeRequire = createRequire(import.meta.url);
function injectCjs(id: string, exports: unknown) {
  const resolved = nodeRequire.resolve(id);
  nodeRequire.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports } as NodeJS.Module;
}
injectCjs('@dodopayments/nextjs', {
  Webhooks: (config: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(config)) if (typeof v === 'function') state.handlers[k] = v as never;
    return async () => new Response('ok');
  },
});

function fakeTable(name: 'subscriptions' | 'profiles') {
  const filters: Array<[string, unknown]> = [];
  let pendingUpdate: Row | null = null;
  const rows = () => state[name].filter((r) => filters.every(([k, v]) => r[k] === v));
  const q: Record<string, unknown> = {
    select: () => q,
    eq: (k: string, v: unknown) => {
      filters.push([k, v]);
      if (pendingUpdate) {
        if (name === 'profiles' && state.profileUpdateError) return Promise.resolve({ error: state.profileUpdateError });
        rows().forEach((r) => Object.assign(r, pendingUpdate));
        return Promise.resolve({ error: null });
      }
      return q;
    },
    single: () => Promise.resolve({ data: rows()[0] ?? null, error: rows()[0] ? null : { code: 'PGRST116' } }),
    maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
    update: (u: Row) => { pendingUpdate = u; return q; },
    upsert: (row: Row) => {
      const existing = state[name].find((r) => r.user_id === row.user_id);
      if (existing) Object.assign(existing, row);
      else state[name].push({ ...row });
      return Promise.resolve({ error: null });
    },
  };
  return q;
}

injectCjs('@supabase/supabase-js', {
  createClient: () => ({ from: (t: 'subscriptions' | 'profiles') => fakeTable(t) }),
});

vi.mock('@/lib/plans', async (orig) => ({
  ...(await orig<typeof import('@/lib/plans')>()),
  tierForProductId: (id: string) => (id === 'prod_pro_m' ? 'pro_monthly' : null),
}));

vi.mock('@/lib/dodo', async (orig) => ({
  ...(await orig<typeof import('@/lib/dodo')>()),
  getDodoClient: () => ({
    subscriptions: { retrieve: async () => state.remote },
  }),
}));

process.env.DODO_PAYMENTS_WEBHOOK_KEY = 'whsec_test';
const ROUTE = process.env.WEBHOOK_ROUTE_UNDER_TEST ?? '@/app/api/dodo/webhook/route';
const { POST } = await import(/* @vite-ignore */ ROUTE);
// The handler is built lazily on first POST.
await POST(new Request('http://localhost/api/dodo/webhook', { method: 'POST', body: '{}' }));

const sub = (overrides: Row = {}) => ({
  subscription_id: 'sub_1',
  status: 'active',
  product_id: 'prod_pro_m',
  customer: { customer_id: 'cus_1', email: 'x@example.com' },
  metadata: { supabase_user_id: 'user-1' },
  next_billing_date: '2026-12-10T00:00:00Z',
  cancel_at_next_billing_date: false,
  ...overrides,
});

beforeEach(() => {
  state.subscriptions = [];
  state.profiles = [{ id: 'user-1', post_upgrade_syncs: 0, backfill_complete: true }];
  state.profileUpdateError = null;
  state.remote = sub();
});

describe('Dodo webhook route — delivery order', () => {
  it('a late payment.succeeded after a cancellation does not re-activate the plan', async () => {
    state.subscriptions.push({ user_id: 'user-1', dodo_customer_id: 'cus_1', dodo_subscription_id: 'sub_1', status: 'canceled', plan_tier: 'pro_monthly' });
    state.remote = sub({ status: 'cancelled' }); // Dodo's truth right now

    await state.handlers.onPaymentSucceeded({ data: sub() }); // stale event payload

    expect(state.subscriptions[0].status).toBe('canceled');
  });

  it('a cancellation that arrives before the row exists is not lost', async () => {
    state.remote = sub({ status: 'cancelled' });

    await state.handlers.onSubscriptionCancelled({ data: sub({ status: 'cancelled' }) });

    expect(state.subscriptions).toHaveLength(1);
    expect(state.subscriptions[0]).toMatchObject({ user_id: 'user-1', status: 'canceled' });
  });

  it('a failed upgrade write fails the delivery so Dodo retries it', async () => {
    state.profileUpdateError = { message: 'connection reset' };

    await expect(state.handlers.onSubscriptionActive({ data: sub() })).rejects.toThrow();
  });

  it('activation still records the plan and opens the upgrade', async () => {
    await state.handlers.onSubscriptionActive({ data: sub() });

    expect(state.subscriptions[0]).toMatchObject({ user_id: 'user-1', status: 'active', plan_tier: 'pro_monthly' });
    expect(state.profiles[0]).toMatchObject({ post_upgrade_syncs: 4, backfill_complete: false });
  });

  it('a one-time payment (no subscription) is a no-op', async () => {
    await state.handlers.onPaymentSucceeded({ data: { product_id: 'prod_pro_m', customer: { customer_id: 'cus_1' } } });
    expect(state.subscriptions).toHaveLength(0);
  });
});
