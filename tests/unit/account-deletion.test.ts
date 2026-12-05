import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  signOut: vi.fn(),
  deleteUser: vi.fn(),
  from: vi.fn(),
  checkRateLimit: vi.fn(),
  retrieveSubscription: vi.fn(),
  updateSubscription: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: {
      getUser: mocks.getUser,
      signOut: mocks.signOut,
    },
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
    },
  })),
}));

function subscriptionQuery(data: unknown, error: unknown = null) {
  return {
    select: vi.fn(() => ({
      eq: vi.fn(() => ({
        maybeSingle: vi.fn(async () => ({ data, error })),
      })),
    })),
  };
}

function contactDeleteQuery(error: unknown = null) {
  return {
    delete: vi.fn(() => ({
      eq: vi.fn(async () => ({ error })),
    })),
  };
}

describe('DELETE /api/account', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
    mocks.signOut.mockResolvedValue({ error: null });
    mocks.deleteUser.mockResolvedValue({ error: null });
    mocks.checkRateLimit.mockResolvedValue({ allowed: true });
    mocks.retrieveSubscription.mockResolvedValue({ status: 'active' });
    mocks.updateSubscription.mockResolvedValue({ status: 'cancelled' });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'subscriptions') {
        return subscriptionQuery({ dodo_subscription_id: 'sub_123' });
      }
      if (table === 'contact_messages') return contactDeleteQuery();
      throw new Error(`Unexpected table: ${table}`);
    });
  });

  it('cancels Dodo immediately before deleting account data and auth', async () => {
    const { DELETE } = await import('@/app/api/account/route');
    const response = await DELETE();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(mocks.updateSubscription).toHaveBeenCalledWith('sub_123', {
      status: 'cancelled',
    });
    expect(mocks.from).toHaveBeenCalledWith('contact_messages');
    expect(mocks.deleteUser).toHaveBeenCalledWith('user-123', false);

    const cancelOrder = mocks.updateSubscription.mock.invocationCallOrder[0];
    const authDeleteOrder = mocks.deleteUser.mock.invocationCallOrder[0];
    expect(cancelOrder).toBeLessThan(authDeleteOrder);
  });

  it('does not delete local data when Dodo cancellation fails', async () => {
    mocks.updateSubscription.mockRejectedValue(new Error('Dodo unavailable'));

    const { DELETE } = await import('@/app/api/account/route');
    const response = await DELETE();

    expect(response.status).toBe(502);
    expect(mocks.from).not.toHaveBeenCalledWith('contact_messages');
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('does not claim success when linked contact data cannot be deleted', async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === 'subscriptions') {
        return subscriptionQuery({ dodo_subscription_id: 'sub_123' });
      }
      if (table === 'contact_messages') {
        return contactDeleteQuery({ message: 'database unavailable' });
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const { DELETE } = await import('@/app/api/account/route');
    const response = await DELETE();

    expect(response.status).toBe(500);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('hard-deletes free accounts without calling Dodo', async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === 'subscriptions') return subscriptionQuery(null);
      if (table === 'contact_messages') return contactDeleteQuery();
      throw new Error(`Unexpected table: ${table}`);
    });

    const { DELETE } = await import('@/app/api/account/route');
    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.updateSubscription).not.toHaveBeenCalled();
    expect(mocks.deleteUser).toHaveBeenCalledWith('user-123', false);
  });

  it('does not delete anything when billing status cannot be verified', async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === 'subscriptions') {
        return subscriptionQuery(null, { message: 'query failed' });
      }
      if (table === 'contact_messages') return contactDeleteQuery();
      throw new Error(`Unexpected table: ${table}`);
    });

    const { DELETE } = await import('@/app/api/account/route');
    const response = await DELETE();

    expect(response.status).toBe(500);
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });
});
