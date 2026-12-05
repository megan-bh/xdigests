import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression: POST /api/dodo/subscription selected `status` but never read it,
 * so cancel/resume ran against canceled and past_due rows. A `resume` on a
 * canceled plan answered ok, wrote `cancel_at_period_end: false`, and the UI
 * toasted "it will renew as usual" for a plan that would never renew. Actions
 * now apply only to a running (entitling) subscription; anything else is a
 * 409 with a message saying what is actually true and what to do instead.
 */

const ROUTE = '@/app/api/dodo/subscription/route';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkRateLimit: vi.fn(),
  row: null as Record<string, unknown> | null,
  lookupError: null as { message: string } | null,
  localUpdate: vi.fn(),
  dodoUpdate: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: mocks.getUser } })),
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(async () => ({ data: mocks.row, error: mocks.lookupError })),
        })),
      })),
      update: vi.fn((payload: unknown) => {
        mocks.localUpdate(payload);
        return { eq: vi.fn(async () => ({ error: null })) };
      }),
    })),
  })),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  RATE_LIMITS: { checkout: { limit: 10, windowSeconds: 60 } },
}));

vi.mock('@/lib/dodo', () => ({
  getDodoClient: vi.fn(() => ({ subscriptions: { update: mocks.dodoUpdate } })),
}));

function post(action: string) {
  return new Request('https://app.test/api/dodo/subscription', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
}

function row(status: string, extra: Record<string, unknown> = {}) {
  return {
    dodo_subscription_id: 'sub_123',
    status,
    current_period_end: '2026-12-10T00:00:00.000Z',
    ...extra,
  };
}

describe('POST /api/dodo/subscription — only acts on a running subscription', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-123' } } });
    mocks.checkRateLimit.mockResolvedValue({ allowed: true });
    mocks.dodoUpdate.mockResolvedValue({});
    mocks.lookupError = null;
    mocks.row = row('active');
  });

  it.each([
    ['cancel', 'canceled', /already been cancelled/],
    ['resume', 'canceled', /already ended.*subscribe again/],
    ['cancel', 'past_due', /payment didn't go through/],
    ['resume', 'past_due', /Update your payment method/],
    ['cancel', 'inactive', /no running subscription/],
    ['resume', 'inactive', /no running subscription/],
  ])('refuses %s on a %s row without touching Dodo or the row', async (action, status, message) => {
    mocks.row = row(status);
    const { POST } = await import(ROUTE);

    const res = await POST(post(action));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(message);
    expect(body.ok).toBeUndefined();
    expect(mocks.dodoUpdate).not.toHaveBeenCalled();
    expect(mocks.localUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['cancel', 'active', true],
    ['resume', 'active', false],
    ['cancel', 'trialing', true],
    ['resume', 'trialing', false],
  ])('allows %s on a %s row', async (action, status, cancelAtPeriodEnd) => {
    mocks.row = row(status, { cancel_at_period_end: !cancelAtPeriodEnd });
    const { POST } = await import(ROUTE);

    const res = await POST(post(action));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, cancel_at_period_end: cancelAtPeriodEnd });
    expect(mocks.dodoUpdate).toHaveBeenCalledWith('sub_123', {
      cancel_at_next_billing_date: cancelAtPeriodEnd,
    });
  });

  it('does not report "no subscription" when the lookup itself failed', async () => {
    mocks.row = null;
    mocks.lookupError = { message: 'connection reset' };
    const { POST } = await import(ROUTE);

    const res = await POST(post('cancel'));

    expect(res.status).toBe(503);
    expect(mocks.dodoUpdate).not.toHaveBeenCalled();
  });
});
