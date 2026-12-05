/**
 * Plan configuration — the single source of truth for pricing and entitlements.
 *
 * Two plans. Pro is sold monthly or annually; the two Pro rows are one feature
 * set and differ only in billing interval, so the pricing page renders Pro as
 * one card with a toggle.
 *
 * - **Free** — Sign in with X imports your newest FREE_LIBRARY_LIMIT bookmarks.
 *   Re-syncing (once a day) keeps it your newest N: the rolling window in
 *   `evict_overflow_bookmarks()` trims the oldest untouched bookmarks after each
 *   completed sync. No Chrome extension.
 * - **Pro** — the X API for an instant start (it reaches only your ~800 most
 *   recent bookmarks), plus the Chrome extension for full history, up to
 *   PRO_LIBRARY_LIMIT stored.
 *
 * What a plan controls:
 * - `libraryLimit`           bookmarks kept — a rolling window, not a hard stop;
 *                            also what a first import stops at
 * - `syncCooldownMs`         minimum gap between one-click X API syncs
 * - `studioMonthlyQuestions` Ask (Studio) questions per calendar month
 * - extension ingest         Pro only — see `isPro`
 *
 * There is exactly one entitlement question in the codebase: `isPro(tier)`.
 * The abuse guards below it (FAIR_USE_MONTHLY_POST_READS, the daily sync cap,
 * the hidden library overflow buffer) apply to every plan and are deliberately
 * not pricing dimensions.
 *
 * Stored tier values: `subscriptions.plan_tier` still accepts the retired
 * `premium_monthly` / `premium_annual` (and older rows may hold names from even
 * earlier pricing). `normalizeTier` maps every one of them onto the Pro row of
 * the same billing interval, so all paid rows resolve to one Pro entitlement.
 */

export type PlanTier = 'free' | 'pro_monthly' | 'pro_annual';

export interface PlanConfig {
  tier: PlanTier;
  name: string;
  tagline: string;
  price: number;
  interval: 'month' | 'year';
  /** Total bookmarks kept on the account (rolling), and the first-import cap. */
  libraryLimit: number;
  /** Minimum gap between one-click X API syncs. Backfill slices are exempt. */
  syncCooldownMs: number;
  /**
   * Ask (Studio) questions per calendar month — the LLM cost guard. Every ask
   * is two model calls (~$0.01 worst case), so the cap bounds the tail, not the
   * average user: sized so a real person almost never hits it.
   */
  studioMonthlyQuestions: number;
  /**
   * Feature bullets. `[[double brackets]]` mark a phrase that renders as a
   * highlighted chip — see <FeatureText>. Anything printing these strings must
   * go through it, or the brackets show up literally.
   */
  features: string[];
  /**
   * Small print under the features — the conditions a user must understand
   * before choosing the plan, including the recurring-billing disclosure on
   * paid rows. Supports the same `[[double bracket]]` chip markup.
   */
  footnote?: string;
  cta: string;
  highlighted: boolean;
  badge?: string;
  dodoProductId: string | null;
  /**
   * @deprecated No plan caps how many new bookmarks arrive per month any more
   * (always Infinity). Kept only because the bookmarks page still reads it;
   * delete it together with that read.
   */
  monthlyNewLimit: number;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export const FREE_LIBRARY_LIMIT = 200;
export const PRO_LIBRARY_LIMIT = 10_000;

/**
 * Hidden slack above every plan's advertised libraryLimit. Syncs keep working
 * until limit + buffer, then evict_overflow_bookmarks() trims the oldest
 * UNTOUCHED bookmarks back to the advertised limit — a rolling "your latest N"
 * window instead of a hard stop at the first N ever imported. Deliberately
 * invisible: the UI advertises libraryLimit and never mentions this. The sync
 * engine's hard ceiling only bites when the whole overflow is user-touched
 * (starred / archived / notes / manually filed), which eviction never deletes.
 *
 * limit + buffer is also the most rows AI work ever covers for one account
 * (see `aiRowAllowance`).
 */
export const LIBRARY_OVERFLOW_BUFFER = 100;

/**
 * The most bookmarks AI work (categorize, embed, entity extraction) will cover
 * for one account: everything the plan can hold, overflow buffer included.
 * Every import path already stays inside this, so it only ever bites on rows
 * that arrived some other way. Enforced in src/lib/jobs/ai-allowance.ts.
 */
export function aiRowAllowance(tier: PlanTier): number {
  return PLANS[tier].libraryLimit + LIBRARY_OVERFLOW_BUFFER;
}

/**
 * Roughly how many of a user's most recent bookmarks X's API will return. An
 * undocumented depth wall, not a cost limit — for user-facing copy. (The sync
 * engine's wall *detection* threshold is its own, slightly lower, number.)
 */
export const X_API_RECENT_LIMIT = 800;

/**
 * Fair-use ceiling on X API posts read per user per calendar month, on every
 * plan. An abuse guard, not a tier: at $0.001 per post read it bounds any one
 * account's X spend at $5 a month. Quoted in the Terms, enforced in sync.ts.
 */
export const FAIR_USE_MONTHLY_POST_READS = 5000;

/** `10,000`, identically on the server and in the browser. */
const fmt = (n: number) => n.toLocaleString('en-US');

const FREE_STUDIO_QUESTIONS = 20;
const PRO_STUDIO_QUESTIONS = 300;

/**
 * Recurring-billing disclosure, shown before the buyer reaches checkout.
 *
 * "Cancel anytime" states the benefit; this states the obligation. Clear
 * disclosure of amount, interval and auto-renewal ahead of purchase is what the
 * FTC's negative-option rules, EU/UK pre-contract rules and the card networks'
 * recurring-billing rules all expect — and the pricing page, not the checkout,
 * is where the decision is actually made.
 */
const billingDisclosure = (price: number, interval: 'month' | 'year'): string =>
  `Billed $${price.toFixed(2)}/${interval} automatically until you cancel. Cancel anytime from Billing.`;

const PRO_NOTE =
  `X’s API reaches only your ~${X_API_RECENT_LIMIT} most recent bookmarks; older history comes in through ` +
  `the Chrome extension on desktop Chrome. Past ${fmt(PRO_LIBRARY_LIMIT)}, new bookmarks replace your ` +
  `oldest — starred, annotated and hand-filed ones are always kept.`;

/** Everything the two Pro rows share — one object, so they cannot drift. */
const PRO = {
  name: 'Pro',
  tagline: 'Your whole library, working for you',
  libraryLimit: PRO_LIBRARY_LIMIT,
  syncCooldownMs: 15 * MINUTE,
  studioMonthlyQuestions: PRO_STUDIO_QUESTIONS,
  features: [
    `Sign in with X and your ~${X_API_RECENT_LIMIT} most recent bookmarks come in right away`,
    'Your full history with the [[Chrome extension]]',
    `Up to ${fmt(PRO_LIBRARY_LIMIT)} bookmarks, with one-click sync`,
    `Ask your bookmarks — ${PRO_STUDIO_QUESTIONS} questions a month, with cited answers`,
    'AI topics, briefs and search',
  ],
  cta: 'Go Pro',
  highlighted: true,
  monthlyNewLimit: Infinity,
} satisfies Partial<PlanConfig>;

export const PLANS: Record<PlanTier, PlanConfig> = {
  free: {
    tier: 'free',
    name: 'Free',
    tagline: 'See what your bookmarks add up to',
    price: 0,
    interval: 'month',
    libraryLimit: FREE_LIBRARY_LIMIT,
    // "Once a day" without drifting later each day: 24h would refuse
    // tomorrow's sync for being a few minutes early.
    syncCooldownMs: 20 * HOUR,
    studioMonthlyQuestions: FREE_STUDIO_QUESTIONS,
    features: [
      `Your ${FREE_LIBRARY_LIMIT} most recent bookmarks, imported when you sign in with X`,
      'Re-sync once a day — new bookmarks come in, the oldest make room',
      `Ask your bookmarks — ${FREE_STUDIO_QUESTIONS} questions a month, with cited answers`,
      'AI topics, briefs and search',
    ],
    footnote:
      `Free keeps your newest ${FREE_LIBRARY_LIMIT}; starred, annotated and hand-filed bookmarks are never ` +
      `removed. No Chrome extension, so older history stays out of reach.`,
    cta: 'Start Free',
    highlighted: false,
    dodoProductId: null,
    monthlyNewLimit: Infinity,
  },
  pro_monthly: {
    ...PRO,
    tier: 'pro_monthly',
    price: 4.99,
    interval: 'month',
    footnote: `${billingDisclosure(4.99, 'month')} ${PRO_NOTE}`,
    dodoProductId: process.env.DODO_PRODUCT_PRO_MONTHLY ?? null,
  },
  pro_annual: {
    ...PRO,
    tier: 'pro_annual',
    price: 49,
    interval: 'year',
    footnote: `${billingDisclosure(49, 'year')} ${PRO_NOTE}`,
    // Derived below from the two prices so it can't drift out of sync with them.
    badge: undefined,
    dodoProductId: process.env.DODO_PRODUCT_PRO_ANNUAL ?? null,
  },
};

export const PLAN_TIERS: PlanTier[] = ['free', 'pro_monthly', 'pro_annual'];

/** The two Pro billing rows — the only things checkout sells. */
export const PRO_TIERS: Record<PlanConfig['interval'], PlanTier> = {
  month: 'pro_monthly',
  year: 'pro_annual',
};

/**
 * Stored tier names from retired pricing, each mapped onto the Pro row of the
 * same billing interval. Kept so a stale subscription row or an in-flight
 * webhook can never strand a paying user on Free. `premium_*` are still legal
 * values of the `plan_tier` CHECK constraint.
 */
const LEGACY_TIER_MAP: Record<string, PlanTier> = {
  premium_monthly: 'pro_monthly',
  premium_annual: 'pro_annual',
  casual: 'pro_monthly',
  power: 'pro_monthly',
  pro: 'pro_annual',
  premium: 'pro_annual',
};

/** Coerces any stored tier string into a PlanTier; anything unknown is Free. */
export function normalizeTier(tier: string | null | undefined): PlanTier {
  if (!tier) return 'free';
  if ((PLAN_TIERS as string[]).includes(tier)) return tier as PlanTier;
  // Own keys only: 'constructor' or 'toString' must not resolve to anything.
  return Object.prototype.hasOwnProperty.call(LEGACY_TIER_MAP, tier) ? LEGACY_TIER_MAP[tier] : 'free';
}

export function getTierLimits(tier: PlanTier): PlanConfig {
  return PLANS[tier];
}

/** Subscription statuses that grant paid features. */
export const ENTITLING_STATUSES = ['active', 'trialing'] as const;

/**
 * Whether a subscription status grants paid features. The one way to ask —
 * never compare against `'active'` inline: that is how `trialing` came to be
 * entitled in `resolveTier` but "not renewing" and "not confirmed" in the
 * client hook.
 */
export function isEntitlingStatus(status: string | null | undefined): boolean {
  return !!status && (ENTITLING_STATUSES as readonly string[]).includes(status);
}

/**
 * Self-hosted mode: NEXT_PUBLIC_SELF_HOSTED=1 turns billing off and gives
 * every signed-in user the Pro entitlement (extension import, the larger
 * library, the higher Ask quota). It is an explicit opt-in — a missing Dodo
 * key never unlocks anything — and it is NEXT_PUBLIC_ because the browser hook
 * (use-subscription) resolves the plan with the same function the server does.
 * Like every NEXT_PUBLIC_ variable it is fixed at build time.
 */
export const SELF_HOSTED = ['1', 'true'].includes(
  (process.env.NEXT_PUBLIC_SELF_HOSTED ?? '').trim().toLowerCase()
);

/**
 * The single definition of "what plan is this user actually on".
 *
 * Everything that gates a feature goes through here — the sync engine, the
 * extension ingest gate, the Studio quota, the usage endpoint and the client
 * hook — so client and server can never disagree about who is on what plan.
 */
export function resolveTier(
  subscription: { plan_tier?: string | null; status?: string | null } | null | undefined
): PlanTier {
  if (SELF_HOSTED) return 'pro_monthly';
  return isEntitlingStatus(subscription?.status)
    ? normalizeTier(subscription?.plan_tier)
    : 'free';
}

/**
 * The one entitlement check. Pro gets the Chrome extension (full history past
 * X's API wall), the 10,000 library, 15-minute syncs and 300 questions; Free
 * gets everything else in PLANS.free. Takes a resolved tier — pass the result
 * of `resolveTier`, never a raw `plan_tier` column.
 */
export function isPro(tier: PlanTier): boolean {
  return tier === 'pro_monthly' || tier === 'pro_annual';
}

/**
 * Dodo product id → tier. Read from the environment once, at module load.
 * Only the two Pro products are sold; the retired Premium products stay mapped
 * (onto Pro) so a webhook for an old Premium subscription still lands on a
 * paid plan instead of failing. Their env vars are optional.
 */
const PRODUCT_TIERS: ReadonlyArray<readonly [string | undefined, PlanTier]> = [
  [process.env.DODO_PRODUCT_PRO_MONTHLY, 'pro_monthly'],
  [process.env.DODO_PRODUCT_PRO_ANNUAL, 'pro_annual'],
  [process.env.DODO_PRODUCT_PREMIUM_MONTHLY, 'pro_monthly'],
  [process.env.DODO_PRODUCT_PREMIUM_ANNUAL, 'pro_annual'],
];

/** Maps a Dodo product ID back to its tier. Returns null when unrecognized. */
export function tierForProductId(productId: string): PlanTier | null {
  if (!productId) return null;
  for (const [id, tier] of PRODUCT_TIERS) {
    if (id && id === productId) return tier;
  }
  return null;
}

/** Annual savings vs paying monthly for Pro, as a whole percentage. */
export function annualSavingsPercent(): number {
  const yearAtMonthly = PLANS[PRO_TIERS.month].price * 12;
  if (yearAtMonthly === 0) return 0;
  return Math.round((1 - PLANS[PRO_TIERS.year].price / yearAtMonthly) * 100);
}

// Derived rather than written by hand: a hardcoded savings percentage silently
// becomes a lie the first time either price changes.
PLANS.pro_annual.badge = `Save ${annualSavingsPercent()}%`;

// --- Transitional aliases -----------------------------------------------------
// Screens owned by the in-flight UI rework (dashboard layout, bookmarks page,
// header upgrade button and plan badge) still import the pre-collapse names.
// Each now means exactly `isPro`. Switch those imports to `isPro`, then delete
// this block.

/** @deprecated Use `isPro`. */
export const isPaid = isPro;
/** @deprecated Use `isPro` — Premium is retired; its rows resolve to Pro. */
export const isPremium = isPro;
/** @deprecated Use `isPro` — the extension is a Pro feature. */
export const canDeepImport = isPro;
