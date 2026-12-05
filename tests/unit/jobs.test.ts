import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * src/lib/jobs/queue.ts — the in-process job runner that replaced QStash.
 *
 * What it must guarantee:
 *   - enqueue never throws into the caller and never leaks an unhandled rejection;
 *   - one run per user+job at a time (N tabs finishing an import = one run);
 *   - an enqueue that lands mid-run is not lost: exactly one follow-up run;
 *   - a run that fails or makes no progress is not re-run in a hot loop, and
 *     the scheduler's sweep backs off from it.
 */

const categorizeUncategorized = vi.hoisted(() => vi.fn());
const embedPendingBookmarks = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('@/lib/ai/categorize', () => ({ categorizeUncategorized }));
vi.mock('@/lib/ai/embeddings', () => ({ embedPendingBookmarks }));
vi.mock('@/lib/error-logger', () => ({ logError }));
// Every library here fits its plan; the backstop itself is tests/unit/ai-allowance.test.ts.
vi.mock('@/lib/jobs/ai-allowance', () => ({ aiRowBudget: vi.fn(async () => Infinity) }));

import {
  __resetJobsForTests,
  enqueueCategorize,
  enqueueEmbed,
  runCategorizationNow,
  shouldSweep,
} from '@/lib/jobs/queue';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let queued microtasks settle. */
const settle = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  __resetJobsForTests();
  categorizeUncategorized.mockReset();
  embedPendingBookmarks.mockReset();
  logError.mockClear();
  categorizeUncategorized.mockResolvedValue({ processed: 0, errors: 0 });
  embedPendingBookmarks.mockResolvedValue({ embedded: 0, failed: 0, retryable: 0 });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('enqueue', () => {
  it('returns immediately — the caller never waits for the work', async () => {
    const run = deferred<{ processed: number; errors: number }>();
    categorizeUncategorized.mockReturnValueOnce(run.promise);

    const returned = enqueueCategorize('u1');
    expect(returned).toBeUndefined();
    await settle();
    expect(categorizeUncategorized).toHaveBeenCalledWith('u1');

    run.resolve({ processed: 1, errors: 0 });
  });

  it('runs categorize and embed independently for the same user', async () => {
    enqueueCategorize('u1');
    enqueueEmbed('u1');
    await settle();
    expect(categorizeUncategorized).toHaveBeenCalledTimes(1);
    expect(embedPendingBookmarks).toHaveBeenCalledTimes(1);
  });

  it('de-dupes concurrent enqueues per user+job, then runs exactly one follow-up', async () => {
    const first = deferred<{ embedded: number; failed: number; retryable: number }>();
    embedPendingBookmarks.mockReturnValueOnce(first.promise);

    enqueueEmbed('u1');
    enqueueEmbed('u1');
    enqueueEmbed('u1');
    enqueueEmbed('u2'); // another user is not blocked
    await settle();
    expect(embedPendingBookmarks.mock.calls.map((c) => c[0])).toEqual(['u1', 'u2']);

    // The enqueues that landed mid-run collapse into ONE follow-up, so rows
    // written during the first run are still picked up.
    first.resolve({ embedded: 5, failed: 0, retryable: 0 });
    await settle();
    expect(embedPendingBookmarks.mock.calls.map((c) => c[0])).toEqual(['u1', 'u2', 'u1']);

    await settle();
    expect(embedPendingBookmarks).toHaveBeenCalledTimes(3);
  });

  it('never throws and never leaks an unhandled rejection when the job fails', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      categorizeUncategorized.mockRejectedValueOnce(new Error('LLM down'));
      expect(() => enqueueCategorize('u-fail')).not.toThrow();
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        'jobs',
        expect.stringContaining('LLM down'),
        expect.objectContaining({ userId: 'u-fail' })
      );
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('does not throw even when the job function throws synchronously', async () => {
    categorizeUncategorized.mockImplementationOnce(() => {
      throw new Error('sync boom');
    });
    expect(() => enqueueCategorize('u-sync')).not.toThrow();
    await settle();
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('does not re-run a failed job on the spot, even if enqueued mid-run', async () => {
    const run = deferred<{ processed: number; errors: number }>();
    categorizeUncategorized.mockReturnValueOnce(run.promise);

    enqueueCategorize('u1');
    enqueueCategorize('u1'); // marks dirty
    await settle();
    run.reject(new Error('boom'));
    await settle();

    expect(categorizeUncategorized).toHaveBeenCalledTimes(1);
  });

  it('releases the guard after a failure so the next enqueue starts a fresh run', async () => {
    categorizeUncategorized.mockRejectedValueOnce(new Error('boom'));
    enqueueCategorize('u1');
    await settle();
    enqueueCategorize('u1');
    await settle();
    expect(categorizeUncategorized).toHaveBeenCalledTimes(2);
  });
});

describe('runCategorizationNow', () => {
  it('joins an in-flight run instead of starting a duplicate, and shares its result', async () => {
    const run = deferred<{ processed: number; errors: number }>();
    categorizeUncategorized.mockReturnValueOnce(run.promise);

    enqueueCategorize('u1');
    const joined = runCategorizationNow('u1');
    run.resolve({ processed: 4, errors: 0 });

    await expect(joined).resolves.toEqual({ processed: 4, errors: 0 });
    expect(categorizeUncategorized).toHaveBeenCalledTimes(1);
  });

  it('rejects for the awaiting caller when the run fails', async () => {
    categorizeUncategorized.mockRejectedValueOnce(new Error('fetch failed'));
    await expect(runCategorizationNow('u1')).rejects.toThrow('fetch failed');
  });
});

describe('shouldSweep (scheduler gate)', () => {
  const HOUR = 60 * 60 * 1000;

  it('is false while a run is in flight', async () => {
    const run = deferred<{ processed: number; errors: number }>();
    categorizeUncategorized.mockReturnValueOnce(run.promise);
    enqueueCategorize('u1');
    expect(shouldSweep('categorize', 'u1', HOUR)).toBe(false);
    expect(shouldSweep('embed', 'u1', HOUR)).toBe(true);
    run.resolve({ processed: 1, errors: 0 });
    await settle();
    expect(shouldSweep('categorize', 'u1', HOUR)).toBe(true);
  });

  it('backs off after a run that made no progress, until the backoff passes', async () => {
    embedPendingBookmarks.mockResolvedValueOnce({ embedded: 0, failed: 3, retryable: 3 });
    enqueueEmbed('u1');
    await settle();

    const now = Date.now();
    expect(shouldSweep('embed', 'u1', HOUR, now)).toBe(false);
    expect(shouldSweep('embed', 'u1', HOUR, now + HOUR + 1)).toBe(true);
  });

  it('clears the backoff once a later run makes progress', async () => {
    categorizeUncategorized.mockResolvedValueOnce({ processed: 0, errors: 50 });
    enqueueCategorize('u1');
    await settle();
    expect(shouldSweep('categorize', 'u1', HOUR)).toBe(false);

    categorizeUncategorized.mockResolvedValueOnce({ processed: 50, errors: 0 });
    await runCategorizationNow('u1');
    await settle();
    expect(shouldSweep('categorize', 'u1', HOUR)).toBe(true);
  });
});
