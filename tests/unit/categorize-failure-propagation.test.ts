import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The runner used to turn any rejection into `{processed: 0, errors: 0}` —
 * the same value as "nothing to do" — so the sync button's POST reported
 * success. A failed run must reach every awaiting caller as a failure, while
 * the per-process in-flight guard keeps de-duping concurrent callers.
 */

const categorizeUncategorized = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/categorize', () => ({ categorizeUncategorized }));
vi.mock('@/lib/error-logger', () => ({ logError: vi.fn(async () => {}) }));
vi.mock('@/lib/jobs/ai-allowance', () => ({ aiRowBudget: vi.fn(async () => Infinity) }));
vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
  RATE_LIMITS: { analyze: {} },
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }) },
  })),
}));

import { __resetJobsForTests, enqueueCategorize, runCategorizationNow } from '@/lib/jobs/queue';
import { POST as syncPOST } from '@/app/api/sync/categorize/route';

/** A promise we settle by hand, so tests control when the run finishes. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetJobsForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('categorize runner', () => {
  it('rejects for an awaiting caller when the run fails', async () => {
    categorizeUncategorized.mockRejectedValueOnce(new Error('fetch failed'));
    await expect(runCategorizationNow('u-reject')).rejects.toThrow('fetch failed');
  });

  it('a caller that joins an in-flight kick shares its failure, and only one run starts', async () => {
    const run = deferred<{ processed: number; errors: number }>();
    categorizeUncategorized.mockReturnValueOnce(run.promise);

    enqueueCategorize('u-join');
    const joined = runCategorizationNow('u-join');
    run.reject(new Error('openai down'));

    await expect(joined).rejects.toThrow('openai down');
    expect(categorizeUncategorized).toHaveBeenCalledTimes(1);
  });

  it('releases the guard after a failure so the next kick starts a fresh run', async () => {
    categorizeUncategorized.mockRejectedValueOnce(new Error('boom'));
    await expect(runCategorizationNow('u-release')).rejects.toThrow('boom');

    categorizeUncategorized.mockResolvedValueOnce({ processed: 4, errors: 0 });
    await expect(runCategorizationNow('u-release')).resolves.toEqual({ processed: 4, errors: 0 });
    expect(categorizeUncategorized).toHaveBeenCalledTimes(2);
  });

  it('a fire-and-forget kick that fails does not leak an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      categorizeUncategorized.mockRejectedValueOnce(new Error('kick failed'));
      enqueueCategorize('u-kick');
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('POST /api/sync/categorize', () => {
  it('reports failure (non-2xx) instead of success when the run fails', async () => {
    categorizeUncategorized.mockRejectedValueOnce(new Error('Categorization batch 1 failed'));
    const res = await syncPOST();
    expect(res.ok).toBe(false);
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  it('still reports success for a run that worked', async () => {
    categorizeUncategorized.mockResolvedValueOnce({ processed: 3, errors: 0 });
    const res = await syncPOST();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, categorized: 3 });
  });
});
