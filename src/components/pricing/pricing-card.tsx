import { Check } from 'lucide-react';
import { FeatureText } from './feature-text';
import { cn } from '@/lib/utils';
import { annualSavingsPercent } from '@/lib/plans';
import type { PlanConfig } from '@/lib/plans';

export type BillingInterval = PlanConfig['interval'];

interface PricingCardProps {
  plan: PlanConfig;
  ctaHref?: string;
  isCurrent?: boolean;
  onCtaClick?: () => void;
  ctaLabel?: string;
  /**
   * When provided, the card renders a monthly/annual segmented control.
   * The selected interval is read off `plan.interval`, so the parent swaps
   * the plan it passes in rather than tracking two pieces of state.
   */
  onIntervalChange?: (interval: BillingInterval) => void;
}

/**
 * One plan, as /pricing and the in-app /billing page show it. Built on the
 * app's own tokens with the landing page's type and shapes (pill buttons, the
 * lavender `brand` accent), so it follows light and dark like the rest of the
 * site. Every word comes from the plan in src/lib/plans.ts.
 */
export function PricingCard({
  plan,
  ctaHref = '/login',
  isCurrent,
  onCtaClick,
  ctaLabel,
  onIntervalChange,
}: PricingCardProps) {
  const ctaClass = cn(
    'flex h-12 w-full items-center justify-center rounded-full text-[15px] font-semibold transition-opacity',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card',
    plan.highlighted
      ? 'bg-foreground text-background hover:opacity-90'
      : 'border border-border font-medium transition-colors hover:bg-accent'
  );

  return (
    <div
      className={cn(
        'relative flex h-full flex-col rounded-2xl border bg-card p-6 sm:p-7',
        plan.highlighted ? 'border-brand/45 shadow-[0_1px_2px_rgb(0_0_0/0.04),0_12px_32px_-12px_rgb(0_0_0/0.12)]' : 'border-border'
      )}
    >
      {/* The toggle already carries the savings copy, so the ribbon would double up */}
      {plan.badge && !onIntervalChange && (
        <div className="absolute -top-3 left-6">
          <span className="rounded-full bg-brand px-3 py-1 text-xs font-semibold text-brand-foreground">
            {plan.badge}
          </span>
        </div>
      )}

      <div>
        <h3 className="text-[15px] font-medium">{plan.name}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{plan.tagline}</p>
      </div>

      <div className="mt-5">
        <p className="flex items-baseline gap-1">
          <span className="text-[2.5rem] font-semibold leading-none tracking-tight tabular-nums">${plan.price}</span>
          {plan.price > 0 && (
            <span className="text-base text-muted-foreground">/{plan.interval === 'year' ? 'year' : 'mo'}</span>
          )}
        </p>
        {plan.interval === 'year' && plan.price > 0 && (
          <p className="mt-2 text-sm text-muted-foreground">~${(plan.price / 12).toFixed(2)}/mo</p>
        )}
      </div>

      {onIntervalChange && (
        <div className="mt-5 inline-flex self-start rounded-full bg-muted p-1" role="group" aria-label="Billing">
          <button
            type="button"
            onClick={() => onIntervalChange('month')}
            aria-pressed={plan.interval === 'month'}
            className={cn(
              'h-9 cursor-pointer rounded-full px-4 text-sm font-medium transition-colors',
              plan.interval === 'month'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            Monthly
          </button>
          <button
            type="button"
            onClick={() => onIntervalChange('year')}
            aria-pressed={plan.interval === 'year'}
            className={cn(
              'flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-4 text-sm font-medium transition-colors',
              plan.interval === 'year'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            Annual
            <span className="rounded-full bg-brand-soft px-1.5 py-0.5 text-[11px] font-semibold leading-tight text-brand">
              Save {annualSavingsPercent()}%
            </span>
          </button>
        </div>
      )}

      {/* Feature rows */}
      <ul className="mt-6 mb-6 flex-1 space-y-3">
        {plan.features.map((feature) => (
          <li key={feature} className="flex items-start gap-2.5 text-[15px] leading-snug">
            <Check className="mt-[0.15em] h-4 w-4 shrink-0 text-brand" strokeWidth={2.5} aria-hidden />
            <span>
              <FeatureText text={feature} />
            </span>
          </li>
        ))}
      </ul>

      {/* Conditions / small print — the details a buyer must understand */}
      {plan.footnote && (
        <p className="mb-6 border-t border-border/70 pt-4 text-[13px] leading-relaxed text-muted-foreground">
          <FeatureText text={plan.footnote} />
        </p>
      )}

      {isCurrent ? (
        <button disabled className="flex h-12 w-full cursor-not-allowed items-center justify-center rounded-full bg-muted text-[15px] font-medium text-muted-foreground">
          Current Plan
        </button>
      ) : onCtaClick ? (
        <button type="button" onClick={onCtaClick} className={cn(ctaClass, 'cursor-pointer')}>
          {ctaLabel ?? plan.cta}
        </button>
      ) : (
        <a href={ctaHref} className={ctaClass}>
          {ctaLabel ?? plan.cta}
        </a>
      )}
    </div>
  );
}
