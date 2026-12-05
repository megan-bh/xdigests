import { tierForProductId, type PlanTier } from '@/lib/plans';
import { cancelsAtPeriodEnd, periodEnd } from '@/lib/dodo';

/**
 * Subscription state as a projection of Dodo, not a chain of transitions.
 *
 * The webhook used to apply each event as a transition ("cancelled → set
 * canceled", "payment.succeeded → set active"). Webhooks are delivered at
 * least once and in no guaranteed order, so a retried or late event could undo
 * a newer one — a stale `payment.succeeded` re-activated a cancelled plan, and
 * an event that arrived before the row existed matched zero rows and vanished.
 *
 * Now every subscription or payment event is only a *trigger*: we read the
 * subscription's current state from Dodo and write a pure projection of it.
 * Order stops mattering — replaying any event, in any order, converges on what
 * Dodo says right now.
 *
 * Dodo status → our `subscriptions.status` (what `resolveTier` gates on):
 *
 *   active                → active     (entitled)
 *   on_hold               → past_due   (payment failed, Dodo retrying; not entitled)
 *   cancelled | expired   → canceled
 *   pending | failed      → inactive   (never became billable — the upgrade path
 *                                        stays open; `past_due` would have shown
 *                                        "Update payment" for a plan that never existed)
 *   anything else         → throws, so Dodo retries and Sentry sees it, rather
 *                           than silently revoking access on a status we don't know
 */

export type LocalSubscriptionStatus = 'inactive' | 'active' | 'past_due' | 'canceled';

export function localStatusFor(dodoStatus: string): LocalSubscriptionStatus | null {
  switch (dodoStatus) {
    case 'active':
      return 'active';
    case 'on_hold':
      return 'past_due';
    case 'cancelled':
    case 'expired':
      return 'canceled';
    case 'pending':
    case 'failed':
      return 'inactive';
    default:
      return null;
  }
}

/** The fields of a Dodo subscription this projection reads. */
export interface DodoSubscriptionLike {
  subscription_id: string;
  status: string;
  product_id: string;
  customer: { customer_id: string };
  metadata?: Record<string, string> | null;
  next_billing_date?: string | null;
  cancel_at_next_billing_date?: boolean | null;
  cancelled_at?: string | null;
}

export interface SubscriptionProjection {
  dodo_subscription_id: string;
  dodo_customer_id: string;
  plan_tier: PlanTier;
  status: LocalSubscriptionStatus;
  cancel_at_period_end: boolean;
  canceled_at: string | null;
  /** Omitted when Dodo has none, so a stored value isn't wiped. */
  current_period_end?: string;
}

export function projectSubscription(sub: DodoSubscriptionLike, now: Date = new Date()): SubscriptionProjection {
  // Always a Pro row: the retired Premium products map onto Pro too, so an old
  // Premium subscription is written (and entitled) as Pro.
  const planTier = tierForProductId(sub.product_id);
  if (!planTier) {
    // Never fall back to 'free' — that silently strands a paying user. An
    // unrecognized product means the DODO_PRODUCT_* env vars drifted.
    throw new Error(`Unrecognized Dodo product: ${sub.product_id}`);
  }
  const status = localStatusFor(sub.status);
  if (!status) throw new Error(`Unrecognized Dodo subscription status: ${sub.status}`);

  const data = sub as unknown as Record<string, unknown>;
  const ends = periodEnd(data);
  const cancelledAt = sub.cancelled_at ? new Date(sub.cancelled_at) : null;

  return {
    dodo_subscription_id: sub.subscription_id,
    dodo_customer_id: sub.customer.customer_id,
    plan_tier: planTier,
    status,
    // A cancelled subscription is, by definition, not renewing.
    cancel_at_period_end: status === 'canceled' ? true : (cancelsAtPeriodEnd(data) ?? false),
    // Cleared whenever the subscription is not cancelled, so a re-subscribe
    // doesn't carry the previous cancellation's date forward.
    canceled_at:
      status === 'canceled'
        ? (cancelledAt && !Number.isNaN(cancelledAt.getTime()) ? cancelledAt : now).toISOString()
        : null,
    ...(ends ? { current_period_end: ends } : {}),
  };
}

const ENTITLED_OR_RECOVERING = new Set(['active', 'trialing', 'past_due']);

/**
 * Each user has one `subscriptions` row. Which Dodo subscription owns it when
 * an event concerns a *different* subscription than the one tracked?
 *
 *  - same subscription, or nothing tracked yet         → write
 *  - other subscription that isn't active              → ignore (a dying legacy
 *                                                         duplicate never clobbers)
 *  - other subscription activating (fresh checkout)    → write (it takes over)
 *  - other active subscription renewing:
 *      tracked one still entitled/recovering           → ignore
 *      tracked one dead (canceled / inactive)          → write (they're paying
 *                                                         for this one — heal)
 */
export function adoptionFor(
  tracked: { dodo_subscription_id: string | null; status: string } | null,
  incoming: { subscriptionId: string; status: LocalSubscriptionStatus; isActivation: boolean }
): 'write' | 'ignore' {
  if (!tracked?.dodo_subscription_id) return 'write';
  if (tracked.dodo_subscription_id === incoming.subscriptionId) return 'write';
  if (incoming.status !== 'active') return 'ignore';
  if (incoming.isActivation) return 'write';
  return ENTITLED_OR_RECOVERING.has(tracked.status) ? 'ignore' : 'write';
}

export interface ReconcileDeps {
  /** Reads the subscription's current state from Dodo. Throws on failure. */
  retrieve: (subscriptionId: string) => Promise<DodoSubscriptionLike>;
  // The service-role Supabase client. Typed loosely: the webhook builds it
  // with createClient from @supabase/supabase-js and has no generated types.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  now?: () => Date;
}

export type ReconcileOutcome =
  | { outcome: 'written'; userId: string; status: LocalSubscriptionStatus; planTier: PlanTier }
  | { outcome: 'ignored'; reason: 'untracked_duplicate' }
  | { outcome: 'unresolved' };

function requireDbWrite(result: { error?: { message?: string } | null }, operation: string) {
  if (!result.error) return;
  // A failed webhook must return non-2xx so Dodo retries it; logging and
  // returning 200 would leave billing and entitlements apart for good.
  throw new Error(`${operation}: ${result.error.message || 'unknown database error'}`);
}

/**
 * Bring our row for `subscriptionId` in line with Dodo. Safe to call for any
 * event, any number of times, in any order. Throws (→ Dodo retries) on any
 * failure that could leave the row wrong.
 */
export async function reconcileSubscription(
  deps: ReconcileDeps,
  input: { subscriptionId: string; event: string }
): Promise<ReconcileOutcome> {
  const now = deps.now?.() ?? new Date();
  const sub = await deps.retrieve(input.subscriptionId);
  const projection = projectSubscription(sub, now);
  const isActivation = input.event === 'subscription.active';

  // Whose row is this? The tracked subscription id first; failing that, the
  // checkout metadata, then any row for the same Dodo customer.
  const { data: byId, error: byIdError } = await deps.db
    .from('subscriptions')
    .select('user_id, dodo_subscription_id, status')
    .eq('dodo_subscription_id', input.subscriptionId)
    .maybeSingle();
  if (byIdError) throw new Error(`Could not look up subscription: ${byIdError.message}`);

  let userId: string | null = byId?.user_id ?? null;
  if (!userId) userId = sub.metadata?.supabase_user_id ?? null;
  if (!userId) {
    const { data: byCustomer } = await deps.db
      .from('subscriptions')
      .select('user_id')
      .eq('dodo_customer_id', projection.dodo_customer_id)
      .maybeSingle();
    userId = byCustomer?.user_id ?? null;
  }
  if (!userId) {
    // An activation we can't attribute must be retried (and surfaces in
    // Sentry). Anything else for an unknown customer has nothing to update.
    if (isActivation) throw new Error('Could not resolve the xDigests user for subscription.active');
    return { outcome: 'unresolved' };
  }

  let tracked = byId;
  if (!tracked) {
    const { data: byUser, error: byUserError } = await deps.db
      .from('subscriptions')
      .select('user_id, dodo_subscription_id, status')
      .eq('user_id', userId)
      .maybeSingle();
    if (byUserError) throw new Error(`Could not look up the user's subscription: ${byUserError.message}`);
    tracked = byUser;
  }

  if (adoptionFor(tracked, { subscriptionId: input.subscriptionId, status: projection.status, isActivation }) === 'ignore') {
    return { outcome: 'ignored', reason: 'untracked_duplicate' };
  }

  requireDbWrite(
    await deps.db
      .from('subscriptions')
      .upsert({ user_id: userId, ...projection, updated_at: now.toISOString() }, { onConflict: 'user_id' }),
    `Could not store ${input.event}`
  );

  if (isActivation && projection.status === 'active') {
    // Open the new plan up straight away. `post_upgrade_syncs` skips the
    // cooldown for the first few runs (they synced minutes ago on the old
    // plan). `backfill_complete: false` reopens the import, so a Free user
    // whose first import stopped at the Free library limit gets the rest of
    // what X's API can reach on their next sync (see sync-phase.ts).
    // Fatal on purpose: it used to be logged and swallowed, the webhook
    // returned 200, Dodo never retried, and the upgrade's older bookmarks
    // stayed unreachable. Both writes are idempotent, so a retry is safe.
    requireDbWrite(
      await deps.db
        .from('profiles')
        .update({ post_upgrade_syncs: 4, backfill_complete: false })
        .eq('id', userId),
      'Could not open the upgraded plan'
    );
  }

  return { outcome: 'written', userId, status: projection.status, planTier: projection.plan_tier };
}
