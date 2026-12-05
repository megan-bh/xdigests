/**
 * Next.js calls register() once when a server process starts (this file must
 * sit beside src/app to be picked up). It is skipped during `next build`.
 *
 * Here: one log line naming any missing required env vars, then the
 * in-process scheduler (src/lib/scheduler.ts) — production Node server only.
 * Not in `next dev`, which shares the production database, and not on the
 * Edge runtime. DISABLE_SCHEDULER=1 keeps it off for a local `next start`.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const { logEnvCheck } = await import('@/lib/env');
  logEnvCheck();

  if (process.env.NODE_ENV !== 'production') return;
  if (process.env.VITEST) return;
  if (['1', 'true'].includes((process.env.DISABLE_SCHEDULER ?? '').trim().toLowerCase())) {
    console.log('[scheduler] disabled by DISABLE_SCHEDULER');
    return;
  }

  const { startScheduler } = await import('@/lib/scheduler');
  startScheduler();
}
