import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The I/O half of Read (src/lib/read-queue-server.ts) against an in-memory
 * stand-in for `profiles.read_queue` and `bookmarks`.
 */

const USER = 'user-1';
const TODAY = '2026-12-04';

interface Row {
  id: string;
  user_id: string;
  bookmarked_at: string;
  tweet_created_at: string | null;
  imported_at: string | null;
  user_category_id: string | null;
  is_read: boolean;
  is_archived: boolean;
}

let storedQueue: unknown = null;
let rows: Row[] = [];
let queueWrites: unknown[] = [];
/** Longest `.in('id', …)` list any query sent — it travels in the request URL. */
let longestIn = 0;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function library(n: number, from = 0): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    id: uuid(from + i),
    user_id: USER,
    bookmarked_at: new Date(Date.parse(`${TODAY}T00:00:00Z`) - (from + i) * 86_400_000).toISOString(),
    tweet_created_at: null,
    imported_at: null,
    user_category_id: null,
    is_read: false,
    is_archived: false,
  }));
}

type Op = [string, unknown[]];

function run(table: string, ops: Op[]): { data: unknown; error: null; count?: number } {
  const find = (name: string) => ops.find(([n]) => n === name);
  if (table === 'profiles') {
    const update = find('update');
    if (!update) return { data: { read_queue: storedQueue }, error: null };
    const value = (update[1][0] as { read_queue: unknown }).read_queue;
    const or = find('or');
    if (or) {
      // `read_queue.is.null,read_queue->>day.neq.<day>`
      const day = String(or[1][0]).split('read_queue->>day.neq.')[1];
      if ((storedQueue as { day?: string } | null)?.day === day) return { data: [], error: null };
    }
    storedQueue = value;
    queueWrites.push(value);
    return { data: [{ id: USER }], error: null };
  }

  let out = rows.slice();
  for (const [name, args] of ops) {
    const col = args[0] as keyof Row;
    if (name === 'eq') out = out.filter((r) => r[col] === args[1]);
    if (name === 'in') {
      longestIn = Math.max(longestIn, (args[1] as string[]).length);
      out = out.filter((r) => (args[1] as string[]).includes(r.id));
    }
    if (name === 'gte') out = out.filter((r) => String(r[col]) >= String(args[1]));
    if (name === 'lt') out = out.filter((r) => String(r[col]) < String(args[1]));
    if (name === 'limit') out = out.slice(0, args[0] as number);
  }
  const select = find('select');
  if ((select?.[1][1] as { head?: boolean } | undefined)?.head) return { data: null, error: null, count: out.length };
  return { data: out, error: null };
}

const fake = {
  auth: { getUser: async () => ({ data: { user: { id: USER } } }) },
  from(table: string) {
    const ops: Op[] = [];
    const builder: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'gte', 'lt', 'order', 'limit', 'update', 'or']) {
      builder[m] = (...args: unknown[]) => {
        ops.push([m, args]);
        return builder;
      };
    }
    builder.maybeSingle = async () => run(table, ops);
    builder.then = (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
      Promise.resolve().then(() => run(table, ops)).then(ok, fail);
    return builder;
  },
};

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => fake),
  createAdminClient: vi.fn(() => fake),
}));
vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ get: (name: string) => (name === 'xd_tz' ? { value: 'UTC' } : undefined) })),
}));
vi.mock('@/lib/library-data', () => ({ loadCategoryTree: vi.fn(async () => []) }));

const { appendFive, getTodayQueue, setLater } = await import('@/lib/read-queue-server');
const { MAX_QUEUE_IDS } = await import('@/lib/read-queue');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  storedQueue = null;
  rows = [];
  queueWrites = [];
  longestIn = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getTodayQueue: an empty pick is not pinned for the day', () => {
  it('opening Read before the first import still gives five once the import lands', async () => {
    const before = await getTodayQueue();
    expect(before?.libraryTotal).toBe(0);
    expect(before?.items).toEqual([]);
    expect(queueWrites).toEqual([]);

    rows = library(12);
    const after = await getTodayQueue();
    expect(after?.libraryTotal).toBe(12);
    expect(after?.items).toHaveLength(5);
    expect(after?.items.every((i) => i.state === 'unread')).toBe(true);
    expect((storedQueue as { day: string; ids: string[] }).day).toBe(TODAY);
    expect((storedQueue as { ids: string[] }).ids).toHaveLength(5);
  });

  it('re-picks over an empty queue already stored for today, keeping its prev', async () => {
    storedQueue = { day: TODAY, ids: [], later: [], prev: [uuid(0)] };
    rows = library(12);

    const queue = await getTodayQueue();
    expect(queue?.items).toHaveLength(5);
    const stored = storedQueue as { day: string; ids: string[]; prev: string[] };
    expect(stored.day).toBe(TODAY);
    expect(stored.ids).toHaveLength(5);
    expect(stored.prev).toEqual([uuid(0)]);
    // Yesterday's pick steps aside while there is enough without it.
    expect(stored.ids).not.toContain(uuid(0));
  });

  it('keeps a non-empty pick fixed for the day', async () => {
    rows = library(12);
    const first = await getTodayQueue();
    rows = rows.concat(library(20, 100));
    const second = await getTodayQueue();
    expect(second?.items.map((i) => i.bookmark.id)).toEqual(first?.items.map((i) => i.bookmark.id));
    expect(queueWrites).toHaveLength(1);
  });

  it("rolls yesterday's queue over with yesterday's ids as prev", async () => {
    const yesterday = library(5).map((r) => r.id);
    storedQueue = { day: '2026-12-03', ids: yesterday, later: [], prev: [] };
    rows = library(30);

    const queue = await getTodayQueue();
    expect(queue?.items).toHaveLength(5);
    const stored = storedQueue as { day: string; ids: string[]; prev: string[] };
    expect(stored.day).toBe(TODAY);
    expect(stored.prev).toEqual(yesterday);
    expect(stored.ids.some((id) => yesterday.includes(id))).toBe(false);
  });
});

describe('setLater', () => {
  it('ignores an id that is not in today\'s queue', async () => {
    rows = library(12);
    await getTodayQueue();
    const writesBefore = queueWrites.length;

    await setLater(USER, 'x'.repeat(100_000), true);
    await setLater(USER, uuid(999), true);

    expect((storedQueue as { later: string[] }).later).toEqual([]);
    expect(queueWrites).toHaveLength(writesBefore);
  });

  it('defers and un-defers an id in today\'s queue', async () => {
    rows = library(12);
    const queue = await getTodayQueue();
    const id = queue!.items[2].bookmark.id;

    await setLater(USER, id, true);
    expect((storedQueue as { later: string[] }).later).toEqual([id]);
    const deferred = await getTodayQueue();
    expect(deferred?.items.find((i) => i.bookmark.id === id)?.state).toBe('later');

    // Deferring twice is not a second write.
    const writes = queueWrites.length;
    await setLater(USER, id, true);
    expect(queueWrites).toHaveLength(writes);

    await setLater(USER, id, false);
    expect((storedQueue as { later: string[] }).later).toEqual([]);
  });
});

describe('five more: a day\'s queue is capped', () => {
  it('stops at MAX_QUEUE_IDS and says "more tomorrow" instead of failing', async () => {
    rows = library(400);
    const first = await getTodayQueue();
    expect(first?.dayFull).toBe(false);

    let last: Awaited<ReturnType<typeof appendFive>> | null = null;
    for (let i = 0; i < 30; i++) last = await appendFive(USER);

    const stored = storedQueue as { ids: string[] };
    expect(stored.ids).toHaveLength(MAX_QUEUE_IDS);
    expect(new Set(stored.ids).size).toBe(MAX_QUEUE_IDS);
    // At the cap: nothing added, no error, and the reader is told why.
    expect(last).toEqual({ items: [], moreAvailable: 0, dayFull: true });
    // Nothing ever sent a URL-sized id list.
    expect(longestIn).toBeLessThanOrEqual(MAX_QUEUE_IDS);

    const today = await getTodayQueue();
    expect(today?.items).toHaveLength(MAX_QUEUE_IDS);
    expect(today?.dayFull).toBe(true);
  });

  it('fills only what is left on the last pull before the cap', async () => {
    rows = library(400);
    await getTodayQueue();
    const almost = (storedQueue as { ids: string[] }).ids.slice();
    storedQueue = { day: TODAY, ids: [...almost, ...library(MAX_QUEUE_IDS - 2 - almost.length, 200).map((r) => r.id)], later: [], prev: [] };

    const result = await appendFive(USER);
    expect(result.items).toHaveLength(2);
    expect(result.dayFull).toBe(true);
    expect((storedQueue as { ids: string[] }).ids).toHaveLength(MAX_QUEUE_IDS);
  });

  it('still opens Read on a queue stored before the cap existed (700 ids)', async () => {
    rows = library(800);
    storedQueue = { day: TODAY, ids: rows.slice(0, 700).map((r) => r.id), later: [], prev: [] };

    const today = await getTodayQueue();
    expect(today?.items).toHaveLength(MAX_QUEUE_IDS);
    expect(longestIn).toBeLessThanOrEqual(MAX_QUEUE_IDS);
  });
});
