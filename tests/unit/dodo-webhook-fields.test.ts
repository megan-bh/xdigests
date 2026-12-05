import { describe, it, expect } from 'vitest';
import { cancelsAtPeriodEnd, isLiveDodoSubscriptionStatus, periodEnd } from '@/lib/dodo';

/**
 * These two readers decide what the billing page can truthfully say.
 *
 * `current_period_end` was never persisted before, so "Renews {date}" and the
 * cancellation copy ("you keep access until…") had no date to show. And a
 * cancellation scheduled from Dodo's own portal only reaches us through
 * `cancel_at_next_billing_date` on the updated event — miss it and the page
 * keeps promising a renewal that will never happen.
 */
describe('periodEnd', () => {
  it('maps Dodo next_billing_date onto an ISO timestamp', () => {
    expect(periodEnd({ next_billing_date: '2026-09-01T04:17:10.241Z' })).toBe(
      '2026-09-01T04:17:10.241Z'
    );
  });

  it('normalizes a non-ISO but parseable date', () => {
    const out = periodEnd({ next_billing_date: '2026-09-01' });
    expect(out).toBe(new Date('2026-09-01').toISOString());
  });

  /** A bad date must not be written — a NaN would render as "Invalid Date". */
  it('returns null for missing, wrong-typed or unparseable values', () => {
    expect(periodEnd({})).toBeNull();
    expect(periodEnd({ next_billing_date: null })).toBeNull();
    expect(periodEnd({ next_billing_date: 12345 })).toBeNull();
    expect(periodEnd({ next_billing_date: 'not a date' })).toBeNull();
  });
});

describe('cancelsAtPeriodEnd', () => {
  it('reads the boolean both ways', () => {
    expect(cancelsAtPeriodEnd({ cancel_at_next_billing_date: true })).toBe(true);
    expect(cancelsAtPeriodEnd({ cancel_at_next_billing_date: false })).toBe(false);
  });

  /**
   * null means "absent", and the caller leaves the stored value alone. If this
   * ever collapsed to false, any unrelated update event would silently clear a
   * cancellation the user had scheduled — and they would be charged again.
   */
  it('returns null when the field is absent, so nothing is overwritten', () => {
    expect(cancelsAtPeriodEnd({})).toBeNull();
    expect(cancelsAtPeriodEnd({ cancel_at_next_billing_date: null })).toBeNull();
    expect(cancelsAtPeriodEnd({ cancel_at_next_billing_date: 'true' })).toBeNull();
  });

  it('never confuses absent with false', () => {
    expect(cancelsAtPeriodEnd({})).not.toBe(false);
  });
});

describe('isLiveDodoSubscriptionStatus', () => {
  it.each(['pending', 'active', 'on_hold'])('treats %s as potentially billable', (status) => {
    expect(isLiveDodoSubscriptionStatus(status)).toBe(true);
  });

  it.each(['cancelled', 'failed', 'expired'])('allows checkout after %s', (status) => {
    expect(isLiveDodoSubscriptionStatus(status)).toBe(false);
  });
});
