'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { resolveTier, isPro as isProTier, isEntitlingStatus } from '@/lib/plans';
import type { PlanTier } from '@/lib/plans';

export interface Subscription {
  id: string;
  user_id: string;
  dodo_customer_id: string | null;
  dodo_subscription_id: string | null;
  /** The stored value — may be a retired name (e.g. premium_monthly); read `planTier`. */
  plan_tier: string;
  status: 'inactive' | 'active' | 'canceled' | 'past_due' | 'trialing';
  current_period_end: string | null;
  cancel_at_period_end: boolean;
}

const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 30000;

/**
 * The post-checkout confirmation, as one explicit state. Dodo redirects the
 * buyer back before its webhook lands, so a checkout return has to wait for
 * the subscription row to activate:
 *
 *   none ── (not a ?checkout=success visit)
 *   confirming ──row active──────────────▶ confirmed
 *        └──── 30s without it (or errors) ─▶ unconfirmed
 *
 * Latched on mount and never reset by the URL cleanup below. It used to be
 * implicit in `loading || !isPro`, which had no exit: once polling gave up,
 * the "Confirming your payment" spinner stayed forever.
 */
export type CheckoutConfirmation = 'none' | 'confirming' | 'confirmed' | 'unconfirmed';

function stripCheckoutParam() {
  const url = new URL(window.location.href);
  url.searchParams.delete('checkout');
  window.history.replaceState({}, '', url.pathname + url.search);
}

export function useSubscription() {
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  // True until the first fetch settles. NOT held during checkout polling —
  // read `checkoutConfirmation` for that.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const searchParams = useSearchParams();
  const isCheckoutReturn = searchParams.get('checkout') === 'success';
  const [checkoutConfirmation, setCheckoutConfirmation] = useState<CheckoutConfirmation>(
    () => (isCheckoutReturn ? 'confirming' : 'none')
  );
  const pollStartRef = useRef<number>(0);

  const fetchSubscription = useCallback(async (): Promise<Subscription | null> => {
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return null;

    const { data, error } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('user_id', user.id)
      .single();

    if (error && error.code !== 'PGRST116') {
      throw error;
    }

    return data;
  }, []);

  useEffect(() => {
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    // An in-flight fetch can outlive the effect; without this it would
    // schedule a fresh poll after unmount.
    let cancelled = false;

    /** Keep polling while the confirmation window is open; true if scheduled. */
    const pollAgain = (): boolean => {
      if (!pollStartRef.current) pollStartRef.current = Date.now();
      if (Date.now() - pollStartRef.current >= POLL_TIMEOUT_MS) return false;
      pollTimer = setTimeout(load, POLL_INTERVAL_MS);
      return true;
    };

    const load = async () => {
      try {
        const data = await fetchSubscription();
        if (cancelled) return;
        setSubscription(data);

        if (isCheckoutReturn) {
          if (isEntitlingStatus(data?.status)) {
            setCheckoutConfirmation('confirmed');
          } else if (pollAgain()) {
            return;
          } else {
            setCheckoutConfirmation('unconfirmed');
          }
          // Confirmed or given up — either way the param has done its job.
          stripCheckoutParam();
        }
      } catch (err) {
        if (cancelled) return;
        // A blip mid-confirmation is retried inside the window, not fatal.
        if (isCheckoutReturn && pollAgain()) return;
        setError(err as Error);
        if (isCheckoutReturn) {
          setCheckoutConfirmation('unconfirmed');
          stripCheckoutParam();
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    load();

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [fetchSubscription, isCheckoutReturn]);

  // Every "is this plan live?" question goes through isEntitlingStatus, the
  // same predicate resolveTier uses — an inline `=== 'active'` here once made
  // a trialing plan entitled but never "cancelling" or "confirmed".
  const isActive = isEntitlingStatus(subscription?.status);
  const isPastDue = subscription?.status === 'past_due';
  const willCancel = !!subscription?.cancel_at_period_end && isActive;

  // resolveTier is the shared entitlement definition — it handles the
  // active/trialing statuses and maps retired tier names onto Pro. The server
  // routes use the same function, so client and server can't disagree about
  // who is on what plan.
  const planTier: PlanTier = resolveTier(subscription);
  const isPro = isProTier(planTier);

  // Takes a tier, not a product ID: the Dodo product env vars are server-only,
  // so `PLANS[tier].dodoProductId` is always null in the browser bundle.
  const checkout = async (tier: PlanTier, metadata?: Record<string, string>) => {
    const res = await fetch('/api/dodo/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier, ...(metadata && { metadata }) }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new Error(data.error || 'Checkout could not be started. Please try again.');
    }

    if (data.checkout_url) {
      window.location.href = data.checkout_url;
    }

    return data;
  };

  /**
   * Schedule cancellation for the end of the paid period, or undo it.
   * Refetches on success so the card reflects the new state immediately.
   */
  const setCancellation = async (action: 'cancel' | 'resume') => {
    const res = await fetch('/api/dodo/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new Error(data.error || 'Something went wrong. Please try again.');
    }

    const latest = await fetchSubscription();
    setSubscription(latest);
    return data;
  };

  const cancelSubscription = () => setCancellation('cancel');
  const resumeSubscription = () => setCancellation('resume');

  const manageSubscription = async () => {
    if (!subscription?.dodo_customer_id) return;

    const res = await fetch(
      `/api/dodo/portal?customer_id=${subscription.dodo_customer_id}`,
    );
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new Error(data.error || 'Billing could not be opened. Please try again.');
    }

    if (data.link) {
      window.location.href = data.link;
    }

    return data;
  };

  return {
    subscription,
    isActive,
    isPro,
    isPastDue,
    willCancel,
    planTier,
    loading,
    error,
    checkoutConfirmation,
    checkout,
    manageSubscription,
    cancelSubscription,
    resumeSubscription,
  };
}
