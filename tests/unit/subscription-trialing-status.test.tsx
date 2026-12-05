import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSubscription } from '@/hooks/use-subscription';
import { isEntitlingStatus, resolveTier, ENTITLING_STATUSES } from '@/lib/plans';

/**
 * Regression: `trialing` is entitled in `resolveTier` (ENTITLING_STATUSES), but
 * useSubscription compared `status === 'active'` inline in two places. A
 * trialing plan scheduled to cancel never showed as cancelling (no Resume
 * control), and a checkout return whose row arrived as trialing was never
 * "confirmed" — it spun until the 30s window gave up. One predicate,
 * `isEntitlingStatus`, now answers all three questions.
 */

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  single: vi.fn(),
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: vi.fn(() => mocks.params),
}));

vi.mock('@/lib/supabase/client', () => ({
  createClient: vi.fn(() => ({
    auth: { getUser: mocks.getUser },
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({ single: mocks.single })),
      })),
    })),
  })),
}));

const trialing = {
  id: 'local-sub-1',
  user_id: 'user-123',
  dodo_customer_id: 'cus_123',
  dodo_subscription_id: 'sub_123',
  plan_tier: 'pro_monthly',
  status: 'trialing',
  current_period_end: '2026-12-10T00:00:00.000Z',
  cancel_at_period_end: false,
};

describe('isEntitlingStatus', () => {
  it('is exactly the statuses resolveTier entitles', () => {
    for (const status of ['active', 'trialing', 'past_due', 'canceled', 'inactive', '', null, undefined]) {
      const entitled = resolveTier({ plan_tier: 'pro_monthly', status }) !== 'free';
      expect(isEntitlingStatus(status)).toBe(entitled);
    }
    expect(ENTITLING_STATUSES.every((s) => isEntitlingStatus(s))).toBe(true);
  });
});

describe('useSubscription treats trialing like active', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.params = new URLSearchParams();
    window.history.replaceState({}, '', '/billing');
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports a trialing plan that is scheduled to cancel as cancelling', async () => {
    mocks.single.mockResolvedValue({ data: { ...trialing, cancel_at_period_end: true }, error: null });

    const { result } = renderHook(() => useSubscription());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.isActive).toBe(true);
    expect(result.current.isPro).toBe(true);
    expect(result.current.willCancel).toBe(true);
  });

  it('confirms a checkout whose subscription row arrives as trialing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.params = new URLSearchParams('checkout=success');
    window.history.replaceState({}, '', '/bookmarks?checkout=success');
    mocks.single.mockResolvedValue({ data: trialing, error: null });

    const { result } = renderHook(() => useSubscription());
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Give any (wrong) poll a chance to run before asserting.
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });

    expect(result.current.checkoutConfirmation).toBe('confirmed');
    expect(mocks.single).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('');
  });
});
