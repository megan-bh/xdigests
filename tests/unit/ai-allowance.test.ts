import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * AI-spend backstop (src/lib/jobs/ai-allowance.ts + the job runner).
 *
 * Rows written straight through the database API bypass every import path's
 * library cap, and the categorize/embed jobs (kicked by the scheduler's backlog
 * sweep, the header pill, syncs) would pay to process however many exist. The
 * backstop: AI work never covers more rows than the plan holds — libraryLimit
 * plus the hidden overflow buffer — and a real library is never touched by it.
 */

const categorizeUncategorized = vi.hoisted(() => vi.fn());
const embedPendingBookmarks = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/categorize', () => ({ categorizeUncategorized }));
vi.mock('@/lib/ai/embeddings', () => ({ embedPendingBookmarks }));
vi.mock('@/lib/error-logger', () => ({ logError: vi.fn(async () => {}) }));

/** One user's account as the backstop sees it. */
const db = vi.hoisted(() => ({
  subscription: null as null | { plan_tier: string; status: string },
  subscriptionError: null as null | { message: string },
  total: 0,
  /** Rows already done, by the column that marks the work done. */
  done: { category: 0, embedding: 0, entities_extracted_at: 0 } as Record<string, number>,
}));

vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({
    from(table: string) {
      let notNull: string | null = null;
      const result = () => {
        if (table === 'subscriptions') return { data: db.subscription, error: db.subscriptionError };
        return { data: null, error: null, count: notNull ? db.done[notNull] : db.total };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        not: (column: string, op: string, value: unknown) => {
          if (op === 'is' && value === null) notNull = column;
          return builder;
        },
        maybeSingle: async () => result(),
        then: (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, fail),
      };
      return builder;
    },
  }),
}));

import { aiRowBudget } from '@/lib/jobs/ai-allowance';
import { __resetJobsForTests, enqueueCategorize, enqueueEmbed, runCategorizationNow, shouldSweep } from '@/lib/jobs/queue';
import { FREE_LIBRARY_LIMIT, LIBRARY_OVERFLOW_BUFFER, PRO_LIBRARY_LIMIT } from '@/lib/plans';

const PRO = { plan_tier: 'pro_monthly', status: 'active' };
const FREE_ALLOWANCE = FREE_LIBRARY_LIMIT + LIBRARY_OVERFLOW_BUFFER; // 300
const PRO_ALLOWANCE = PRO_LIBRARY_LIMIT + LIBRARY_OVERFLOW_BUFFER; // 10,100
const HOUR = 60 * 60 * 1000;
const settle = () => new Promise((r) => setTimeout(r, 10));

let log: ReturnType<typeof vi.spyOn>;
const cappedLines = () =>
  log.mock.calls.map((c: unknown[]) => String(c[0])).filter((line: string) => line.includes('"evt":"ai_allowance_capped"'));

beforeEach(() => {
  __resetJobsForTests();
  db.subscription = null;
  db.subscriptionError = null;
  db.total = 0;
  db.done = { category: 0, embedding: 0, entities_extracted_at: 0 };
  categorizeUncategorized.mockReset().mockResolvedValue({ processed: 0, errors: 0 });
  embedPendingBookmarks.mockReset().mockResolvedValue({ embedded: 0, failed: 0, retryable: 0 });
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('aiRowBudget — legitimate libraries are never capped', () => {
  it('a Free library at its 200 has no cap, and neither does one at 200 + the overflow buffer', async () => {
    db.total = 200;
    expect(await aiRowBudget('u', 'categorize')).toBe(Infinity);
    db.total = FREE_ALLOWANCE;
    expect(await aiRowBudget('u', 'embed')).toBe(Infinity);
    expect(cappedLines()).toHaveLength(0);
  });

  it('a large Pro library has no cap — up to 10,000 + the overflow buffer', async () => {
    db.subscription = PRO;
    db.total = 9_800;
    expect(await aiRowBudget('u', 'categorize')).toBe(Infinity);
    db.total = PRO_ALLOWANCE;
    expect(await aiRowBudget('u', 'embed')).toBe(Infinity);
    expect(cappedLines()).toHaveLength(0);
  });
});

describe('aiRowBudget — past the allowance', () => {
  it('lets a Free account with 5,000 rows have only 300 covered, and logs one line saying so', async () => {
    db.total = 5_000;
    expect(await aiRowBudget('u', 'categorize')).toBe(FREE_ALLOWANCE);
    const lines = cappedLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      work: 'categorize',
      userId: 'u',
      tier: 'free',
      allowance: 300,
      library: 5_000,
      done: 0,
      budget: 300,
    });
  });

  it('counts rows already done against the allowance, per kind of work', async () => {
    db.total = 5_000;
    db.done = { category: 250, embedding: 300, entities_extracted_at: 400 };
    expect(await aiRowBudget('u', 'categorize')).toBe(50);
    expect(await aiRowBudget('u', 'embed')).toBe(0);
    expect(await aiRowBudget('u', 'entities')).toBe(0);
  });

  it('caps Pro at 10,000 + the buffer, not at Free’s number', async () => {
    db.subscription = PRO;
    db.total = 50_000;
    db.done.category = 10_000;
    expect(await aiRowBudget('u', 'categorize')).toBe(100);
  });

  it('refuses to guess when the plan cannot be read', async () => {
    db.subscriptionError = { message: 'timeout' };
    db.total = 9_000;
    await expect(aiRowBudget('u', 'categorize')).rejects.toThrow(/plan lookup failed/);
  });
});

describe('job runner under the backstop', () => {
  it('runs a Pro user’s large backlog exactly as before (no limit passed)', async () => {
    db.subscription = PRO;
    db.total = 9_000;
    enqueueCategorize('pro-user');
    enqueueEmbed('pro-user');
    await settle();
    expect(categorizeUncategorized).toHaveBeenCalledWith('pro-user');
    expect(embedPendingBookmarks).toHaveBeenCalledWith('pro-user');
  });

  it('runs a Free user at 200 exactly as before', async () => {
    db.total = 200;
    categorizeUncategorized.mockResolvedValueOnce({ processed: 200, errors: 0 });
    await expect(runCategorizationNow('free-user')).resolves.toEqual({ processed: 200, errors: 0 });
    expect(categorizeUncategorized).toHaveBeenCalledWith('free-user');
  });

  it('limits a run over the allowance to what is left of it', async () => {
    db.total = 5_000;
    db.done.category = 280;
    categorizeUncategorized.mockResolvedValueOnce({ processed: 20, errors: 0 });
    const result = await runCategorizationNow('flooded');
    expect(categorizeUncategorized).toHaveBeenCalledWith('flooded', 20);
    expect(result).toEqual({ processed: 20, errors: 0, capped: true });
  });

  it('does no AI work once the allowance is used up, and the sweep backs off', async () => {
    db.total = 5_000;
    db.done = { category: 300, embedding: 300, entities_extracted_at: 0 };
    enqueueCategorize('flooded');
    enqueueEmbed('flooded');
    await settle();

    expect(categorizeUncategorized).not.toHaveBeenCalled();
    expect(embedPendingBookmarks).not.toHaveBeenCalled();
    // Counted as stalled: the backlog sweep and the header pill's poll leave it
    // alone for the backoff window instead of re-asking every few minutes.
    const now = Date.now();
    expect(shouldSweep('categorize', 'flooded', HOUR, now)).toBe(false);
    expect(shouldSweep('embed', 'flooded', HOUR, now)).toBe(false);
    expect(shouldSweep('categorize', 'flooded', HOUR, now + HOUR + 1)).toBe(true);
  });
});
