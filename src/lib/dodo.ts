import DodoPayments from 'dodopayments';

let _client: DodoPayments | null = null;

export function getDodoClient(): DodoPayments {
  if (!_client) {
    const key = process.env.DODO_PAYMENTS_API_KEY;
    if (!key) {
      throw new Error('Missing DODO_PAYMENTS_API_KEY environment variable');
    }
    _client = new DodoPayments({
      bearerToken: key,
      environment: (process.env.DODO_PAYMENTS_ENVIRONMENT as 'test_mode' | 'live_mode') ?? 'test_mode',
    });
  }
  return _client;
}

/**
 * When the current paid period ends, as an ISO string.
 *
 * Dodo calls this `next_billing_date`; our column is `current_period_end`.
 * They are the same instant — the moment the next charge would be taken, which
 * is also the moment access ends if the subscription is cancelling.
 */
export function periodEnd(data: Record<string, unknown>): string | null {
  const raw = data.next_billing_date;
  if (typeof raw !== 'string') return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Whether the subscription is scheduled to stop at the end of the period.
 * Returns null when the field is absent, so callers can leave the stored value
 * alone rather than overwriting it with a guess.
 */
export function cancelsAtPeriodEnd(data: Record<string, unknown>): boolean | null {
  const raw = data.cancel_at_next_billing_date;
  return typeof raw === 'boolean' ? raw : null;
}

/**
 * Dodo checkout always creates a new subscription, even when the customer
 * already has one. These are the remote states that can still bill (or are in
 * the process of becoming billable), so a fresh checkout must be refused while
 * any of them exists for the customer.
 */
export function isLiveDodoSubscriptionStatus(status: string): boolean {
  return status === 'pending' || status === 'active' || status === 'on_hold';
}
