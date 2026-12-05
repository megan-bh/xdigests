import { NextResponse, type NextRequest } from 'next/server';
import { areaConfigured, selfHosted } from '@/lib/env';
import { createAdminClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/health — Railway's healthcheck target: traffic only switches to a
 * new deployment once this answers 200. Deliberately dependency-free — it
 * asserts "the server is up", not "every backing service is healthy"; a
 * Supabase blip must not block a deploy.
 *
 * GET /api/health?deep=1 — for a human after a deploy. `db` is a real trivial
 * query; `ai`, `x_oauth` and `payments` mean "every required env var for it is
 * set" (src/lib/env.ts). Booleans only — never a value. 503 if any is false.
 * `payments` is left out when billing is off (NEXT_PUBLIC_SELF_HOSTED=1).
 */
export async function GET(request: NextRequest) {
  if (request.nextUrl.searchParams.get('deep') !== '1') {
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  }

  const checks = {
    db: await dbReachable(),
    ai: areaConfigured('ai'),
    x_oauth: areaConfigured('x_oauth'),
    // Billing is off in self-hosted mode, so it is not a health condition there.
    ...(selfHosted() ? {} : { payments: areaConfigured('payments') }),
  };
  const ok = Object.values(checks).every(Boolean);
  return NextResponse.json({ ok, ...checks }, { status: ok ? 200 : 503, headers: NO_STORE });
}

async function dbReachable(): Promise<boolean> {
  if (!areaConfigured('db')) return false;
  try {
    const { error } = await createAdminClient()
      .from('profiles')
      .select('id')
      .limit(1)
      .abortSignal(AbortSignal.timeout(3000));
    return !error;
  } catch {
    return false;
  }
}
