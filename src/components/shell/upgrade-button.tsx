'use client';

/**
 * Persistent upgrade affordance for Free users.
 *
 * Placement is the whole design here. The alternatives were a banner above the
 * bookmark list (steals space from the thing people came for, and gets
 * dismissed and never seen again) or leaving it to the profile dropdown (one
 * click too deep — nobody opens an avatar menu looking for a plan they don't
 * know they're missing).
 *
 * The top bar's account cluster is where billing mentally belongs, it's visible
 * on every screen without interrupting Library → Read → Ask, and it's the
 * convention users already know from other tools.
 *
 * It renders for Free only, and never while the plan is still loading — a
 * button that appears and then vanishes for paying users reads as a glitch.
 */
import Link from 'next/link';
import { Sparkles } from 'lucide-react';
import { useSubscription } from '@/hooks/use-subscription';
import { isPro } from '@/lib/plans';
import { cn } from '@/lib/utils';

export function UpgradeButton({ className }: { className?: string }) {
  const { planTier, loading } = useSubscription();

  if (loading || isPro(planTier)) return null;

  return (
    <Link
      href="/billing"
      className={cn(
        // Desktop only: on a phone the account menu carries "Upgrade", and the
        // top bar has no room to spare. Tinted with the one accent rather
        // than a second colour.
        'hidden md:inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium',
        'bg-brand-soft text-brand transition-colors hover:bg-brand/15',
        className
      )}
    >
      <Sparkles className="h-3.5 w-3.5" />
      Upgrade
    </Link>
  );
}
