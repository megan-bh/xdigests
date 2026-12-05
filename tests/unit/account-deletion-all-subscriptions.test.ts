import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression: account deletion cancelled only the ONE Dodo subscription the
 * `subscriptions` row tracks. Dodo checkout never de-duplicated, so a legacy
 * account could own duplicates the row no longer points at — those kept
 * renewing after the account (and the owner's way to find them) was gone.
 * Deletion now lists every subscription for the customer and cancels each one
 * that can still bill, and any failure still aborts the deletion.
 */

const ROUTE = '@/app/api/account/route';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  signOut: vi.fn(),
  deleteUser: vi.fn(),
  from: vi.fn(),
  checkRateLimit: vi.fn(),
  retrieveSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  listSubscriptions: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: mocks.getUser, signOut: mocks.signOut },
  })),
  createAdminClient: vi.fn(() => ({
    auth: { admin: { deleteUser: mocks.deleteUser } },
    from: mocks.from,
  })),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  RATE_LIMITS: { account: { limit: 1, windowSeconds: 60 } },
}));

vi.mock('@/lib/dodo', () => ({
  getDodoClient: vi.fn(() => ({
    subscriptions: {
      retrieve: mocks.retrieveSubscription,
      update: mocks.updateSubscription,
      list: mocks.listSubscriptions,
    },
  })),
}));

function listing(items: Array<{ subscription_id: string; status: string }>) {
  return (async function* () {
    yield* items;
  })();
}

function installRow(row: Record<string, unknown> | null) {
  mocks.from.mockImplementation((table: string) => {
    if (table === 'subscriptions') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: row, error: null })) })),
        })),
      };
    }
    if (table === 'contact_messages') {
      return { delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })) };
    }
    throw new Error(`Unexpected table: ${table}`);
  });
}

function cancelledIds() {
  return mocks.updateSubscription.mock.calls.map(([id]) => id);
}

describe('DELETE /api/account — every renewal is stopped', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
    mocks.signOut.mockResolvedValue({ error: null });
    mocks.deleteUser.mockResolvedValue({ error: null });
    mocks.checkRateLimit.mockResolvedValue({ allowed: true });
    mocks.updateSubscription.mockResolvedValue({ status: 'cancelled' });
    mocks.retrieveSubscription.mockResolvedValue({ status: 'active' });
    installRow({ dodo_subscription_id: 'sub_tracked', dodo_customer_id: 'cus_1' });
  });

  it('cancels untracked legacy duplicates, not just the tracked subscription', async () => {
    mocks.listSubscriptions.mockReturnValue(
      listing([
        { subscription_id: 'sub_tracked', status: 'active' },
        { subscription_id: 'sub_legacy_dup', status: 'active' },
        { subscription_id: 'sub_on_hold', status: 'on_hold' },
        { subscription_id: 'sub_pending', status: 'pending' },
        { subscription_id: 'sub_old', status: 'cancelled' },
        { subscription_id: 'sub_expired', status: 'expired' },
        { subscription_id: 'sub_failed', status: 'failed' },
      ])
    );

    const { DELETE } = await import(ROUTE);
    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(mocks.listSubscriptions).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: 'cus_1' })
    );
    expect(cancelledIds().sort()).toEqual(
      ['sub_legacy_dup', 'sub_on_hold', 'sub_pending', 'sub_tracked'].sort()
    );
    for (const [, body] of mocks.updateSubscription.mock.calls) {
      expect(body).toEqual({ status: 'cancelled' });
    }
    // Every cancellation lands before the account is destroyed.
    const lastCancel = Math.max(...mocks.updateSubscription.mock.invocationCallOrder);
    expect(lastCancel).toBeLessThan(mocks.deleteUser.mock.invocationCallOrder[0]);
  });

  it('keeps the account when a legacy duplicate cannot be cancelled', async () => {
    mocks.listSubscriptions.mockReturnValue(
      listing([
        { subscription_id: 'sub_tracked', status: 'active' },
        { subscription_id: 'sub_legacy_dup', status: 'active' },
      ])
    );
    mocks.updateSubscription.mockImplementation(async (id: string) => {
      if (id === 'sub_legacy_dup') throw new Error('Dodo unavailable');
      return { status: 'cancelled' };
    });

    const { DELETE } = await import(ROUTE);
    const response = await DELETE();

    expect(response.status).toBe(502);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalledWith('contact_messages');
  });

  it('keeps the account when Dodo cannot list the customer subscriptions', async () => {
    mocks.listSubscriptions.mockImplementation(() => {
      throw Object.assign(new Error('Dodo down'), { status: 503 });
    });

    const { DELETE } = await import(ROUTE);
    const response = await DELETE();

    expect(response.status).toBe(502);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('still retrieves and cancels a tracked subscription the listing did not include', async () => {
    mocks.listSubscriptions.mockReturnValue(
      listing([{ subscription_id: 'sub_legacy_dup', status: 'active' }])
    );

    const { DELETE } = await import(ROUTE);
    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(mocks.retrieveSubscription).toHaveBeenCalledWith('sub_tracked');
    expect(cancelledIds().sort()).toEqual(['sub_legacy_dup', 'sub_tracked']);
  });

  it('lists by customer even when the row lost its subscription id', async () => {
    installRow({ dodo_subscription_id: null, dodo_customer_id: 'cus_1' });
    mocks.listSubscriptions.mockReturnValue(
      listing([{ subscription_id: 'sub_orphan', status: 'active' }])
    );

    const { DELETE } = await import(ROUTE);
    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(cancelledIds()).toEqual(['sub_orphan']);
    expect(mocks.deleteUser).toHaveBeenCalledWith('user-123', false);
  });
});
