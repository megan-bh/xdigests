import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BillingPage from '@/app/(settings)/billing/page';
import { SubscriptionCard } from '@/components/settings/subscription-card';

/**
 * Regression: for a `past_due` subscription the billing page said "Update your
 * payment method to avoid losing access" — but `resolveTier` already treats
 * past_due as free, so access was lost the moment the payment failed. The
 * Settings card meanwhile called it a "Free plan" and offered "Upgrade", a
 * path /billing deliberately hides from past_due accounts. Both now say the
 * payment failed and that updating it restores the plan.
 */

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

const pastDue = {
  id: 'local-sub-1',
  user_id: 'user-123',
  dodo_customer_id: 'cus_123',
  dodo_subscription_id: 'sub_123',
  plan_tier: 'pro_monthly',
  status: 'past_due',
  current_period_end: '2026-12-10T00:00:00.000Z',
  cancel_at_period_end: false,
};

describe('past_due billing copy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
    mocks.single.mockResolvedValue({ data: pastDue, error: null });
  });

  it('billing page does not promise access the plan has already lost', async () => {
    render(<BillingPage />);

    const banner = await screen.findByText(/payment didn't go through/i);
    expect(banner.textContent).toMatch(/Pro plan is paused/);
    expect(banner.textContent).toMatch(/Update your payment method to restore it/);
    expect(screen.queryByText(/avoid losing access/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Update Payment' })).toBeInTheDocument();
  });

  it('settings card names the failed payment instead of offering an upgrade', async () => {
    render(<SubscriptionCard />);

    const line = await screen.findByText(/payment didn't go through/i);
    expect(line.textContent).toMatch(/Pro plan is paused/);
    expect(screen.queryByText(/Free plan — keeps your/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Upgrade' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Update payment/ })).toBeInTheDocument();
  });

  it('leaves the free-plan card unchanged', async () => {
    mocks.single.mockResolvedValue({ data: null, error: { code: 'PGRST116', message: 'no rows' } });

    render(<SubscriptionCard />);

    expect(await screen.findByText(/Free plan — keeps your 200 most recent bookmarks/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Upgrade' })).toBeInTheDocument();
    expect(screen.queryByText(/payment didn't go through/i)).not.toBeInTheDocument();
  });
});
