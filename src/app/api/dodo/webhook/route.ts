import { NextResponse } from 'next/server';
import { getDodoClient } from '@/lib/dodo';
import { reconcileSubscription, type DodoSubscriptionLike } from '@/lib/billing/subscription-sync';

/**
 * Dodo webhook → subscription state.
 *
 * Every subscription and payment event is handled the same way: read the
 * subscription's *current* state from Dodo and write a projection of it
 * (`reconcileSubscription`). Events are triggers, not transitions, so a late,
 * retried or out-of-order delivery can't undo a newer state. The event-specific
 * rules — status mapping, which subscription owns the user's row, the upgrade
 * side effects — live in src/lib/billing/subscription-sync.ts.
 *
 * Any thrown error returns non-2xx, so Dodo retries the delivery.
 */

// Lazy-initialize the webhook handler to avoid build-time errors when env vars are missing
let _handler: ((req: Request) => Promise<Response>) | null = null;

type WebhookPayload = { data: Record<string, unknown> };

function getHandler() {
  if (_handler) return _handler;

  const webhookKey = process.env.DODO_PAYMENTS_WEBHOOK_KEY;
  if (!webhookKey) {
    return null;
  }

  // Lazy require so nothing evaluates at build time when env vars are missing
  // (same pattern as the portal route).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Webhooks } = require('@dodopayments/nextjs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createClient } = require('@supabase/supabase-js');

  const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  const deps = {
    db: supabaseAdmin,
    retrieve: async (subscriptionId: string) =>
      (await getDodoClient().subscriptions.retrieve(subscriptionId)) as unknown as DodoSubscriptionLike,
  };

  /** One handler for every event type: reconcile the subscription it names. */
  const reconcile = (event: string) => async (payload: WebhookPayload) => {
    const subscriptionId = payload.data?.subscription_id;
    // One-time payments carry no subscription — nothing to reconcile.
    if (typeof subscriptionId !== 'string' || !subscriptionId) return;

    const result = await reconcileSubscription(deps, { subscriptionId, event });

    if (result.outcome === 'written') {
      console.log(
        `[webhook] ${event}: user=${result.userId} plan=${result.planTier} status=${result.status} subscription=${subscriptionId}`
      );
    } else if (result.outcome === 'ignored') {
      console.warn(`[webhook] ${event}: ignored untracked duplicate subscription ${subscriptionId}`);
    } else {
      console.warn(`[webhook] ${event}: no xDigests user for subscription ${subscriptionId}`);
    }
  };

  _handler = Webhooks({
    webhookKey,
    onSubscriptionActive: reconcile('subscription.active'),
    onSubscriptionRenewed: reconcile('subscription.renewed'),
    onSubscriptionUpdated: reconcile('subscription.updated'),
    onSubscriptionPlanChanged: reconcile('subscription.plan_changed'),
    onSubscriptionOnHold: reconcile('subscription.on_hold'),
    onSubscriptionFailed: reconcile('subscription.failed'),
    onSubscriptionCancelled: reconcile('subscription.cancelled'),
    onSubscriptionExpired: reconcile('subscription.expired'),
    onPaymentSucceeded: reconcile('payment.succeeded'),
    onPaymentFailed: reconcile('payment.failed'),
  });

  return _handler;
}

export async function POST(req: Request) {
  const handler = getHandler();
  if (!handler) {
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 });
  }
  return handler(req);
}
