import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * "Categorized" is the filing (`user_category_id`); the pipeline's pending set
 * is `category IS NULL`. Deleting a category used to clear only
 * `user_category_id` where it equalled the deleted id — the AI text stayed, so
 * the row showed as Uncategorized and was never re-run (stranded), and rows
 * filed under a deleted SUBcategory weren't touched at all. Every affected row
 * must re-enter the pending set, and categorization must be enqueued.
 *
 * Re-pending alone is a deletion loop (the AI recreates the name), so the
 * deleted names are recorded in `category_suppressions` first; creating or
 * renaming to that name by hand lifts it.
 */

type Filter = [op: string, col: string, val: unknown];
interface Query {
  table: string;
  op: 'select' | 'insert' | 'upsert' | 'update' | 'delete';
  payload?: unknown;
  filters: Filter[];
}

const state = vi.hoisted(() => ({
  calls: [] as Query[],
  self: { id: 'cat-1', name: 'Memes & Humor' } as { id: string; name: string } | null,
  children: [{ id: 'sub-1', name: 'Reaction GIFs' }] as Array<{ id: string; name: string }>,
  failUnfile: false,
  failSuppress: false,
}));

const val = (q: Query, op: string, col: string) => q.filters.find(([o, c]) => o === op && c === col)?.[2];

function builder(q: Query) {
  const run = () => {
    state.calls.push(q);
    if (q.table === 'categories' && q.op === 'select') {
      return Promise.resolve({ data: val(q, 'eq', 'parent_id') ? state.children : state.self, error: null });
    }
    if (q.table === 'categories' && q.op === 'insert') {
      return Promise.resolve({ data: { id: 'cat-new', ...(q.payload as object) }, error: null });
    }
    if (q.table === 'categories' && q.op === 'update') {
      return Promise.resolve({ data: { id: 'cat-1', ...(q.payload as object) }, error: null });
    }
    if (q.table === 'category_suppressions' && q.op === 'upsert' && state.failSuppress) {
      return Promise.resolve({ data: null, error: { message: 'relation "category_suppressions" does not exist' } });
    }
    if (q.table === 'bookmarks' && q.op === 'update' && state.failUnfile) {
      return Promise.resolve({ data: null, error: { message: 'update failed' } });
    }
    return Promise.resolve({ data: null, error: null });
  };
  const b: Record<string, unknown> = {
    select: () => b,
    insert: (p: unknown) => { q.op = 'insert'; q.payload = p; return b; },
    upsert: (p: unknown) => { q.op = 'upsert'; q.payload = p; return b; },
    update: (p: unknown) => { q.op = 'update'; q.payload = p; return b; },
    delete: () => { q.op = 'delete'; return b; },
    eq: (c: string, v: unknown) => { q.filters.push(['eq', c, v]); return b; },
    in: (c: string, v: unknown) => { q.filters.push(['in', c, v]); return b; },
    single: run,
    maybeSingle: run,
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => run().then(res, rej),
  };
  return b;
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: (table: string) => builder({ table, op: 'select', filters: [] }),
  })),
}));
const enqueueCategorize = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/jobs/queue', () => ({ enqueueCategorize }));
vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }));

import { DELETE, PATCH } from '@/app/api/categories/[id]/route';
import { POST } from '@/app/api/categories/route';

const params = { params: Promise.resolve({ id: 'cat-1' }) };
const del = () => DELETE(new NextRequest('http://localhost/api/categories/cat-1', { method: 'DELETE' }), params);
const jsonReq = (method: string, body: unknown) =>
  new NextRequest('http://localhost/api/categories', { method, body: JSON.stringify(body) });

/** The rows a bookmark update touches, as (filter column → ids). */
function target(q: Query) {
  const f = q.filters.find(([op, col]) => (op === 'in' || op === 'eq') && col !== 'user_id');
  return f ? { col: f[1], ids: ([] as unknown[]).concat(f[2]) } : null;
}

const bookmarkUpdates = () => state.calls.filter((q) => q.table === 'bookmarks' && q.op === 'update');
const suppressionCalls = (op: Query['op']) =>
  state.calls.filter((q) => q.table === 'category_suppressions' && q.op === op);
const order = () => state.calls.map((q) => `${q.table}.${q.op}`);

beforeEach(() => {
  state.calls.length = 0;
  state.self = { id: 'cat-1', name: 'Memes & Humor' };
  state.children = [{ id: 'sub-1', name: 'Reaction GIFs' }];
  state.failUnfile = false;
  state.failSuppress = false;
  enqueueCategorize.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('DELETE /api/categories/[id]', () => {
  it('returns rows filed under the category (or its subcategories) to the pending set', async () => {
    const res = await del();
    expect(res.status).toBe(200);

    const filedUnder = bookmarkUpdates().find((q) => target(q)?.col === 'user_category_id');
    expect(filedUnder).toBeDefined();
    expect(new Set(target(filedUnder!)!.ids)).toEqual(new Set(['cat-1', 'sub-1']));
    expect(filedUnder!.payload).toEqual({
      user_category_id: null,
      user_subcategory_id: null,
      category_source: null,
      // the AI text: `category IS NULL` is the pending set
      category: null,
      subcategory: null,
    });
    expect(filedUnder!.filters).toContainEqual(['eq', 'user_id', 'user-1']);
  });

  it('re-pends rows whose SUBcategory was deleted, keeping their surviving parent filing', async () => {
    await del();

    const subFiled = bookmarkUpdates().find((q) => target(q)?.col === 'user_subcategory_id');
    expect(subFiled).toBeDefined();
    expect(new Set(target(subFiled!)!.ids)).toEqual(new Set(['cat-1', 'sub-1']));
    expect(subFiled!.payload).toEqual({ user_subcategory_id: null, category: null, subcategory: null });
    // Parent filing and its source are not this deletion's to clear: a hand
    // filing ('user') must survive the re-run.
    expect(subFiled!.payload).not.toHaveProperty('user_category_id');
    expect(subFiled!.payload).not.toHaveProperty('category_source');
    expect(subFiled!.filters).toContainEqual(['eq', 'user_id', 'user-1']);
  });

  it('suppresses the deleted names (normalized) BEFORE re-pending, so the AI cannot recreate them', async () => {
    await del();

    const [upsert] = suppressionCalls('upsert');
    expect(upsert).toBeDefined();
    expect(upsert.payload).toEqual([
      { user_id: 'user-1', normalized_name: 'memesandhumor' },
      { user_id: 'user-1', normalized_name: 'reactiongifs' },
    ]);
    expect(order().indexOf('category_suppressions.upsert')).toBeLessThan(order().indexOf('bookmarks.update'));
  });

  it('releases the filings before deleting the category row, then enqueues categorization', async () => {
    await del();

    const lastUnfile = order().lastIndexOf('bookmarks.update');
    const deletion = order().indexOf('categories.delete');
    expect(lastUnfile).toBeGreaterThanOrEqual(0);
    expect(deletion).toBeGreaterThan(lastUnfile);
    expect(enqueueCategorize).toHaveBeenCalledWith('user-1');
  });

  it('does not delete the category when releasing the filings failed, and withdraws the suppressions', async () => {
    state.failUnfile = true;
    const res = await del();
    expect(res.status).toBe(500);
    expect(state.calls.some((q) => q.table === 'categories' && q.op === 'delete')).toBe(false);

    const [withdraw] = suppressionCalls('delete');
    expect(withdraw).toBeDefined();
    expect(val(withdraw, 'in', 'normalized_name')).toEqual(['memesandhumor', 'reactiongifs']);
    expect(enqueueCategorize).not.toHaveBeenCalled();
  });

  it('when suppressions cannot be recorded, still deletes but only unfiles — no re-pend, no loop', async () => {
    state.failSuppress = true;
    const res = await del();
    expect(res.status).toBe(200);

    for (const q of bookmarkUpdates()) {
      expect(q.payload).not.toHaveProperty('category');
      expect(q.payload).not.toHaveProperty('subcategory');
    }
    expect(state.calls.some((q) => q.table === 'categories' && q.op === 'delete')).toBe(true);
    expect(enqueueCategorize).not.toHaveBeenCalled();
  });
});

describe('creating or renaming to a suppressed name lifts the suppression', () => {
  it('POST /api/categories deletes the matching suppression', async () => {
    const res = await POST(jsonReq('POST', { name: '  Memes and Humor ' }));
    expect(res.status).toBe(201);

    const [lift] = suppressionCalls('delete');
    expect(lift).toBeDefined();
    expect(lift.filters).toEqual(
      expect.arrayContaining([['eq', 'user_id', 'user-1'], ['eq', 'normalized_name', 'memesandhumor']])
    );
  });

  it('PATCH renaming a category to that name deletes the matching suppression', async () => {
    const res = await PATCH(jsonReq('PATCH', { name: 'Memes & Humor' }), params);
    expect(res.status).toBe(200);

    const [lift] = suppressionCalls('delete');
    expect(lift).toBeDefined();
    expect(val(lift, 'eq', 'normalized_name')).toBe('memesandhumor');
  });
});
