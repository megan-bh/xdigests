'use client';

import { useState } from 'react';
import { PricingCard, type BillingInterval } from '@/components/pricing/pricing-card';
import { PLANS, PRO_TIERS } from '@/lib/plans';

/**
 * The two plan cards on /pricing. The only client piece of the page: the Pro
 * card's monthly/annual toggle swaps which Pro row it shows.
 */
export function PricingPlans() {
  // Monthly by default: it is the lower commitment and the lower headline
  // price, so the first number a visitor sees is the smallest one they could
  // pay. The toggle on the Pro card still surfaces the annual saving.
  const [billingInterval, setBillingInterval] = useState<BillingInterval>('month');
  const proPlan = PLANS[PRO_TIERS[billingInterval]];

  return (
    <div className="grid grid-cols-1 items-stretch gap-4 md:grid-cols-2 lg:max-w-4xl">
      <PricingCard plan={PLANS.free} />
      <PricingCard plan={proPlan} onIntervalChange={setBillingInterval} />
    </div>
  );
}
