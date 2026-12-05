import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * GET /api/sync/categorize is polled by the header pill and the first-run
 * screen every few seconds while a backlog exists. Its self-heal kick used to
 * start a categorize run on every poll, so one row that never categorizes
 * bought a fresh LLM pass per poll. It is now gated by the same back-off the
 * scheduler's sweep uses (shouldSweep + STALL_BACKOFF_MS).
 */

const categorizeUncategorized = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/categorize', () => ({ categorizeUncategorized }));
vi.mock('@/lib/ai/embeddings', () => ({ embedPendingBookmarks: vi.fn() }));
vi.mock('@/lib/error-logger', () => ({ logError: vi.fn(async () => {}) }));
vi.mock('@/lib/jobs/ai-allowance', () => ({ aiRowBudget: vi.fn(async () => Infinity) }));
vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }));

/** Every head count answers 1: one bookmark, still uncategorized. */
const userClient = {
  auth: { getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }) },
  from() {
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ count: 1, data: null, error: null }).then(ok),
    };
    return builder;
  },
};
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => userClient) }));

import { GET } from '@/app/api/sync/categorize/route';
import { __resetJobsForTests, STALL_BACKOFF_MS } from '@/lib/jobs/queue';

const settle = () => new Promise((r) => setTimeout(r, 10));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  __resetJobsForTests();
  categorizeUncategorized.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GET /api/sync/categorize self-heal kick', () => {
  it('does not re-run a stuck backlog on every poll — once per back-off window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
    // The one row never categorizes: every run processes 0 and fails 1.
    categorizeUncategorized.mockResolvedValue({ processed: 0, errors: 1 });

    const first = await GET();
    expect(await first.json()).toEqual({ total: 1, uncategorized: 1 });
    await settle();
    expect(categorizeUncategorized).toHaveBeenCalledTimes(1);

    // The pill keeps polling: no new LLM pass inside the window.
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(new Date(Date.now() + 5_000));
      await GET();
      await settle();
    }
    expect(categorizeUncategorized).toHaveBeenCalledTimes(1);

    // After the back-off, one retry.
    vi.setSystemTime(new Date(Date.now() + STALL_BACKOFF_MS));
    await GET();
    await settle();
    expect(categorizeUncategorized).toHaveBeenCalledTimes(2);
  });

  it('does not stack follow-up runs from polls that land while a run is in flight', async () => {
    const run = deferred<{ processed: number; errors: number }>();
    categorizeUncategorized.mockReturnValueOnce(run.promise).mockResolvedValue({ processed: 1, errors: 0 });

    await GET();
    await settle();
    await GET();
    await GET();
    run.resolve({ processed: 1, errors: 0 });
    await settle();

    expect(categorizeUncategorized).toHaveBeenCalledTimes(1);
  });

  it('still kicks a backlog after a run that made progress (a deploy killed it mid-run)', async () => {
    categorizeUncategorized.mockResolvedValue({ processed: 40, errors: 0 });
    await GET();
    await settle();
    await GET();
    await settle();
    expect(categorizeUncategorized).toHaveBeenCalledTimes(2);
  });
});
