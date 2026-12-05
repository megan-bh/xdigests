import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  PLANS,
  PLAN_TIERS,
  PRO_TIERS,
  FREE_LIBRARY_LIMIT,
  PRO_LIBRARY_LIMIT,
  FAIR_USE_MONTHLY_POST_READS,
  normalizeTier,
  resolveTier,
  getTierLimits,
  isPro,
  isPaid,
  isPremium,
  canDeepImport,
  tierForProductId,
  annualSavingsPercent,
} from '@/lib/plans';

/**
 * Plan config is the boundary between what a user paid for and what the sync
 * engine will spend on their behalf. A paid tier that silently normalizes to
 * `free` strands a paying customer at the Free library; anything that
 * normalizes the other way hands out the extension and 10,000 bookmarks for
 * nothing. Both directions are pinned here.
 */

/** Every value `subscriptions.plan_tier` has ever held for a paying customer. */
const LEGACY_PAID_TIERS = ['premium_monthly', 'premium_annual', 'casual', 'power', 'pro', 'premium'];

describe('two plans', () => {
  it('has exactly one Free row and two Pro billing rows', () => {
    expect(PLAN_TIERS).toEqual(['free', 'pro_monthly', 'pro_annual']);
    expect([...PLAN_TIERS].sort()).toEqual(Object.keys(PLANS).sort());
    expect(PRO_TIERS).toEqual({ month: 'pro_monthly', year: 'pro_annual' });
  });
});

describe('normalizeTier', () => {
  it('passes current tiers through unchanged', () => {
    for (const tier of PLAN_TIERS) {
      expect(normalizeTier(tier)).toBe(tier);
    }
  });

  it('resolves every legacy paid tier name to Pro', () => {
    for (const legacy of LEGACY_PAID_TIERS) {
      expect(isPro(normalizeTier(legacy))).toBe(true);
    }
  });

  it('keeps the billing interval of a retired Premium row', () => {
    expect(normalizeTier('premium_monthly')).toBe('pro_monthly');
    expect(normalizeTier('premium_annual')).toBe('pro_annual');
    expect(normalizeTier('casual')).toBe('pro_monthly');
    expect(normalizeTier('power')).toBe('pro_monthly');
    expect(normalizeTier('pro')).toBe('pro_annual');
    expect(normalizeTier('premium')).toBe('pro_annual');
  });

  it('fails closed to Free for anything it does not recognize', () => {
    for (const unknown of ['enterprise', 'PRO_MONTHLY', 'Premium_Monthly', 'pro_lifetime', '', null, undefined]) {
      expect(normalizeTier(unknown)).toBe('free');
    }
  });

  it('does not resolve inherited object keys to a plan', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(normalizeTier(key)).toBe('free');
    }
  });
});

describe('resolveTier', () => {
  it('gives Pro to every legacy paid row while the subscription is entitled', () => {
    for (const plan_tier of [...LEGACY_PAID_TIERS, 'pro_monthly', 'pro_annual']) {
      expect(isPro(resolveTier({ plan_tier, status: 'active' }))).toBe(true);
      expect(isPro(resolveTier({ plan_tier, status: 'trialing' }))).toBe(true);
    }
  });

  it('gives Free to any paid row that is not entitled', () => {
    for (const status of ['past_due', 'canceled', 'inactive', null, undefined]) {
      expect(resolveTier({ plan_tier: 'premium_monthly', status })).toBe('free');
      expect(resolveTier({ plan_tier: 'pro_annual', status })).toBe('free');
    }
    expect(resolveTier(null)).toBe('free');
  });

  it('fails closed to Free for an unknown tier even on an active subscription', () => {
    expect(resolveTier({ plan_tier: 'enterprise', status: 'active' })).toBe('free');
  });
});

describe('isPro — the one entitlement check', () => {
  it('is true for both Pro rows and false for Free', () => {
    expect(isPro('pro_monthly')).toBe(true);
    expect(isPro('pro_annual')).toBe(true);
    expect(isPro('free')).toBe(false);
  });

  it('keeps Free off extension ingest, through every name that gate has had', () => {
    // canDeepImport is the old extension-ingest gate; the transitional aliases
    // must never re-open the extension to Free.
    expect(canDeepImport('free')).toBe(false);
    expect(isPaid('free')).toBe(false);
    expect(isPremium('free')).toBe(false);
  });

  it('collapses the old gates: the transitional aliases are isPro', () => {
    expect(isPaid).toBe(isPro);
    expect(isPremium).toBe(isPro);
    expect(canDeepImport).toBe(isPro);
  });
});

describe('tierForProductId', () => {
  it('returns null for an unrecognized product ID', () => {
    expect(tierForProductId('pdt_not_ours')).toBeNull();
  });

  it('returns null rather than matching an unconfigured product', () => {
    expect(PLANS.free.dodoProductId).toBeNull();
    expect(tierForProductId('')).toBeNull();
    expect(tierForProductId('null')).toBeNull();
    expect(tierForProductId('undefined')).toBeNull();
  });
});

/**
 * Product IDs are read from the environment at module load, so in a bare test
 * env they are all unset. Reload the module with them configured to prove the
 * mapping actually works — this is the path a Dodo webhook takes to decide
 * which plan a payment unlocked.
 */
describe('tierForProductId with configured product IDs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('maps both Pro products to their own rows, and only they are sold', async () => {
    vi.stubEnv('DODO_PRODUCT_PRO_MONTHLY', 'pdt_pro_monthly_live');
    vi.stubEnv('DODO_PRODUCT_PRO_ANNUAL', 'pdt_pro_annual_live');
    vi.stubEnv('DODO_PRODUCT_PREMIUM_MONTHLY', 'pdt_premium_monthly_live');
    vi.stubEnv('DODO_PRODUCT_PREMIUM_ANNUAL', 'pdt_premium_annual_live');
    vi.resetModules();

    const plans = await import('@/lib/plans');

    expect(plans.PLANS.pro_monthly.dodoProductId).toBe('pdt_pro_monthly_live');
    expect(plans.PLANS.pro_annual.dodoProductId).toBe('pdt_pro_annual_live');
    for (const tier of plans.PLAN_TIERS) {
      const id = plans.PLANS[tier].dodoProductId;
      if (id) expect(plans.tierForProductId(id)).toBe(tier);
    }
    // No row sells a Premium product.
    const sold = plans.PLAN_TIERS.map((t) => plans.PLANS[t].dodoProductId);
    expect(sold).not.toContain('pdt_premium_monthly_live');
    expect(sold).not.toContain('pdt_premium_annual_live');
  });

  it('still resolves a webhook for a retired Premium product — to Pro', async () => {
    vi.stubEnv('DODO_PRODUCT_PRO_MONTHLY', 'pdt_pro_monthly_live');
    vi.stubEnv('DODO_PRODUCT_PRO_ANNUAL', 'pdt_pro_annual_live');
    vi.stubEnv('DODO_PRODUCT_PREMIUM_MONTHLY', 'pdt_premium_monthly_live');
    vi.stubEnv('DODO_PRODUCT_PREMIUM_ANNUAL', 'pdt_premium_annual_live');
    vi.resetModules();

    const plans = await import('@/lib/plans');

    expect(plans.tierForProductId('pdt_premium_monthly_live')).toBe('pro_monthly');
    expect(plans.tierForProductId('pdt_premium_annual_live')).toBe('pro_annual');
    expect(plans.tierForProductId('pdt_someone_elses')).toBeNull();
  });

  it('works without the Premium product vars — they are optional', async () => {
    vi.stubEnv('DODO_PRODUCT_PRO_MONTHLY', 'pdt_pro_monthly_live');
    vi.stubEnv('DODO_PRODUCT_PRO_ANNUAL', 'pdt_pro_annual_live');
    vi.resetModules();

    const plans = await import('@/lib/plans');

    expect(plans.tierForProductId('pdt_pro_monthly_live')).toBe('pro_monthly');
    expect(plans.tierForProductId('pdt_pro_annual_live')).toBe('pro_annual');
    expect(plans.tierForProductId('')).toBeNull();
  });
});

describe('Pro monthly and annual are the same product', () => {
  const monthly = PLANS[PRO_TIERS.month];
  const annual = PLANS[PRO_TIERS.year];

  it('share the same feature array instance — one list, not two that drift', () => {
    expect(annual.features).toBe(monthly.features);
  });

  it('share the same name, tagline and limits', () => {
    expect(annual.name).toBe(monthly.name);
    expect(annual.tagline).toBe(monthly.tagline);
    expect(annual.libraryLimit).toBe(monthly.libraryLimit);
    expect(annual.syncCooldownMs).toBe(monthly.syncCooldownMs);
    expect(annual.studioMonthlyQuestions).toBe(monthly.studioMonthlyQuestions);
  });

  it('use the advertised prices and a savings badge derived from them', () => {
    expect(monthly.price).toBe(4.99);
    expect(monthly.interval).toBe('month');
    expect(annual.price).toBe(49);
    expect(annual.interval).toBe('year');
    expect(annualSavingsPercent()).toBe(Math.round((1 - 49 / (4.99 * 12)) * 100));
    expect(annualSavingsPercent()).toBe(18);
    expect(annual.badge).toBe('Save 18%');
  });
});

describe('limits', () => {
  it('gives Free a 200-bookmark library it can re-sync daily', () => {
    expect(FREE_LIBRARY_LIMIT).toBe(200);
    expect(PLANS.free.libraryLimit).toBe(200);
    // Finite and at most a day: Free is a recurring plan now, not one-time.
    expect(PLANS.free.syncCooldownMs).toBeGreaterThan(0);
    expect(PLANS.free.syncCooldownMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('gives Pro a 10,000-bookmark library and 15-minute syncs', () => {
    expect(PRO_LIBRARY_LIMIT).toBe(10_000);
    for (const tier of Object.values(PRO_TIERS)) {
      expect(PLANS[tier].libraryLimit).toBe(10_000);
      expect(PLANS[tier].syncCooldownMs).toBe(15 * 60 * 1000);
    }
  });

  it('never lets Pro store less or sync less often than Free', () => {
    expect(PLANS.free.libraryLimit).toBeLessThan(PLANS.pro_monthly.libraryLimit);
    expect(PLANS.free.syncCooldownMs).toBeGreaterThan(PLANS.pro_monthly.syncCooldownMs);
  });

  it('caps Studio questions per month on every plan — the LLM cost guard', () => {
    expect(PLANS.free.studioMonthlyQuestions).toBe(20);
    expect(PLANS.pro_monthly.studioMonthlyQuestions).toBe(300);
    expect(PLANS.pro_annual.studioMonthlyQuestions).toBe(300);
    // No plan is unmetered: Infinity here would mean unbounded LLM spend.
    for (const tier of PLAN_TIERS) {
      expect(Number.isFinite(PLANS[tier].studioMonthlyQuestions)).toBe(true);
      expect(PLANS[tier].studioMonthlyQuestions).toBeGreaterThan(0);
    }
  });

  it('keeps the fair-use X spend ceiling finite — it bounds every plan', () => {
    expect(FAIR_USE_MONTHLY_POST_READS).toBe(5000);
  });

  it('getTierLimits returns the config for the tier it is given', () => {
    for (const tier of PLAN_TIERS) {
      expect(getTierLimits(tier)).toBe(PLANS[tier]);
      expect(getTierLimits(tier).tier).toBe(tier);
    }
  });
});

describe('copy is generated from the numbers', () => {
  const text = (tier: keyof typeof PLANS) =>
    [...PLANS[tier].features, PLANS[tier].footnote ?? ''].join(' ');

  it('quotes the real Free limits', () => {
    expect(text('free')).toContain('200');
    expect(text('free')).toContain('20 questions');
  });

  it('quotes the real Pro limits and the extension', () => {
    expect(text('pro_monthly')).toContain('10,000');
    expect(text('pro_monthly')).toContain('300 questions');
    expect(text('pro_monthly')).toContain('[[Chrome extension]]');
  });

  it('discloses the exact recurring charge on each Pro row', () => {
    expect(PLANS.pro_monthly.footnote).toContain('Billed $4.99/month automatically until you cancel');
    expect(PLANS.pro_annual.footnote).toContain('Billed $49.00/year automatically until you cancel');
  });

  it('never mentions the retired plan or the old limits', () => {
    for (const tier of PLAN_TIERS) {
      const t = `${PLANS[tier].name} ${PLANS[tier].tagline} ${text(tier)}`;
      expect(t).not.toMatch(/premium/i);
      expect(t).not.toMatch(/one-time/i);
      expect(t).not.toMatch(/\b(25|500)\b/);
    }
  });
});

describe('PLANS shape', () => {
  it('every plan is internally consistent', () => {
    for (const tier of PLAN_TIERS) {
      const plan = PLANS[tier];
      expect(plan.tier).toBe(tier);
      expect(plan.name.length).toBeGreaterThan(0);
      expect(plan.cta.length).toBeGreaterThan(0);
      expect(plan.features.length).toBeGreaterThan(0);
      expect(plan.price).toBeGreaterThanOrEqual(0);
      expect(['month', 'year']).toContain(plan.interval);
      for (const line of [...plan.features, plan.footnote ?? '']) {
        // Highlight markers must be balanced or <FeatureText> prints the
        // literal brackets to users.
        expect((line.match(/\[\[/g) ?? []).length).toBe((line.match(/\]\]/g) ?? []).length);
      }
      // A library cap of 0 would lock the account out of syncing entirely.
      expect(plan.libraryLimit).toBeGreaterThan(0);
    }
  });
});
