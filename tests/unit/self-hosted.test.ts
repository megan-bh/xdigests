import { afterEach, describe, expect, it, vi } from 'vitest';
import { missingRequiredEnv, selfHosted } from '@/lib/env';

/**
 * Self-hosted mode (NEXT_PUBLIC_SELF_HOSTED=1) turns billing off: every user
 * resolves to Pro and the Dodo variables stop being required. It must be an
 * explicit opt-in — a missing payment key alone must never unlock anything.
 */
describe('self-hosted mode', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('is off unless the flag is set to 1 or true', () => {
    expect(selfHosted({})).toBe(false);
    expect(selfHosted({ NEXT_PUBLIC_SELF_HOSTED: '0' })).toBe(false);
    expect(selfHosted({ NEXT_PUBLIC_SELF_HOSTED: 'yes' })).toBe(false);
    expect(selfHosted({ NEXT_PUBLIC_SELF_HOSTED: '1' })).toBe(true);
    expect(selfHosted({ NEXT_PUBLIC_SELF_HOSTED: ' TRUE ' })).toBe(true);
  });

  it('requires the Dodo variables by default and drops them when self-hosted', () => {
    expect(missingRequiredEnv({})).toContain('DODO_PAYMENTS_API_KEY');

    const missing = missingRequiredEnv({ NEXT_PUBLIC_SELF_HOSTED: '1' });
    expect(missing.some((name) => name.startsWith('DODO_'))).toBe(false);
    // Everything else is still required.
    expect(missing).toContain('NEXT_PUBLIC_SUPABASE_URL');
    expect(missing).toContain('X_CLIENT_ID');
    expect(missing).toContain('AI_API_KEY');
  });

  it('leaves entitlement alone by default: no subscription is Free', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '');
    vi.resetModules();
    const { resolveTier, isPro } = await import('@/lib/plans');
    expect(resolveTier(null)).toBe('free');
    expect(isPro(resolveTier({ plan_tier: 'pro_monthly', status: 'canceled' }))).toBe(false);
  });

  it('gives every user Pro when self-hosted, whatever the subscription row says', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '1');
    vi.resetModules();
    const { resolveTier, isPro } = await import('@/lib/plans');
    expect(isPro(resolveTier(null))).toBe(true);
    expect(isPro(resolveTier({ plan_tier: 'free', status: 'canceled' }))).toBe(true);
  });
});
