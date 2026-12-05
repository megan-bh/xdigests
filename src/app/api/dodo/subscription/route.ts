import { NextResponse } from 'next/server';
import { getDodoClient } from '@/lib/dodo';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { isEntitlingStatus } from '@/lib/plans';

type SubscriptionAction = 'cancel' | 'resume';

/**
 * Which local statuses each action applies to. The row is the projection of
 * Dodo's current state (src/lib/billing/subscription-sync.ts), and these
 * actions only toggle `cancel_at_next_billing_date` on a plan that is running:
 *
 *   status            cancel                         resume
 *   active, trialing  ✓ schedule end of period       ✓ clear the schedule
 *   past_due          ✗ on hold after a failed       ✗ nothing renews until the
 *                       payment; cancel via the        payment method is fixed
 *                       billing portal or support
 *   canceled          ✗ already ended                ✗ ended; subscribe again
 *   inactive / other  ✗ nothing running              ✗ nothing running
 *
 * Without this check a `resume` on a canceled or past_due row answered
 * `ok`, wrote `cancel_at_period_end: false`, and the UI toasted "it will renew
 * as usual" for a plan that was not going to renew. Pure: returns the refusal,
 * or null when the action may proceed.
 */
function refusalFor(
  action: SubscriptionAction,
  status: string | null | undefined
): { code: string; error: string } | null {
  if (isEntitlingStatus(status)) return null;

  if (status === 'past_due') {
    return {
      code: 'subscription_past_due',
      error:
        action === 'cancel'
          ? "Your last payment didn't go through, so this subscription is on hold and can't be scheduled to cancel from here. Open the billing portal from the Billing page to cancel it, or email support and we will cancel it for you."
          : "Your last payment didn't go through, so there is nothing to resume yet. Update your payment method from the Billing page to restore your plan.",
    };
  }

  if (status === 'canceled') {
    return {
      code: 'subscription_ended',
      error:
        action === 'cancel'
          ? 'This subscription has already been cancelled. You will not be charged again.'
          : 'This subscription has already ended, so it cannot be resumed. Choose a plan on the Billing page to subscribe again.',
    };
  }

  return {
    code: 'subscription_inactive',
    error: `This account has no running subscription to ${action}.`,
  };
}

/**
 * POST /api/dodo/subscription   { action: 'cancel' | 'resume' }
 *
 * Cancelling must be at least as easy as subscribing — that is both the decent
 * thing to do and what the FTC's negative-option rules require. So this is a
 * first-party endpoint behind one button, not a redirect into a third-party
 * portal the user has to navigate.
 *
 * Cancellation is scheduled for the end of the paid period rather than applied
 * immediately: the user keeps what they already paid for, and no further charge
 * is taken. That also makes it reversible — `resume` clears the flag any time
 * before the period ends.
 *
 * The subscription ID is read from the caller's own row. Nothing about which
 * subscription to touch is taken from the request body, so no one can cancel
 * an account that is not theirs.
 */
export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Please log in.' }, { status: 401 });
  }

  // A cancel/resume loop hits Dodo's API each time; bound it.
  const rateLimit = await checkRateLimit(`subscription:${user.id}`, RATE_LIMITS.checkout);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment and try again.' },
      { status: 429 }
    );
  }

  const body = await req.json().catch(() => ({}));
  const action = (body as { action?: string }).action;
  if (action !== 'cancel' && action !== 'resume') {
    return NextResponse.json({ error: 'action must be "cancel" or "resume"' }, { status: 400 });
  }

  const admin = createAdminClient();
  const { data: subscription, error: lookupError } = await admin
    .from('subscriptions')
    .select('dodo_subscription_id, status, current_period_end')
    .eq('user_id', user.id)
    .maybeSingle();

  if (lookupError) {
    console.error('[subscription] Lookup failed:', lookupError.message);
    return NextResponse.json(
      { error: 'We could not load your subscription just now. Nothing has changed — please try again.' },
      { status: 503 }
    );
  }

  if (!subscription?.dodo_subscription_id) {
    return NextResponse.json(
      { error: 'No active subscription found for this account.' },
      { status: 404 }
    );
  }

  const refusal = refusalFor(action, subscription.status);
  if (refusal) {
    return NextResponse.json(refusal, { status: 409 });
  }

  const cancelAtPeriodEnd = action === 'cancel';

  try {
    const client = getDodoClient();
    await client.subscriptions.update(subscription.dodo_subscription_id, {
      cancel_at_next_billing_date: cancelAtPeriodEnd,
    });
  } catch (err) {
    console.error(`[subscription] Dodo ${action} failed:`, err);
    return NextResponse.json(
      {
        error:
          action === 'cancel'
            ? 'We could not cancel your subscription just now. Nothing has changed — please try again, or email support and we will cancel it for you.'
            : 'We could not resume your subscription just now. Please try again.',
      },
      { status: 502 }
    );
  }

  // Mirror it locally straight away. The webhook is the source of truth, but it
  // can lag by seconds, and a cancel button that appears to do nothing is
  // exactly what sends people to their bank instead.
  const { error: dbError } = await admin
    .from('subscriptions')
    .update({ cancel_at_period_end: cancelAtPeriodEnd, updated_at: new Date().toISOString() })
    .eq('user_id', user.id);

  if (dbError) {
    // Dodo already accepted the change, so the user's intent is honoured even
    // though our copy is stale; the webhook will reconcile it.
    console.error('[subscription] Local mirror failed (non-fatal):', dbError.message);
  }

  return NextResponse.json({
    ok: true,
    cancel_at_period_end: cancelAtPeriodEnd,
    current_period_end: subscription.current_period_end ?? null,
  });
}
