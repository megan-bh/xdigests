'use client';

/**
 * Post-checkout confirmation.
 *
 * Dodo returns the buyer to /bookmarks?checkout=success, and until now nothing
 * on that page acknowledged the purchase — you paid and landed on an ordinary
 * screen, with no way to tell whether it worked. This is the acknowledgement.
 *
 * It has to tolerate the webhook being slower than the redirect: the plan is
 * often still 'free' for a second or two after landing, so the banner shows a
 * pending state while `useSubscription` polls (its `checkoutConfirmation`
 * state). If the window closes without an active plan, it says so and offers
 * a way out instead of spinning forever.
 */
import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Chrome, Clock, Sparkles, Loader2, X } from 'lucide-react';
import { useSubscription } from '@/hooks/use-subscription';
import { PLANS, X_API_RECENT_LIMIT } from '@/lib/plans';
import { Button } from '@/components/ui/button';

export function UpgradeCelebration() {
  const searchParams = useSearchParams();
  const { planTier, isPro, checkoutConfirmation } = useSubscription();

  // `useSubscription` strips ?checkout=success from the URL once it resolves,
  // so the signal has to be latched on first render or the banner would vanish
  // the moment the subscription confirms — exactly when it should appear.
  const [checkoutReturn] = useState(() => searchParams.get('checkout') === 'success');
  const [dismissed, setDismissed] = useState(false);

  if (!checkoutReturn || dismissed) return null;

  const plan = PLANS[planTier];

  // The confirmation window closed without an active plan (slow webhook,
  // abandoned checkout, or a network failure). Never a dead-end spinner.
  if (!isPro && checkoutConfirmation === 'unconfirmed') {
    return (
      <div className="mx-4 mt-3 flex items-start gap-3 rounded-xl border border-border/60 bg-muted/40 p-4">
        <Clock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">We haven&apos;t received payment confirmation yet.</p>
          <p className="mt-0.5 text-sm text-muted-foreground">
            If you were charged, your plan activates automatically within a few minutes — refresh
            then, or check{' '}
            <Link href="/billing" className="underline underline-offset-2 hover:text-foreground">
              Billing
            </Link>
            .
          </p>
        </div>
        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  }

  // Webhook hasn't landed yet — say so rather than showing nothing.
  if (!isPro) {
    return (
      <div className="mx-4 mt-3 flex items-center gap-3 rounded-xl border border-border/60 bg-muted/40 p-4">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">
          Confirming your payment — this usually takes a few seconds.
        </p>
      </div>
    );
  }

  return (
    <div className="mx-4 mt-3 overflow-hidden rounded-xl border border-emerald-500/25 bg-gradient-to-r from-emerald-500/10 via-emerald-500/5 to-transparent p-4">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 shrink-0 rounded-md bg-emerald-500/15 p-1.5">
          <Sparkles className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">
            You&apos;re on {plan.name} — welcome aboard.
          </p>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {`Hit Sync to bring in your ~${X_API_RECENT_LIMIT} most recent bookmarks now, then add the Chrome extension to import your full history — up to ${plan.libraryLimit.toLocaleString('en-US')} bookmarks.`}
          </p>
          <Button asChild size="sm" className="mt-3">
            <Link href="/extension/connect?from=upgrade">
              <Chrome className="size-3.5" />
              Set up Chrome extension
            </Link>
          </Button>
        </div>

        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}
