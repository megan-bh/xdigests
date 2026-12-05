// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { BRIEF_BOOKMARK_LIMIT, isBriefStale, loadTopicSummary } from '@/lib/brief-staleness';

/**
 * Category brief "stale" had two definitions. The old brief page counted at most
 * 100 bookmarks (`.limit(100)` then `.length`); `GET /api/categories/[id]/brief`
 * counted exactly; POST stored the window size (capped at 100). For a
 * category over 100 bookmarks the route said "stale" the moment a brief was
 * generated, and the page could never say "stale" at all. Both now ask
 * `isBriefStale()` about the same window — today the topic page's summary
 * card (via `loadTopicSummary`) and the GET route.
 *
 * The scenario below runs the REAL POST, GET and topic-page loader against
 * one in-memory bookmarks table.
 */

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  bookmarks: [] as Row[],
  categories: [] as Row[],
  category_briefs: [] as Row[],
}));

/** Minimal PostgREST-ish builder: eq / order / limit / count / head / single / upsert. */
function query(table: keyof typeof db) {
  const filters: Array<[string, unknown]> = [];
  const orders: Array<[string, boolean]> = [];
  let limit: number | undefined;
  let countOpt = false;
  let head = false;
  let upserted: Row | null = null;

  const run = () => {
    let rows = db[table].filter((r) => filters.every(([k, v]) => r[k] === v));
    const total = rows.length;
    rows = [...rows].sort((a, b) => {
      for (const [col, asc] of orders) {
        const av = String(a[col]);
        const bv = String(b[col]);
        if (av !== bv) return (av < bv ? -1 : 1) * (asc ? 1 : -1);
      }
      return 0;
    });
    if (limit != null) rows = rows.slice(0, limit);
    return { rows, total };
  };

  const q = {
    select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
      countOpt = opts?.count === 'exact';
      head = !!opts?.head;
      return q;
    },
    eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
    order: (col: string, opts?: { ascending?: boolean }) => { orders.push([col, opts?.ascending ?? true]); return q; },
    limit: (n: number) => { limit = n; return q; },
    upsert: (row: Row) => {
      const existing = db[table].find((r) => r.category_id === row.category_id);
      if (existing) Object.assign(existing, row);
      else db[table].push({ ...row });
      upserted = { ...row };
      return q;
    },
    maybeSingle: async () => {
      const { rows } = run();
      return { data: rows[0] ?? null, error: null };
    },
    single: async () => {
      if (upserted) return { data: upserted, error: null };
      const { rows } = run();
      return rows[0] ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116' } };
    },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const { rows, total } = run();
      return Promise.resolve({
        data: head ? null : rows,
        count: countOpt ? total : null,
        error: null,
      }).then(resolve, reject);
    },
  };
  return q;
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: keyof typeof db) => query(table),
  }),
}));
vi.mock('@/lib/ai/brief', () => ({
  generateBrief: vi.fn(async () => ({ content: { summary: 'brief' }, tokensUsed: 1 })),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ allowed: true }),
  RATE_LIMITS: { analyze: {} },
}));
const route = await import('@/app/api/categories/[id]/brief/route');
const { createClient } = await import('@/lib/supabase/server');

const CAT = 'cat-1';
const ctx = () => ({ params: Promise.resolve({ id: CAT }) });
const req = (method: string) => new NextRequest(`http://localhost/api/categories/${CAT}/brief`, { method });

function addBookmark(n: number) {
  db.bookmarks.push({
    id: `bm-${String(n).padStart(4, '0')}`,
    user_id: 'u1',
    user_category_id: CAT,
    // Larger n = more recently bookmarked.
    bookmarked_at: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
  });
}

async function routeStale(): Promise<boolean> {
  const res = await route.GET(req('GET'), ctx());
  return ((await res.json()) as { stale: boolean }).stale;
}

async function pageProps() {
  return loadTopicSummary(await createClient(), 'u1', CAT);
}

beforeEach(() => {
  db.bookmarks = [];
  db.category_briefs = [];
  db.categories = [{ id: CAT, user_id: 'u1', name: 'AI', color: '#000' }];
});

describe('isBriefStale (pure)', () => {
  const brief = (ids: string[]) => ({ bookmark_ids: ids, bookmark_count_at_generation: ids.length });

  it('no brief is never stale', () => {
    expect(isBriefStale(null, ['a'])).toBe(false);
  });
  it('same window, any order → fresh', () => {
    expect(isBriefStale(brief(['a', 'b']), ['b', 'a'])).toBe(false);
  });
  it('bookmark added to the window → stale', () => {
    expect(isBriefStale(brief(['a', 'b']), ['c', 'a', 'b'])).toBe(true);
  });
  it('bookmark removed from the window → stale', () => {
    expect(isBriefStale(brief(['a', 'b']), ['a'])).toBe(true);
  });
  it('a swap a count cannot see → stale', () => {
    expect(isBriefStale(brief(['a', 'b']), ['a', 'c'])).toBe(true);
  });
  it('legacy row without ids falls back to the capped window size', () => {
    const legacy = { bookmark_ids: null as unknown as string[], bookmark_count_at_generation: BRIEF_BOOKMARK_LIMIT };
    expect(isBriefStale(legacy, Array.from({ length: BRIEF_BOOKMARK_LIMIT }, (_, i) => `x${i}`))).toBe(false);
  });
});

describe('topic page and GET route agree on staleness', () => {
  it('categories over 100: fresh after generating, stale after a new bookmark, both views', async () => {
    for (let n = 1; n <= 150; n++) addBookmark(n);

    const post = await route.POST(req('POST'), ctx());
    expect(post.status).toBe(200);

    // Right after generating, nothing has changed.
    expect(await routeStale()).toBe(false);
    expect((await pageProps()).stale).toBe(false);

    // A new bookmark enters the window (the oldest of the 100 drops out).
    addBookmark(151);
    expect(await routeStale()).toBe(true);
    expect((await pageProps()).stale).toBe(true);
  });

  it('a change outside the window leaves the brief fresh in both views', async () => {
    for (let n = 1; n <= 150; n++) addBookmark(n);
    await route.POST(req('POST'), ctx());

    // Delete the oldest bookmark — it was never part of the brief's input.
    db.bookmarks = db.bookmarks.filter((b) => b.id !== 'bm-0001');
    expect(await routeStale()).toBe(false);
    expect((await pageProps()).stale).toBe(false);
  });

  it('small categories still go stale on add and on remove', async () => {
    for (let n = 1; n <= 10; n++) addBookmark(n);
    await route.POST(req('POST'), ctx());
    expect(await routeStale()).toBe(false);
    expect((await pageProps()).stale).toBe(false);

    db.bookmarks = db.bookmarks.filter((b) => b.id !== 'bm-0005');
    expect(await routeStale()).toBe(true);
    expect((await pageProps()).stale).toBe(true);
  });
});
