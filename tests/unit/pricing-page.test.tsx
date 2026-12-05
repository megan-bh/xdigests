import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import PricingPage from '@/app/pricing/page';
import { PLANS } from '@/lib/plans';

/**
 * /pricing was restyled onto the landing page's header, footer and tokens.
 * What must not change: every word of the plans (from src/lib/plans.ts), the
 * monthly/annual toggle and the recurring-billing disclosure.
 */

/** Plan copy as rendered: `[[chip]]` markup becomes plain text. */
const plain = (s: string) => s.replace(/\[\[(.+?)\]\]/g, '$1');
const bodyText = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';

describe('/pricing', () => {
  it('uses the landing page header and footer, not the old nav', () => {
    render(<PricingPage />);
    expect(screen.getAllByRole('link', { name: 'xDigests home' })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: 'Pricing' })[0]).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(screen.queryByText('Features')).toBeNull();
    expect(screen.queryByText('Get started')).toBeNull();
  });

  it('shows every word of both plans and the monthly disclosure by default', () => {
    render(<PricingPage />);
    const text = bodyText();
    for (const plan of [PLANS.free, PLANS.pro_monthly]) {
      for (const s of [plan.name, plan.tagline, plan.cta, ...plan.features, plan.footnote ?? '']) {
        expect(text).toContain(plain(s));
      }
    }
    expect(text).toContain('Billed $4.99/month automatically until you cancel. Cancel anytime from Billing.');
  });

  it('switches Pro to the annual row, disclosure included', () => {
    render(<PricingPage />);
    fireEvent.click(screen.getByRole('button', { name: /Annual/ }));
    const text = bodyText();
    expect(text).toContain(plain(PLANS.pro_annual.footnote!));
    expect(text).toContain('$49');
    expect(screen.getByRole('button', { name: /Annual/ })).toHaveAttribute('aria-pressed', 'true');
  });
});
