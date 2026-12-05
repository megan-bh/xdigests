import type { Metadata } from 'next';
import { SiteFooter, SiteHeader } from '@/components/landing/site-chrome';
import { PricingPlans } from '@/components/pricing/pricing-plans';

/**
 * Pricing. The landing page's header, footer, tokens and type, so the page one
 * tap from the landing page looks like the same product, in light and dark.
 * Plan names, prices, features, the billing toggle and the recurring-billing
 * disclosure all come from src/lib/plans.ts via <PricingCard>; the only client
 * JavaScript is the toggle (<PricingPlans>).
 */

export const metadata: Metadata = {
  title: 'Pricing · xDigests',
  description: 'Start free. Go Pro when you want your whole library working for you. Cancel anytime.',
  alternates: { canonical: '/pricing' },
};

export default function PricingPage() {
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <SiteHeader current="pricing" />

      <main>
        <section className="mx-auto max-w-6xl px-4 pb-16 pt-6 md:px-8 md:pt-10 lg:pb-24 lg:pt-14">
          <div className="max-w-2xl">
            <h1 className="text-[2.6rem] font-semibold leading-[1.04] tracking-[-0.035em] sm:text-6xl">
              Simple, transparent <span className="block text-muted-foreground">pricing</span>
            </h1>
            <p className="mt-5 max-w-xl text-[17px] leading-relaxed text-muted-foreground sm:text-xl sm:leading-relaxed">
              Start free. Go Pro when you want your whole library working for you. Cancel anytime.
            </p>
          </div>

          <div className="mt-10 lg:mt-12">
            <PricingPlans />
          </div>

          <p className="mt-8 text-sm text-muted-foreground">
            All plans include encrypted token storage and data export.
          </p>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
