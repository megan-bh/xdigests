// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * src/lib/scheduler.ts — the in-process timers that replaced Vercel cron.
 *
 * What it must guarantee:
 *   - a tick still running turns the next tick into a no-op (no overlap);
 *   - nothing a task throws escapes a tick, and the guard is released after;
 *   - start is idempotent and the first run is delayed (jitter), not immediate;
 *   - the backlog sweep is capped per tick and respects the job runner's
 *     in-flight / back-off gate.
 */

const logError = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/error-logger', () => ({ logError }));

const queue = vi.hoisted(() => ({
  enqueueCategorize: vi.fn(),
  enqueueEmbed: vi.fn(),
  shouldSweep: vi.fn(() => true),
  STALL_BACKOFF_MS: 60 * 60 * 1000,
}));
vi.mock('@/lib/jobs/queue', () => queue);
vi.mock('@/lib/ai/embeddings', () => ({ MAX_EMBEDDING_ATTEMPTS: 5 }));

/**
 * A fake PostgREST: `bookmarks` lookups answer "first user id > cursor with a
 * backlog" from `backlog`, `profiles` answers the keep-alive.
 */
const db = vi.hoisted(() => ({
  backlog: { categorize: [] as string[], embed: [] as string[] },
  lookups: 0,
  keepAliveError: null as null | { message: string },
}));
vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({
    from(table: string) {
      const state = { job: 'categorize' as 'categorize' | 'embed', after: null as string | null };
      const builder = {
        select: () => builder,
        is: (column: string) => {
          if (column === 'embedding') state.job = 'embed';
          return builder;
        },
        lt: () => builder,
        gt: (_column: string, value: string) => {
          state.after = value;
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        abortSignal: () => builder,
        then(resolve: (r: unknown) => void) {
          if (table === 'profiles') return resolve({ data: [{ id: 'p' }], error: db.keepAliveError });
          db.lookups++;
          const next = [...db.backlog[state.job]].sort().find((u) => state.after === null || u > state.after);
          resolve({ data: next ? [{ user_id: next }] : [], error: null });
        },
      };
      return builder;
    },
  }),
}));

import {
  SWEEP_MAX_USERS,
  __resetSchedulerForTests,
  guarded,
  keepAlive,
  startScheduler,
  sweepBacklog,
} from '@/lib/scheduler';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  __resetSchedulerForTests();
  logError.mockClear();
  queue.enqueueCategorize.mockReset();
  queue.enqueueEmbed.mockReset();
  queue.shouldSweep.mockReset();
  queue.shouldSweep.mockReturnValue(true);
  db.backlog = { categorize: [], embed: [] };
  db.lookups = 0;
  db.keepAliveError = null;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('guarded (overlap guard)', () => {
  it('turns a tick into a no-op while the previous run is still going', async () => {
    const gate = deferred();
    const task = vi.fn(() => gate.promise);
    const tick = guarded('t', task);

    const first = tick();
    await tick();
    await tick();
    expect(task).toHaveBeenCalledTimes(1);

    gate.resolve();
    await first;
    await tick();
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('swallows and logs a failure, then releases the guard', async () => {
    const task = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(undefined);
    const tick = guarded('keep-alive', task);

    await expect(tick()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith('scheduler', expect.stringContaining('db down'), expect.anything());

    await tick();
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('survives a task that throws synchronously and a logger that rejects', async () => {
    logError.mockRejectedValueOnce(new Error('logger broke'));
    const tick = guarded('t', () => {
      throw new Error('sync boom');
    });
    await expect(tick()).resolves.toBeUndefined();
    await expect(tick()).resolves.toBeUndefined();
  });
});

describe('startScheduler', () => {
  it('waits a jittered delay before the first run, and starting twice is a no-op', async () => {
    vi.useFakeTimers();
    startScheduler();
    startScheduler();

    await vi.advanceTimersByTimeAsync(59_000);
    expect(db.lookups).toBe(0);

    db.backlog.categorize = ['u1'];
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    // One sweep (not two): the second start registered nothing.
    expect(queue.enqueueCategorize).toHaveBeenCalledTimes(1);

    // And it repeats on the 10-minute interval.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(queue.enqueueCategorize).toHaveBeenCalledTimes(2);
  });
});

describe('keepAlive', () => {
  it('throws on a query error so the guard logs it', async () => {
    db.keepAliveError = { message: 'paused' };
    await expect(keepAlive()).rejects.toThrow('paused');
  });
});

describe('sweepBacklog', () => {
  it('kicks the matching job for each user with a backlog', async () => {
    db.backlog = { categorize: ['a', 'b'], embed: ['b', 'c'] };
    await sweepBacklog();
    expect(queue.enqueueCategorize.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
    expect(queue.enqueueEmbed.mock.calls.map((c) => c[0])).toEqual(['b', 'c']);
  });

  it('skips users the job runner says are in flight or backing off', async () => {
    db.backlog.categorize = ['a', 'b', 'c'];
    queue.shouldSweep.mockImplementation(((_job: string, userId: string) => userId !== 'b') as () => boolean);
    await sweepBacklog();
    expect(queue.enqueueCategorize.mock.calls.map((c) => c[0])).toEqual(['a', 'c']);
  });

  it('caps users per tick and resumes where it stopped on the next tick', async () => {
    const users = Array.from({ length: SWEEP_MAX_USERS + 5 }, (_, i) => `u${String(i).padStart(2, '0')}`);
    db.backlog.categorize = users;

    await sweepBacklog();
    expect(queue.enqueueCategorize).toHaveBeenCalledTimes(SWEEP_MAX_USERS);

    queue.enqueueCategorize.mockReset();
    await sweepBacklog();
    const second = queue.enqueueCategorize.mock.calls.map((c) => c[0]);
    expect(second.slice(0, 5)).toEqual(users.slice(SWEEP_MAX_USERS));
    // ...then wraps round to the start, never visiting a user twice per tick.
    expect(new Set(second).size).toBe(second.length);
  });

  it('bounds lookups per tick when every user is backing off', async () => {
    db.backlog.categorize = Array.from({ length: 200 }, (_, i) => `u${String(i).padStart(3, '0')}`);
    queue.shouldSweep.mockReturnValue(false);
    await sweepBacklog();
    expect(queue.enqueueCategorize).not.toHaveBeenCalled();
    expect(db.lookups).toBeLessThanOrEqual(2 * 50 + 2);
  });

  it('stays idle without an AI key', async () => {
    vi.stubEnv('AI_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    try {
      db.backlog.categorize = ['a'];
      await sweepBacklog();
      expect(db.lookups).toBe(0);
      expect(queue.enqueueCategorize).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.stubEnv('AI_API_KEY', 'sk-test-key');
    }
  });
});
