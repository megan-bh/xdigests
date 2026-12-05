import { NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';

let _handler: ((req: Request) => Promise<Response>) | null = null;

function getHandler() {
  if (_handler) return _handler;

  const bearerToken = process.env.DODO_PAYMENTS_API_KEY;
  if (!bearerToken) return null;

  // Loaded on first use so a build or a billing-off install never needs it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { CustomerPortal } = require('@dodopayments/nextjs');

  _handler = CustomerPortal({
    bearerToken,
    environment: process.env.DODO_PAYMENTS_ENVIRONMENT as 'test_mode' | 'live_mode',
  });

  return _handler;
}

/**
 * GET /api/dodo/portal
 *
 * Returns a billing-portal link for the signed-in user.
 *
 * The customer ID is looked up from the caller's own subscription row and the
 * request is rewritten before it reaches Dodo's handler. Any `customer_id` in
 * the incoming query string is ignored — that handler will happily mint a
 * portal link for whatever ID it is given, so trusting the client here would
 * expose any customer's billing to anyone who could guess or obtain their ID.
 */
export async function GET(req: Request) {
  const handler = getHandler();
  if (!handler) {
    return NextResponse.json({ error: 'Payments not configured' }, { status: 503 });
  }

  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const admin = createAdminClient();
  const { data: subscription } = await admin
    .from('subscriptions')
    .select('dodo_customer_id')
    .eq('user_id', user.id)
    .maybeSingle();

  if (!subscription?.dodo_customer_id) {
    return NextResponse.json({ error: 'No billing account found' }, { status: 404 });
  }

  const url = new URL(req.url);
  url.searchParams.set('customer_id', subscription.dodo_customer_id);

  return handler(new Request(url, { headers: req.headers, method: 'GET' }));
}
