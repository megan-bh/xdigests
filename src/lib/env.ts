/**
 * Every environment variable the app reads, in one place.
 *
 * REQUIRED: a core path (sign-in, sync, AI, billing) breaks without it.
 * OPTIONAL: has a default or gates something non-essential.
 *
 * Nothing here throws: a missing variable must not break `next build`. At
 * server start `logEnvCheck()` prints one line naming whatever is missing,
 * and /api/health?deep=1 reports which areas are configured.
 *
 * Self-hosted mode (NEXT_PUBLIC_SELF_HOSTED=1, see src/lib/plans.ts) turns
 * billing off, so the Dodo variables stop being required there.
 */

export const REQUIRED_ENV = {
  // Supabase (database + auth)
  NEXT_PUBLIC_SUPABASE_URL: 'db',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'db',
  SUPABASE_SERVICE_ROLE_KEY: 'db',
  // X sign-in (OAuth 2.0 PKCE) and the session/token secrets it depends on
  NEXT_PUBLIC_APP_URL: 'x_oauth',
  X_CLIENT_ID: 'x_oauth',
  X_CLIENT_SECRET: 'x_oauth',
  TOKEN_ENCRYPTION_KEY: 'x_oauth',
  SUPABASE_AUTH_SECRET: 'x_oauth',
  // Dodo Payments
  DODO_PAYMENTS_API_KEY: 'payments',
  DODO_PAYMENTS_WEBHOOK_KEY: 'payments',
  DODO_PAYMENTS_ENVIRONMENT: 'payments',
  DODO_PAYMENTS_RETURN_URL: 'payments',
  DODO_PRODUCT_PRO_MONTHLY: 'payments',
  DODO_PRODUCT_PRO_ANNUAL: 'payments',
  // The one AI provider (src/lib/ai/client.ts). OPENAI_API_KEY also satisfies it.
  AI_API_KEY: 'ai',
} as const;

export type EnvArea = (typeof REQUIRED_ENV)[keyof typeof REQUIRED_ENV];

/*
 * Optional:
 *   OPENAI_API_KEY     accepted in place of AI_API_KEY
 *   AI_BASE_URL        OpenAI-compatible endpoint; unset = OpenAI
 *   AI_CHAT_MODEL      unset = gpt-5.6-luna
 *   AI_EMBED_MODEL     must accept `dimensions`; unset = text-embedding-3-small
 *   NEXT_PUBLIC_SELF_HOSTED  1 = billing off, every user gets Pro (build-time)
 *   OPS_DASH_KEY       enables the founder stats page at /ops?key=…
 *   DISABLE_SCHEDULER  1 keeps the background scheduler off (a local `next start`)
 *   DODO_PRODUCT_PREMIUM_MONTHLY / DODO_PRODUCT_PREMIUM_ANNUAL
 *                      retired Premium products, no longer sold. Production
 *                      still has a legacy Premium subscription mapped through
 *                      DODO_PRODUCT_PREMIUM_MONTHLY: keep it set, or that
 *                      subscription's webhooks stop resolving to Pro
 *   X_API_BASE / X_AUTH_BASE  tests only: point X at a mock server
 */

type Env = Record<string, string | undefined>;

/** True when billing is switched off for a self-hosted install. */
export function selfHosted(env: Env = process.env): boolean {
  return ['1', 'true'].includes((env.NEXT_PUBLIC_SELF_HOSTED ?? '').trim().toLowerCase());
}

/** The required variables for this install: everything, minus Dodo when self-hosted. */
function requiredNames(env: Env): string[] {
  const names = Object.keys(REQUIRED_ENV) as (keyof typeof REQUIRED_ENV)[];
  return selfHosted(env) ? names.filter((name) => REQUIRED_ENV[name] !== 'payments') : names;
}

function isSet(env: Env, name: string): boolean {
  if (name === 'AI_API_KEY') return Boolean(env.AI_API_KEY?.trim() || env.OPENAI_API_KEY?.trim());
  return Boolean(env[name]?.trim());
}

/** Names of required variables that are unset or blank. */
export function missingRequiredEnv(env: Env = process.env): string[] {
  return requiredNames(env).filter((name) => !isSet(env, name));
}

/** True when every required variable for `area` is set. Never reveals values. */
export function areaConfigured(area: EnvArea, env: Env = process.env): boolean {
  return Object.entries(REQUIRED_ENV)
    .filter(([, a]) => a === area)
    .every(([name]) => isSet(env, name));
}

/** One line at server start: what's missing, or that nothing is. */
export function logEnvCheck(env: Env = process.env): void {
  const missing = missingRequiredEnv(env);
  if (missing.length > 0) {
    console.error(`[env] MISSING required environment variables: ${missing.join(', ')}`);
  } else {
    const mode = selfHosted(env) ? ' (self-hosted: billing off)' : '';
    console.log(`[env] all ${requiredNames(env).length} required environment variables are set${mode}`);
  }
}
