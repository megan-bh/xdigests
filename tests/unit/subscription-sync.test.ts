import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/plans', async (orig) => {
  const actual = await orig<typeof import('@/lib/plans')>();
  return {
    ...actual,
    tierForProductId: (id: string) =>
      ({ prod_pro_m: 'pro_monthly', prod_prem_y: 'premium_annual' } as Record<string, string>)[id] ?? null,
  };
});

const { adoptionFor, localStatusFor, projectSubscription, reconcileSubscription } = await import(
  '@/lib/billing/subscription-sync'
);
type DodoSub = import('@/lib/billing/subscription-sync').DodoSubscriptionLike;

const NOW = new Date('2026-11-10T12:00:00Z');

function dodoSub(overrides: Partial<DodoSub> = {}): DodoSub {
  return {
    subscription_id: 'sub_1',
    status: 'active',
    product_id: 'prod_pro_m',
    customer: { customer_id: 'cus_1' },
    metadata: { supabase_user_id: 'user-1' },
    next_billing_date: '2026-12-10T00:00:00Z',
    cancel_at_next_billing_date: false,
    cancelled_at: null,
    ...overrides,
  };
}

// --- A tiny in-memory stand-in for the two tables the reconcile touches ---
type Row = Record<string, unknown>;
class FakeDb {
  subscriptions: Row[] = [];
  profiles: Row[] = [{ id: 'user-1', post_upgrade_syncs: 0, backfill_complete: true }];
  profileUpdateError: { message: string } | null = null;

  from = (table: 'subscriptions' | 'profiles') => {
    const filters: Array<[string, unknown]> = [];
    let pendingUpdate: Row | null = null;
    const rows = () => this[table].filter((r) => filters.every(([k, v]) => r[k] === v));
    const q = {
      select: () => q,
      eq: (k: string, v: unknown) => {
        filters.push([k, v]);
        if (pendingUpdate) {
          if (table === 'profiles' && this.profileUpdateError) return Promise.resolve({ error: this.profileUpdateError });
          rows().forEach((r) => Object.assign(r, pendingUpdate));
          return Promise.resolve({ error: null });
        }
        return q;
      },
      maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      update: (u: Row) => { pendingUpdate = u; return q; },
      upsert: (row: Row) => {
        const existing = this[table].find((r) => r.user_id === row.user_id);
        if (existing) Object.assign(existing, row);
        else this[table].push({ ...row });
        return Promise.resolve({ error: null });
      },
    };
    return q;
  }
}

let db: FakeDb;
let remote: DodoSub;
const deps = () => ({ db, retrieve: vi.fn(async () => remote), now: () => NOW });

beforeEach(() => {
  db = new FakeDb();
  remote = dodoSub();
});

describe('localStatusFor', () => {
  it('maps every Dodo status, and refuses to guess on an unknown one', () => {
    expect(localStatusFor('active')).toBe('active');
    expect(localStatusFor('on_hold')).toBe('past_due');
    expect(localStatusFor('cancelled')).toBe('canceled');
    expect(localStatusFor('expired')).toBe('canceled');
    expect(localStatusFor('pending')).toBe('inactive');
    expect(localStatusFor('failed')).toBe('inactive');
    expect(localStatusFor('paused')).toBeNull();
  });
});

describe('projectSubscription', () => {
  it('projects an active subscription', () => {
    expect(projectSubscription(dodoSub(), NOW)).toEqual({
      dodo_subscription_id: 'sub_1',
      dodo_customer_id: 'cus_1',
      plan_tier: 'pro_monthly',
      status: 'active',
      cancel_at_period_end: false,
      canceled_at: null,
      current_period_end: '2026-12-10T00:00:00.000Z',
    });
  });

  it('keeps a scheduled cancellation active until the period ends', () => {
    expect(projectSubscription(dodoSub({ cancel_at_next_billing_date: true }), NOW)).toMatchObject({
      status: 'active',
      cancel_at_period_end: true,
      canceled_at: null,
    });
  });

  it('stamps cancellation from Dodo, falling back to now', () => {
    expect(projectSubscription(dodoSub({ status: 'cancelled', cancelled_at: '2026-11-09T08:00:00Z' }), NOW)).toMatchObject({
      status: 'canceled',
      cancel_at_period_end: true,
      canceled_at: '2026-11-09T08:00:00.000Z',
    });
    expect(projectSubscription(dodoSub({ status: 'expired' }), NOW).canceled_at).toBe(NOW.toISOString());
  });

  it('throws on an unrecognized product or status rather than writing free', () => {
    expect(() => projectSubscription(dodoSub({ product_id: 'prod_mystery' }), NOW)).toThrow(/Unrecognized Dodo product/);
    expect(() => projectSubscription(dodoSub({ status: 'paused' }), NOW)).toThrow(/Unrecognized Dodo subscription status/);
  });

  it('omits current_period_end when Dodo has none, so the stored value survives', () => {
    expect(projectSubscription(dodoSub({ next_billing_date: null }), NOW)).not.toHaveProperty('current_period_end');
  });
});

describe('adoptionFor', () => {
  const incoming = (status: 'active' | 'canceled', isActivation = false) => ({ subscriptionId: 'sub_new', status, isActivation });

  it('writes when nothing is tracked or the same subscription is tracked', () => {
    expect(adoptionFor(null, incoming('canceled'))).toBe('write');
    expect(adoptionFor({ dodo_subscription_id: 'sub_new', status: 'active' }, incoming('canceled'))).toBe('write');
  });

  it('never lets another, non-active subscription clobber the tracked one', () => {
    expect(adoptionFor({ dodo_subscription_id: 'sub_old', status: 'active' }, incoming('canceled'))).toBe('ignore');
  });

  it('lets a fresh activation take over, but not a legacy duplicate renewal', () => {
    expect(adoptionFor({ dodo_subscription_id: 'sub_old', status: 'active' }, incoming('active', true))).toBe('write');
    expect(adoptionFor({ dodo_subscription_id: 'sub_old', status: 'active' }, incoming('active'))).toBe('ignore');
    expect(adoptionFor({ dodo_subscription_id: 'sub_old', status: 'past_due' }, incoming('active'))).toBe('ignore');
  });

  it('heals a dead tracked row with a subscription the user is still paying for', () => {
    expect(adoptionFor({ dodo_subscription_id: 'sub_old', status: 'canceled' }, incoming('active'))).toBe('write');
  });
});

describe('reconcileSubscription — order independence', () => {
  it('a stale payment.succeeded after a cancellation leaves the plan cancelled', async () => {
    // The P0 this replaces: the old handler upserted status 'active' blindly.
    db.subscriptions.push({ user_id: 'user-1', dodo_subscription_id: 'sub_1', status: 'canceled', plan_tier: 'pro_monthly' });
    remote = dodoSub({ status: 'cancelled', cancelled_at: '2026-11-09T08:00:00Z' });

    const result = await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'payment.succeeded' });

    expect(result).toMatchObject({ outcome: 'written', status: 'canceled' });
    expect(db.subscriptions[0]).toMatchObject({ status: 'canceled', cancel_at_period_end: true });
  });

  it('a late renewed after a user cancel keeps the scheduled cancellation', async () => {
    db.subscriptions.push({ user_id: 'user-1', dodo_subscription_id: 'sub_1', status: 'active', cancel_at_period_end: true });
    remote = dodoSub({ cancel_at_next_billing_date: true });

    await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.renewed' });

    expect(db.subscriptions[0]).toMatchObject({ status: 'active', cancel_at_period_end: true });
  });

  it('an event that arrives before the row exists is no longer lost', async () => {
    // Old behaviour: .update().eq(subscription_id) matched zero rows → 200, gone.
    remote = dodoSub({ status: 'cancelled' });

    await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.cancelled' });

    expect(db.subscriptions).toHaveLength(1);
    expect(db.subscriptions[0]).toMatchObject({ user_id: 'user-1', dodo_subscription_id: 'sub_1', status: 'canceled' });
  });

  it('replaying the same events in any order converges on Dodo\'s current state', async () => {
    remote = dodoSub({ status: 'active' });
    const events = ['subscription.cancelled', 'subscription.active', 'payment.succeeded', 'subscription.on_hold'];
    for (const event of events) await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event });
    for (const event of [...events].reverse()) await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event });

    expect(db.subscriptions).toHaveLength(1);
    expect(db.subscriptions[0]).toMatchObject({ status: 'active', canceled_at: null });
  });

  it('a re-subscribe clears the previous cancellation', async () => {
    db.subscriptions.push({
      user_id: 'user-1', dodo_subscription_id: 'sub_old', status: 'canceled',
      cancel_at_period_end: true, canceled_at: '2026-10-01T00:00:00Z', current_period_end: '2026-10-15T00:00:00Z',
    });
    remote = dodoSub({ subscription_id: 'sub_new' });

    await reconcileSubscription(deps(), { subscriptionId: 'sub_new', event: 'payment.succeeded' });

    expect(db.subscriptions[0]).toMatchObject({
      dodo_subscription_id: 'sub_new', status: 'active',
      cancel_at_period_end: false, canceled_at: null, current_period_end: '2026-12-10T00:00:00.000Z',
    });
  });

  it('maps a terminal failure to inactive, not past_due', async () => {
    db.subscriptions.push({ user_id: 'user-1', dodo_subscription_id: 'sub_1', status: 'active' });
    remote = dodoSub({ status: 'failed' });

    await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.failed' });

    expect(db.subscriptions[0].status).toBe('inactive');
  });

  it('ignores a legacy duplicate\'s renewal while the tracked plan is live', async () => {
    db.subscriptions.push({ user_id: 'user-1', dodo_subscription_id: 'sub_tracked', status: 'active' });
    remote = dodoSub({ subscription_id: 'sub_dupe' });

    const result = await reconcileSubscription(deps(), { subscriptionId: 'sub_dupe', event: 'payment.succeeded' });

    expect(result).toEqual({ outcome: 'ignored', reason: 'untracked_duplicate' });
    expect(db.subscriptions[0].dodo_subscription_id).toBe('sub_tracked');
  });
});

describe('reconcileSubscription — upgrade side effects and failures', () => {
  it('opens the new plan on activation (grace syncs + reopened backfill)', async () => {
    await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.active' });
    expect(db.profiles[0]).toMatchObject({ post_upgrade_syncs: 4, backfill_complete: false });
  });

  it('does not touch the profile for non-activation events', async () => {
    await reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.renewed' });
    expect(db.profiles[0]).toMatchObject({ post_upgrade_syncs: 0, backfill_complete: true });
  });

  it('fails the delivery (so Dodo retries) when the profile write fails', async () => {
    db.profileUpdateError = { message: 'connection reset' };
    await expect(
      reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.active' })
    ).rejects.toThrow(/Could not open the upgraded plan/);
  });

  it('fails the delivery when Dodo cannot be read', async () => {
    const d = { ...deps(), retrieve: vi.fn(async () => { throw new Error('Dodo 503'); }) };
    await expect(reconcileSubscription(d, { subscriptionId: 'sub_1', event: 'payment.succeeded' })).rejects.toThrow('Dodo 503');
    expect(db.subscriptions).toHaveLength(0);
  });

  it('retries an unattributable activation, but drops other events for unknown customers', async () => {
    remote = dodoSub({ metadata: {} });
    await expect(
      reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.active' })
    ).rejects.toThrow(/Could not resolve/);
    await expect(
      reconcileSubscription(deps(), { subscriptionId: 'sub_1', event: 'subscription.renewed' })
    ).resolves.toEqual({ outcome: 'unresolved' });
  });

  it('attributes by Dodo customer when checkout metadata is missing', async () => {
    db.subscriptions.push({ user_id: 'user-1', dodo_customer_id: 'cus_1', dodo_subscription_id: 'sub_old', status: 'canceled' });
    remote = dodoSub({ subscription_id: 'sub_new', metadata: {} });

    const result = await reconcileSubscription(deps(), { subscriptionId: 'sub_new', event: 'subscription.active' });
    expect(result).toMatchObject({ outcome: 'written', userId: 'user-1' });
  });
});
