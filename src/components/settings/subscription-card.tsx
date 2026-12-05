'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CreditCard, ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { CancelSubscriptionButton } from '@/components/billing/cancel-subscription-button';
import { useSubscription } from '@/hooks/use-subscription';
import { PLANS, normalizeTier, isPro as isProTier } from '@/lib/plans';
import { cn } from '@/lib/utils';

const statusBadge: Record<string, { label: string; className: string }> = {
  active: { label: 'Active', className: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20' },
  trialing: { label: 'Trial', className: 'bg-blue-500/10 text-blue-700 dark:text-blue-400 border-blue-500/20' },
  past_due: { label: 'Past Due', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20' },
  canceled: { label: 'Canceled', className: 'bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/20' },
};

/**
 * Subscription summary for the Settings page.
 *
 * Settings is where people go to end things — it already holds Delete Account —
 * so a paid plan with no cancel control anywhere on this page reads as a dark
 * pattern even though the control existed all along on /billing. This surfaces
 * the same plan state and the same cancel flow here.
 */
export function SubscriptionCard() {
  const {
    subscription,
    isActive,
    isPro,
    isPastDue,
    willCancel,
    planTier,
    loading,
    manageSubscription,
    cancelSubscription,
    resumeSubscription,
  } = useSubscription();
  const [resumeBusy, setResumeBusy] = useState(false);

  const plan = PLANS[planTier];
  const status = subscription?.status ?? 'inactive';
  const badge = statusBadge[status];
  // past_due already resolves to Free (resolveTier), so `plan` is Free here.
  // Name the plan the failed payment was for instead of offering an "Upgrade"
  // that /billing deliberately hides from past_due accounts.
  const lapsedTier = normalizeTier(subscription?.plan_tier);
  const lapsedPlanName = isProTier(lapsedTier) ? PLANS[lapsedTier].name : 'paid';

  const renewalDate = subscription?.current_period_end
    ? new Date(subscription.current_period_end).toLocaleDateString('en-US', {
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      })
    : null;

  // Cancelling needs the Dodo *subscription*; the billing portal needs the Dodo
  // *customer*. Gating cancel on the customer id — as the billing page used to —
  // hides it from anyone whose row has one and not the other.
  const canCancel = isActive && isPro && !willCancel && !!subscription?.dodo_subscription_id;
  const canManageBilling = !!subscription?.dodo_customer_id;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <div className="rounded-lg p-1.5 bg-violet-500/8 dark:bg-violet-500/15">
            <CreditCard className="h-4 w-4 text-violet-600 dark:text-violet-400" />
          </div>
          Subscription
        </CardTitle>
        <CardDescription>Your plan and billing</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {loading ? (
          <Skeleton className="h-20" />
        ) : (
          <>
            <div className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold">{plan.name}</p>
                  {plan.price > 0 && (
                    <span className="text-sm text-muted-foreground">
                      ${plan.price}/{plan.interval === 'year' ? 'year' : 'mo'}
                    </span>
                  )}
                  {badge && (
                    <span className={cn('rounded-full border px-2 py-0.5 text-xs font-medium', badge.className)}>
                      {badge.label}
                    </span>
                  )}
                </div>

                <p className="text-sm text-muted-foreground">
                  {isPastDue
                    ? `Your last payment didn't go through, so your ${lapsedPlanName} plan is paused. Update your payment method to restore it.`
                    : willCancel
                    ? renewalDate
                      ? `Cancels on ${renewalDate}. You keep full access until then.`
                      : 'Cancels at the end of the current period. You keep full access until then.'
                    : renewalDate && isActive
                    ? `Renews ${renewalDate}`
                    : isPro
                    ? 'Active'
                    : `Free plan — keeps your ${PLANS.free.libraryLimit.toLocaleString('en-US')} most recent bookmarks`}
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {!isPro && !isPastDue && (
                  <Button asChild size="sm">
                    <Link href="/billing">Upgrade</Link>
                  </Button>
                )}

                {willCancel && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={resumeBusy}
                    onClick={async () => {
                      setResumeBusy(true);
                      try {
                        await resumeSubscription();
                        toast.success('Subscription resumed — it will renew as usual.');
                      } catch (err) {
                        toast.error((err as Error).message);
                      } finally {
                        setResumeBusy(false);
                      }
                    }}
                  >
                    {resumeBusy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Resume
                  </Button>
                )}

                {canManageBilling && (
                  <Button size="sm" variant={isPastDue ? 'default' : 'outline'} onClick={manageSubscription}>
                    {isPastDue ? 'Update payment' : 'Manage billing'}
                    <ExternalLink className="ml-2 h-3 w-3" />
                  </Button>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button asChild variant="link" className="h-auto p-0 text-sm">
                <Link href="/billing">{isPro ? 'View plan details' : 'Compare plans'}</Link>
              </Button>

              {canCancel && (
                <CancelSubscriptionButton
                  className="h-auto p-0 text-sm hover:bg-transparent"
                  planName={plan.name}
                  renewalDate={renewalDate}
                  onCancel={cancelSubscription}
                />
              )}
            </div>

            {/* A paid plan we can't cancel from here would otherwise just be a
                missing button. Say why, and give them a route that works. */}
            {isActive && isPro && !willCancel && !subscription?.dodo_subscription_id && (
              <p className="text-sm text-muted-foreground">
                This plan wasn&apos;t set up through checkout, so it can&apos;t be cancelled here.{' '}
                <Link href="/help" className="underline underline-offset-2 hover:text-foreground">
                  Contact support
                </Link>{' '}
                and we&apos;ll take care of it.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
