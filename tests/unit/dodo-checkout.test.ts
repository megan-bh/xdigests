import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  maybeSingle: vi.fn(),
  list: vi.fn(),
  createCheckout: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: mocks.getUser },
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          not: vi.fn(() => ({ maybeSingle: mocks.maybeSingle })),
        })),
      })),
    })),
  })),
}));

vi.mock('@/lib/dodo', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/dodo')>();
  return {
    ...original,
    getDodoClient: vi.fn(() => ({
      subscriptions: { list: mocks.list },
      checkoutSessions: { create: mocks.createCheckout },
    })),
  };
});

vi.mock('@/lib/plans', () => ({
  PLANS: {
    free: { tier: 'free', dodoProductId: null },
    pro_monthly: { tier: 'pro_monthly', dodoProductId: 'pdt_pro_monthly' },
    pro_annual: { tier: 'pro_annual', dodoProductId: 'pdt_pro_annual' },
  },
  PRO_TIERS: { month: 'pro_monthly', year: 'pro_annual' },
}));

import { POST } from '@/app/api/dodo/checkout/route';

function request(tier: unknown = 'pro_monthly') {
  return new Request('http://localhost/api/dodo/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tier }),
  });
}

function subscriptions(...items: Array<{ status: string }>) {
  return {
    async *[Symbol.asyncIterator]() {
      yield* items;
    },
  };
}

describe('Dodo checkout duplicate protection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
    mocks.createCheckout.mockResolvedValue({
      checkout_url: 'https://checkout.example/session',
      session_id: 'cks_123',
    });
    mocks.list.mockReturnValue(subscriptions());
  });

  it('refuses checkout when the local subscription is active', async () => {
    mocks.maybeSingle.mockResolvedValue({
      data: {
        dodo_customer_id: 'cus_123',
        dodo_subscription_id: 'sub_123',
        status: 'active',
      },
      error: null,
    });

    const response = await POST(request());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'active_subscription' });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });

  it('refuses checkout when Dodo still has a live subscription', async () => {
    mocks.maybeSingle.mockResolvedValue({
      data: {
        dodo_customer_id: 'cus_123',
        dodo_subscription_id: 'sub_old',
        status: 'canceled',
      },
      error: null,
    });
    mocks.list.mockReturnValue(subscriptions({ status: 'on_hold' }));

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });

  it('creates one checkout after all previous subscriptions have ended', async () => {
    mocks.maybeSingle.mockResolvedValue({
      data: {
        dodo_customer_id: 'cus_123',
        dodo_subscription_id: 'sub_old',
        status: 'canceled',
      },
      error: null,
    });
    mocks.list.mockReturnValue(subscriptions(
      { status: 'cancelled' },
      { status: 'expired' },
    ));

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.createCheckout).toHaveBeenCalledWith(expect.objectContaining({
      customer: { customer_id: 'cus_123' },
      product_cart: [{ product_id: 'pdt_pro_monthly', quantity: 1 }],
      metadata: { supabase_user_id: 'user-123' },
    }));
  });

  it('sells the annual Pro product', async () => {
    mocks.maybeSingle.mockResolvedValue({ data: null, error: null });

    const response = await POST(request('pro_annual'));

    expect(response.status).toBe(200);
    expect(mocks.createCheckout).toHaveBeenCalledWith(expect.objectContaining({
      product_cart: [{ product_id: 'pdt_pro_annual', quantity: 1 }],
    }));
  });

  it.each(['free', 'premium_monthly', 'premium_annual', 'pro', 'casual', '', 42, null])(
    'sells only the two Pro products — refuses %j',
    async (tier) => {
      mocks.maybeSingle.mockResolvedValue({ data: null, error: null });

      const response = await POST(request(tier));

      expect(response.status).toBe(400);
      expect(mocks.createCheckout).not.toHaveBeenCalled();
    },
  );
});
