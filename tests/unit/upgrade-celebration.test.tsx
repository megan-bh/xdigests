import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpgradeCelebration } from '@/components/billing/upgrade-celebration';

/**
 * The post-checkout banner is driven by useSubscription's explicit
 * `checkoutConfirmation` state. Regression: it used to key off
 * `loading || !isPaid`, which had no exit — once the 30s confirmation poll
 * gave up, "Confirming your payment" spun forever with no way to dismiss it.
 */

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  single: vi.fn(),
  params: new URLSearchParams('checkout=success'),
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

const proSubscription = {
  id: 'local-sub-1',
  user_id: 'user-123',
  dodo_customer_id: 'cus_123',
  dodo_subscription_id: 'sub_123',
  plan_tier: 'pro_monthly',
  status: 'active',
  current_period_end: '2026-12-10T00:00:00.000Z',
  cancel_at_period_end: false,
};

const noRow = { data: null, error: { code: 'PGRST116', message: 'no rows' } };

describe('UpgradeCelebration', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.clearAllMocks();
    mocks.params = new URLSearchParams('checkout=success');
    window.history.replaceState({}, '', '/bookmarks?checkout=success');
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a pending state, then celebrates once the webhook activates the plan', async () => {
    mocks.single.mockResolvedValueOnce(noRow).mockResolvedValue({ data: proSubscription, error: null });

    render(<UpgradeCelebration />);
    expect(await screen.findByText(/Confirming your payment/)).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });

    expect(await screen.findByText(/You're on Pro/)).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('gives up honestly after the confirmation window instead of spinning forever', async () => {
    mocks.single.mockResolvedValue(noRow);

    render(<UpgradeCelebration />);
    expect(await screen.findByText(/Confirming your payment/)).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(32_000); });

    expect(await screen.findByText(/haven't received payment confirmation yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Confirming your payment/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Billing' })).toHaveAttribute('href', '/billing');

    act(() => { screen.getByRole('button', { name: 'Dismiss' }).click(); });
    expect(screen.queryByText(/haven't received payment confirmation yet/)).not.toBeInTheDocument();
  });

  it('retries a failed fetch inside the window rather than stalling', async () => {
    mocks.single
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue({ data: proSubscription, error: null });

    render(<UpgradeCelebration />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });

    expect(await screen.findByText(/You're on Pro/)).toBeInTheDocument();
  });

  it('stops polling after unmount', async () => {
    mocks.single.mockResolvedValue(noRow);

    const { unmount } = render(<UpgradeCelebration />);
    await screen.findByText(/Confirming your payment/);
    const callsAtUnmount = mocks.single.mock.calls.length;
    unmount();

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(mocks.single.mock.calls.length).toBe(callsAtUnmount);
  });
});
