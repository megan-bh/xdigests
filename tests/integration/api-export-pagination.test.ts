import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Found in the Nov 11, 2026 production test: exporting a 4,111-bookmark
 * library returned exactly 1,000 rows. PostgREST caps every response at 1,000,
 * and the export ran one unpaged query. The fake below enforces that cap the
 * way PostgREST does, so a single query can never see more than 1,000 rows.
 */

const POSTGREST_MAX_ROWS = 1000;
const TOTAL = 2500;

const library = Array.from({ length: TOTAL }, (_, i) => ({
  id: `bm-${String(i).padStart(5, '0')}`,
  tweet_id: `t${i}`,
  author_username: 'alice',
  author_name: 'Alice',
  content: `post ${i}`,
  tweet_url: `https://x.com/alice/status/t${i}`,
  tweet_created_at: '2026-01-01T00:00:00Z',
  // Whole batches share one imported_at, so the order needs a tiebreaker.
  imported_at: `2026-01-0${1 + Math.floor(i / 1000)}T00:00:00Z`,
  likes_count: 0,
  retweets_count: 0,
  replies_count: 0,
  category: null,
  subcategory: null,
  user_category_id: null,
  user_subcategory_id: null,
  tags: [],
  is_starred: false,
  is_read: false,
  user_notes: null,
}));

const calls = vi.hoisted(() => ({ orders: [] as string[][], ranges: [] as Array<[number, number]> }));

function bookmarksQuery() {
  const orders: string[] = [];
  let range: [number, number] | null = null;
  const run = () => {
    let rows = [...library];
    if (orders.length) {
      // Sort by the requested keys, then cap like PostgREST.
      rows.sort((a, b) => {
        for (const key of orders) {
          const [col, dir] = key.split(':') as [keyof (typeof library)[number], string];
          const av = String(a[col]);
          const bv = String(b[col]);
          if (av !== bv) return (av < bv ? -1 : 1) * (dir === 'desc' ? -1 : 1);
        }
        return 0;
      });
    }
    const [from, to] = range ?? [0, rows.length - 1];
    rows = rows.slice(from, to + 1).slice(0, POSTGREST_MAX_ROWS);
    return Promise.resolve({ data: rows, error: null });
  };
  const q: Record<string, unknown> = {
    select: () => q,
    eq: () => q,
    in: () => q,
    order: (col: string, opts?: { ascending?: boolean }) => {
      orders.push(`${col}:${opts?.ascending === false ? 'desc' : 'asc'}`);
      return q;
    },
    range: (from: number, to: number) => {
      range = [from, to];
      calls.ranges.push([from, to]);
      return q;
    },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      calls.orders.push([...orders]);
      return run().then(res, rej);
    },
  };
  return q;
}

function categoriesQuery() {
  const q: Record<string, unknown> = {
    select: () => q,
    eq: () => q,
    then: (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res),
  };
  return q;
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }) },
    from: (table: string) => (table === 'categories' ? categoriesQuery() : bookmarksQuery()),
  })),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
  RATE_LIMITS: { export: {} },
}));

import { GET } from '@/app/api/export/route';

beforeEach(() => {
  calls.orders = [];
  calls.ranges = [];
});

describe('GET /api/export — past PostgREST\'s 1,000-row cap', () => {
  it('exports every bookmark in a library larger than 1,000, each exactly once', async () => {
    const res = await GET(new NextRequest('http://localhost/api/export?format=json'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ tweet_id: string }>;

    expect(body).toHaveLength(TOTAL);
    expect(new Set(body.map((b) => b.tweet_id)).size).toBe(TOTAL);
  });

  it('pages with a total order, so rows sharing an imported_at cannot shift between pages', async () => {
    await GET(new NextRequest('http://localhost/api/export?format=json'));
    expect(calls.orders.length).toBeGreaterThan(1);
    for (const order of calls.orders) expect(order).toEqual(['imported_at:desc', 'id:asc']);
  });

  it('includes the full library in CSV too', async () => {
    const res = await GET(new NextRequest('http://localhost/api/export?format=csv'));
    const csv = await res.text();
    expect(csv.trim().split('\n')).toHaveLength(TOTAL + 1); // + header
  });
});
