import { NextResponse } from 'next/server';
import { getDodoClient, isLiveDodoSubscriptionStatus } from '@/lib/dodo';
import { createClient } from '@/lib/supabase/server';
import { PLANS, PRO_TIERS, type PlanTier } from '@/lib/plans';

/** The only things for sale: the two Pro billing rows. */
const SELLABLE: readonly string[] = Object.values(PRO_TIERS);

/**
 * POST /api/dodo/checkout  { tier: 'pro_monthly' | 'pro_annual' }
 *
 * Anything else — including the retired `premium_*` tiers, whose Dodo products
 * still exist so old subscriptions keep resolving — is refused before Dodo is
 * called.
 *
 * Takes a tier rather than a product ID, and resolves the ID here. Two reasons:
 * the product env vars are server-only (they have no NEXT_PUBLIC_ prefix, so a
 * client component reads them as undefined), and a client that can name an
 * arbitrary product ID can check out against a product we didn't intend to sell.
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const client = getDodoClient();
    const body = await req.json().catch(() => ({}));
    const { tier, metadata } = body as { tier?: string; metadata?: Record<string, string> };

    if (typeof tier !== 'string' || !SELLABLE.includes(tier)) {
      return NextResponse.json({ error: 'A valid paid tier is required' }, { status: 400 });
    }

    const product_id = PLANS[tier as PlanTier].dodoProductId;
    if (!product_id) {
      console.error(`[checkout] No Dodo product configured for tier "${tier}"`);
      return NextResponse.json({ error: 'This plan is not available right now' }, { status: 503 });
    }

    // Returning buyer: attach the Dodo customer we already know about so they
    // skip re-entering email, name and address entirely.
    //
    // Deliberately NOT prefilling for first-time buyers. Dodo's NewCustomer
    // requires an email, and the only address this app holds is the synthetic
    // `<x_user_id>@x.user.local` used for Supabase auth — X OAuth never gives us
    // a real one. Sending that would persist an undeliverable address (immutable
    // for the session), so receipts, renewal notices and failed-payment warnings
    // would silently go nowhere. The one field they type is the only real
    // contact channel we ever get.
    const { data: existing, error: existingError } = await supabase
      .from('subscriptions')
      .select('dodo_customer_id, dodo_subscription_id, status')
      .eq('user_id', user.id)
      .not('dodo_customer_id', 'is', null)
      .maybeSingle();

    if (existingError) {
      console.error('[checkout] Could not verify existing subscription:', existingError.message);
      return NextResponse.json(
        { error: 'We could not verify your current plan. Please try again.' },
        { status: 503 }
      );
    }

    // Dodo does not de-duplicate subscriptions at checkout. A second checkout
    // for the same customer creates a second recurring charge, while our local
    // table can hold only one subscription per user. Refuse a new checkout if
    // either the local source says the user is still entitled or Dodo reports
    // any remotely billable subscription for this customer.
    if (existing?.status === 'active' || existing?.status === 'trialing') {
      return NextResponse.json(
        {
          code: 'active_subscription',
          error: 'You already have an active subscription. Manage or cancel it from Billing before starting another plan.',
        },
        { status: 409 }
      );
    }

    if (existing?.dodo_customer_id) {
      try {
        for await (const subscription of client.subscriptions.list({
          customer_id: existing.dodo_customer_id,
          page_size: 100,
        })) {
          if (isLiveDodoSubscriptionStatus(subscription.status)) {
            return NextResponse.json(
              {
                code: 'active_subscription',
                error: 'You already have a subscription that may renew. Manage it from Billing before starting another plan.',
              },
              { status: 409 }
            );
          }
        }
      } catch (err) {
        // Fail closed: taking no payment is preferable to risking two renewals.
        console.error('[checkout] Could not verify Dodo subscriptions:', err);
        return NextResponse.json(
          { error: 'We could not verify your billing account. Please try again.' },
          { status: 503 }
        );
      }
    }

    const session = await client.checkoutSessions.create({
      product_cart: [{ product_id, quantity: 1 }],
      ...(existing?.dodo_customer_id
        ? { customer: { customer_id: existing.dodo_customer_id } }
        : {}),
      // Stamped from the session, not the request body — the webhook trusts
      // this to attribute the subscription to an account.
      metadata: { ...metadata, supabase_user_id: user.id },
      return_url: `${process.env.DODO_PAYMENTS_RETURN_URL}?checkout=success`,
      minimal_address: true,
      feature_flags: {
        allow_phone_number_collection: false,
        allow_tax_id: false,
        redirect_immediately: true,
      },
    });

    return NextResponse.json({
      checkout_url: session.checkout_url,
      session_id: session.session_id,
    });
  } catch (err) {
    console.error('[checkout] Error:', err);
    const message = err instanceof Error ? err.message : 'Checkout failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
