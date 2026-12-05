import { NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { getDodoClient } from '@/lib/dodo';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

/**
 * Dodo statuses after which a subscription can never charge again.
 *
 * Deletion cancels every subscription NOT in this set. Over Dodo's current
 * status union that is exactly `isLiveDodoSubscriptionStatus` (pending,
 * active, on_hold), but it is spelled as the complement on purpose: if Dodo
 * adds a status, a deleted account must err toward cancelling it, not toward
 * leaving it to renew with no owner.
 */
const TERMINAL_SUBSCRIPTION_STATUSES = new Set(['cancelled', 'failed', 'expired']);

function mayStillBill(status: string): boolean {
  return !TERMINAL_SUBSCRIPTION_STATUSES.has(status);
}

function isNotFoundError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'status' in error && error.status === 404;
}

type DodoClient = ReturnType<typeof getDodoClient>;

/**
 * Cancels every Dodo subscription that could still charge this account.
 *
 * Our table tracks one subscription per user, but Dodo checkout never
 * de-duplicated, so legacy accounts can own duplicates the row no longer
 * points at. Cancelling only the tracked one left those renewing after the
 * account — and the owner's only way to find them — was gone. So list
 * everything for the customer (as checkout does), and also check the tracked
 * id directly in case the row has no customer id or the listing missed it.
 *
 * Throws on any failure other than "Dodo has no such subscription": the
 * caller must not delete anything until every renewal is stopped. Already
 * cancelled ones are skipped, so a retry after a partial failure is safe.
 */
async function cancelEveryRenewal(
  dodo: DodoClient,
  row: { dodo_subscription_id?: string | null; dodo_customer_id?: string | null }
): Promise<void> {
  // subscription id → status as listed, or null when it must be retrieved
  const candidates = new Map<string, string | null>();

  if (row.dodo_customer_id) {
    try {
      for await (const sub of dodo.subscriptions.list({
        customer_id: row.dodo_customer_id,
        page_size: 100,
      })) {
        candidates.set(sub.subscription_id, sub.status);
      }
    } catch (err) {
      // A customer Dodo doesn't know has nothing that can renew.
      if (!isNotFoundError(err)) throw err;
    }
  }

  if (row.dodo_subscription_id && !candidates.has(row.dodo_subscription_id)) {
    candidates.set(row.dodo_subscription_id, null);
  }

  for (const [subscriptionId, listedStatus] of candidates) {
    try {
      const status = listedStatus ?? (await dodo.subscriptions.retrieve(subscriptionId)).status;
      if (!mayStillBill(status)) continue;

      const cancelled = await dodo.subscriptions.update(subscriptionId, { status: 'cancelled' });
      if (cancelled.status !== 'cancelled') {
        throw new Error(`Dodo returned status ${cancelled.status} for ${subscriptionId}`);
      }
    } catch (err) {
      // A missing remote subscription cannot renew.
      if (!isNotFoundError(err)) throw err;
    }
  }
}

/**
 * DELETE /api/account
 * Deletes the authenticated user's account and all data.
 *
 * Billing is cancelled before any local data is removed. This order is
 * deliberate: losing the Dodo subscription ID before cancellation could leave
 * a deleted account renewing with no way for its owner to stop the charge.
 */
async function deleteAccount() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit account deletion
  const rateLimit = await checkRateLimit(`account:${user.id}`, RATE_LIMITS.account);
  if (!rateLimit.allowed) {
    return NextResponse.json({ error: 'Too many requests. Please wait.' }, { status: 429 });
  }

  const admin = createAdminClient();

  // Use the service role for this lookup. A billing row may be in a state that
  // the user-facing RLS policy does not expose, but it can still be chargeable.
  const { data: subscription, error: subscriptionError } = await admin
    .from('subscriptions')
    .select('dodo_subscription_id, dodo_customer_id')
    .eq('user_id', user.id)
    .maybeSingle();

  if (subscriptionError) {
    console.error('[account-delete] Subscription lookup failed:', subscriptionError.message);
    return NextResponse.json(
      { error: 'We could not verify your billing status, so your account was not deleted. Please try again.' },
      { status: 500 }
    );
  }

  if (subscription?.dodo_subscription_id || subscription?.dodo_customer_id) {
    try {
      await cancelEveryRenewal(getDodoClient(), subscription);
    } catch (err) {
      // Every Dodo failure here is a blocker: never destroy the only local
      // reference to a potentially chargeable subscription.
      console.error('[account-delete] Immediate Dodo cancellation failed:', err);
      return NextResponse.json(
        {
          error:
            'We could not cancel your subscription, so your account was not deleted. Please try again or contact support.',
        },
        { status: 502 }
      );
    }
  }

  // contact_messages uses ON DELETE SET NULL so it would otherwise retain the
  // user's email and message after auth deletion. Remove linked submissions
  // explicitly before the foreign key is anonymized.
  const { error: contactDeleteError } = await admin
    .from('contact_messages')
    .delete()
    .eq('user_id', user.id);

  if (contactDeleteError) {
    console.error('[account-delete] Contact message deletion failed:', contactDeleteError.message);
    return NextResponse.json(
      {
        error:
          'We stopped any future renewal, but we could not finish deleting your account data. Please try again or contact support.',
      },
      { status: 500 }
    );
  }

  // A hard auth-user deletion is the database deletion boundary. Foreign keys
  // cascade from auth.users -> profiles and from profiles/auth.users into the
  // bookmark, category, sync, subscription, extension, Studio, brief, entity,
  // digest, usage, and archive-purchase tables.
  const { error: deleteError } = await admin.auth.admin.deleteUser(user.id, false);

  if (deleteError) {
    console.error('[account-delete] Auth user deletion failed:', deleteError.message);
    return NextResponse.json(
      {
        error:
          'We stopped any future renewal, but we could not finish deleting your account. Please try again or contact support.',
      },
      { status: 500 }
    );
  }

  // Clear the browser session after the hard delete. The auth user no longer
  // exists even if cookie clearing happens to fail, so this is best-effort.
  const { error: signOutError } = await supabase.auth.signOut();
  if (signOutError) {
    console.error('[account-delete] Session cookie cleanup failed:', signOutError.message);
  }

  return NextResponse.json({ success: true });
}

export async function DELETE() {
  try {
    return await deleteAccount();
  } catch (err) {
    console.error('[account-delete] Unexpected failure:', err);
    return NextResponse.json(
      {
        error:
          'We could not finish deleting your account. Please try again; any billing cancellation already completed remains effective.',
      },
      { status: 500 }
    );
  }
}
