import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSubscription } from '@/hooks/use-subscription';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  single: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: vi.fn(() => new URLSearchParams()),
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

const activeSubscription = {
  id: 'local-sub-1',
  user_id: 'user-123',
  dodo_customer_id: 'cus_123',
  dodo_subscription_id: 'sub_123',
  plan_tier: 'pro_monthly' as const,
  status: 'active' as const,
  current_period_end: '2026-09-25T00:00:00.000Z',
  cancel_at_period_end: false,
};

describe('useSubscription cancellation state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
    mocks.single
      .mockResolvedValueOnce({ data: activeSubscription, error: null })
      .mockResolvedValueOnce({
        data: { ...activeSubscription, cancel_at_period_end: true },
        error: null,
      });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: true, cancel_at_period_end: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the scheduled-cancellation state immediately after cancellation succeeds', async () => {
    const { result } = renderHook(() => useSubscription());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.willCancel).toBe(false);

    await act(async () => {
      await result.current.cancelSubscription();
    });

    expect(result.current.willCancel).toBe(true);
    expect(result.current.subscription?.cancel_at_period_end).toBe(true);
  });
});
