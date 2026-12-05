'use client';

import { Suspense, useState } from 'react';
import { Loader2, CreditCard, ExternalLink, AlertTriangle, Check } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { CancelSubscriptionButton } from '@/components/billing/cancel-subscription-button';
import { useSubscription } from '@/hooks/use-subscription';
import { PricingCard } from '@/components/pricing/pricing-card';
import { FeatureText } from '@/components/pricing/feature-text';
import type { BillingInterval } from '@/components/pricing/pricing-card';
import { PLANS, PRO_TIERS, normalizeTier, isPro as isProTier } from '@/lib/plans';
import { cn } from '@/lib/utils';

const statusBadge: Record<string, { label: string; className: string }> = {
  active: { label: 'Active', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' },
  trialing: { label: 'Trial', className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300' },
  past_due: { label: 'Past Due', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300' },
  canceled: { label: 'Canceled', className: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300' },
};

function BillingContent() {
  const {
    subscription,
    isActive,
    isPro,
    isPastDue,
    willCancel,
    planTier,
    loading,
    checkout,
    manageSubscription,
    cancelSubscription,
    resumeSubscription,
  } = useSubscription();
  // Monthly by default, matching the public pricing page.
  const [billingInterval, setBillingInterval] = useState<BillingInterval>('month');
  const [resumeBusy, setResumeBusy] = useState(false);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const currentPlan = PLANS[planTier];
  const proPlan = PLANS[PRO_TIERS[billingInterval]];
  const status = subscription?.status ?? 'inactive';
  const badge = statusBadge[status];
  // past_due is not a grace period: resolveTier already treats it as free, so
  // planTier (and currentPlan) say Free. Name the plan the failed payment was
  // for, so the banner can say what updating the card brings back.
  const lapsedTier = normalizeTier(subscription?.plan_tier);
  const lapsedPlanName = isProTier(lapsedTier) ? PLANS[lapsedTier].name : 'paid';

  const renewalDate = subscription?.current_period_end
    ? new Date(subscription.current_period_end).toLocaleDateString('en-US', {
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      })
    : null;

  const canCancel = isActive && isPro && !willCancel && !!subscription?.dodo_subscription_id;
  const canManageBilling = !!subscription?.dodo_customer_id;

  return (
    <div className="space-y-8">
      {/* Warning banner for past_due or canceled */}
      {(isPastDue || status === 'canceled') && (
        <div className={cn(
          'flex items-center gap-3 rounded-lg border p-4',
          isPastDue ? 'border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/30' : 'border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950/30'
        )}>
          <AlertTriangle className={cn('h-5 w-5 shrink-0', isPastDue ? 'text-amber-500' : 'text-red-500')} />
          <div className="flex-1">
            <p className="text-sm font-medium">
              {isPastDue
                ? `Your last payment didn't go through, so your ${lapsedPlanName} plan is paused and paid features are off. Update your payment method to restore it.`
                : 'Your subscription has been canceled. Re-subscribe to regain access to paid features.'}
            </p>
          </div>
          {subscription?.dodo_customer_id && (
            <Button size="sm" variant="outline" onClick={manageSubscription}>
              {isPastDue ? 'Update Payment' : 'Re-subscribe'}
            </Button>
          )}
        </div>
      )}

      {/* Cancellation notice — with a one-click undo, since changing your mind
          before the period ends should be as easy as cancelling was. */}
      {willCancel && (
        <div className="flex flex-col gap-3 rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/30 p-4 sm:flex-row sm:items-center">
          <AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" />
          <p className="flex-1 text-sm font-medium">
            {renewalDate
              ? `Your subscription is set to cancel on ${renewalDate}. You keep full access until then, and you won't be charged again.`
              : "Your subscription is set to cancel at the end of the current period. You keep full access until then, and you won't be charged again."}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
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
            Resume subscription
          </Button>
        </div>
      )}

      {/* Current Plan Card */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-lg">Current Plan</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-3">
                <h3 className="text-2xl font-bold">{currentPlan.name}</h3>
                {currentPlan.price > 0 && (
                  <span className="text-lg text-muted-foreground">
                    ${currentPlan.price}/{currentPlan.interval === 'year' ? 'year' : 'mo'}
                  </span>
                )}
                {badge && (
                  <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-semibold', badge.className)}>
                    {badge.label}
                  </span>
                )}
              </div>
              {currentPlan.interval === 'year' && currentPlan.price > 0 && (
                <p className="text-sm text-muted-foreground">
                  ~${(currentPlan.price / 12).toFixed(2)}/mo
                </p>
              )}
              {renewalDate && isActive && !willCancel && (
                <p className="text-sm text-muted-foreground">
                  Renews {renewalDate}
                </p>
              )}
            </div>
            {/* Two different Dodo ids, two different gates. The portal needs the
                *customer*; cancelling needs the *subscription*. Gating both on
                dodo_customer_id hid the cancel button from anyone whose row had
                one and not the other — a cancel path that silently disappears
                is exactly what the cancel endpoint exists to avoid. */}
            {isActive && (canManageBilling || canCancel) && (
              <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
                {canManageBilling && (
                  <Button variant="outline" onClick={manageSubscription}>
                    <CreditCard className="mr-2 h-4 w-4" />
                    Manage Billing
                    <ExternalLink className="ml-2 h-3 w-3" />
                  </Button>
                )}
                {canCancel && (
                  <CancelSubscriptionButton
                    planName={currentPlan.name}
                    renewalDate={renewalDate}
                    onCancel={cancelSubscription}
                  />
                )}
              </div>
            )}
          </div>

          {/* Current plan features */}
          <div className="mt-4 pt-4 border-t">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-2">
              What you get
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {currentPlan.features.map((feature) => (
                <div key={feature} className="flex items-center gap-2 text-sm">
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  <span>
                    <FeatureText text={feature} />
                  </span>
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* A fresh Dodo checkout always creates another recurring subscription,
          so only users without an active paid plan may enter checkout here —
          and Pro is the only thing to buy. (/api/dodo/checkout refuses a
          second subscription on the server too.) */}
      {!isPro && !isPastDue && (
        <div>
          <h2 className="text-lg font-semibold mb-1">Upgrade to {proPlan.name}</h2>
          <p className="text-sm text-muted-foreground mb-4">
            Your full history with the Chrome extension, up to{' '}
            {proPlan.libraryLimit.toLocaleString('en-US')} bookmarks, and{' '}
            {proPlan.studioMonthlyQuestions} questions a month.
          </p>
          <div className="max-w-sm">
            <PricingCard
              plan={proPlan}
              ctaLabel="Upgrade"
              onIntervalChange={setBillingInterval}
              onCtaClick={async () => {
                try {
                  await checkout(proPlan.tier);
                } catch (err) {
                  toast.error((err as Error).message);
                }
              }}
            />
          </div>
        </div>
      )}

    </div>
  );
}

export default function BillingPage() {
  return (
    <div className="px-4 py-6 sm:px-6 sm:py-8 pb-20 lg:pb-8 max-w-5xl mx-auto">
      <div className="mb-6">
        <h1 className="text-2xl font-bold">Subscription</h1>
        <p className="text-muted-foreground text-sm">Manage your plan and billing</p>
      </div>
      <Suspense fallback={<Loader2 className="h-6 w-6 animate-spin" />}>
        <BillingContent />
      </Suspense>
    </div>
  );
}
