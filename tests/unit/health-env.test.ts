// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * src/lib/env.ts + GET /api/health. The plain healthcheck must never touch a
 * dependency (Railway gates deploys on it); ?deep=1 reports booleans only.
 */

const dbResult = vi.hoisted(() => ({ calls: 0, error: null as null | { message: string } }));
vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => {
    const builder = {
      from: () => builder,
      select: () => builder,
      limit: () => builder,
      abortSignal: () => builder,
      then(resolve: (r: unknown) => void) {
        dbResult.calls++;
        resolve({ data: [], error: dbResult.error });
      },
    };
    return builder;
  },
}));

import { REQUIRED_ENV, areaConfigured, logEnvCheck, missingRequiredEnv } from '@/lib/env';
import { GET } from '@/app/api/health/route';

const SECRET = 'super-secret-value-123';
const fullEnv = () => Object.fromEntries(Object.keys(REQUIRED_ENV).map((k) => [k, SECRET]));

describe('env', () => {
  it('names exactly the missing required vars', () => {
    const env = fullEnv();
    delete env.X_CLIENT_SECRET;
    env.DODO_PAYMENTS_API_KEY = '   ';
    expect(missingRequiredEnv(env)).toEqual(['X_CLIENT_SECRET', 'DODO_PAYMENTS_API_KEY']);
    expect(areaConfigured('x_oauth', env)).toBe(false);
    expect(areaConfigured('db', env)).toBe(true);
  });

  it('accepts OPENAI_API_KEY in place of AI_API_KEY', () => {
    const env: Record<string, string | undefined> = fullEnv();
    delete env.AI_API_KEY;
    expect(missingRequiredEnv(env)).toEqual(['AI_API_KEY']);
    env.OPENAI_API_KEY = 'sk-x';
    expect(missingRequiredEnv(env)).toEqual([]);
  });

  it('logs one line naming missing vars and never a value', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = fullEnv();
    delete env.TOKEN_ENCRYPTION_KEY;
    logEnvCheck(env);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('TOKEN_ENCRYPTION_KEY');
    expect(error.mock.calls[0][0]).not.toContain(SECRET);
    error.mockRestore();
  });
});

describe('GET /api/health', () => {
  beforeEach(() => {
    dbResult.calls = 0;
    dbResult.error = null;
    for (const [k, v] of Object.entries(fullEnv())) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('AI_API_KEY', 'sk-test-key');
  });

  it('answers 200 without touching the database', async () => {
    const res = await GET(new NextRequest('http://x/api/health'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(dbResult.calls).toBe(0);
  });

  it('?deep=1 reports booleans only, with a real db query', async () => {
    const res = await GET(new NextRequest('http://x/api/health?deep=1'));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ ok: true, db: true, ai: true, x_oauth: true, payments: true });
    expect(text).not.toContain(SECRET);
    expect(dbResult.calls).toBe(1);
  });

  it('?deep=1 is 503 when the database is unreachable or config is missing', async () => {
    dbResult.error = { message: 'timeout' };
    vi.stubEnv('DODO_PAYMENTS_WEBHOOK_KEY', '');
    const res = await GET(new NextRequest('http://x/api/health?deep=1'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, db: false, ai: true, x_oauth: true, payments: false });
  });
});
