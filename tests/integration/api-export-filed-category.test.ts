import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Export used to print the AI text column `category` — the classifier's last
 * answer, which stays set after the user re-files a bookmark, removes it from
 * a category, or deletes the category. The export must show the FILING: the
 * filed category's (and subcategory's) name from the categories table.
 */

const bookmarks = [
  {
    id: 'bm-refiled',
    tweet_id: 't1',
    author_username: 'alice',
    author_name: 'Alice',
    content: 'figma autolayout tricks',
    tweet_url: 'https://x.com/alice/status/t1',
    tweet_created_at: '2026-01-01T00:00:00Z',
    imported_at: '2026-01-02T00:00:00Z',
    likes_count: 1,
    retweets_count: 0,
    replies_count: 0,
    category: 'Tech & Programming', // stale AI answer
    subcategory: 'React', // stale AI answer
    user_category_id: 'cat-design',
    user_subcategory_id: 'sub-figma',
    tags: ['figma'],
    is_starred: false,
    is_read: false,
    user_notes: null,
  },
  {
    id: 'bm-unfiled',
    tweet_id: 't2',
    author_username: 'bob',
    author_name: 'Bob',
    content: 'a meme',
    tweet_url: 'https://x.com/bob/status/t2',
    tweet_created_at: '2026-01-01T00:00:00Z',
    imported_at: '2026-01-02T00:00:00Z',
    likes_count: 0,
    retweets_count: 0,
    replies_count: 0,
    category: 'Memes & Humor', // AI text left behind after the user unfiled it
    subcategory: null,
    user_category_id: null,
    user_subcategory_id: null,
    tags: [],
    is_starred: false,
    is_read: false,
    user_notes: null,
  },
];
const categories = [
  { id: 'cat-design', name: 'Design & UX' },
  { id: 'sub-figma', name: 'Figma' },
];

function chain(data: unknown) {
  const c: Record<string, unknown> = {
    select: () => c,
    eq: () => c,
    in: () => c,
    order: () => c,
    range: (from: number, to: number) => chain(Array.isArray(data) ? data.slice(from, to + 1) : data),
    then: (res: (v: unknown) => unknown) => Promise.resolve({ data, error: null }).then(res),
  };
  return c;
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }) },
    from: (table: string) => chain(table === 'categories' ? categories : bookmarks),
  })),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
  RATE_LIMITS: { export: {} },
}));

import { GET } from '@/app/api/export/route';

const exportAs = (format: string) => GET(new NextRequest(`http://localhost/api/export?format=${format}`));

beforeEach(() => vi.clearAllMocks());

describe('GET /api/export — category is the filing, not the AI text', () => {
  it('JSON names the filed category and subcategory', async () => {
    const data = await (await exportAs('json')).json();
    const refiled = data.find((b: { id: string }) => b.id === 'bm-refiled');
    const unfiled = data.find((b: { id: string }) => b.id === 'bm-unfiled');

    expect(refiled.category).toBe('Design & UX');
    expect(refiled.subcategory).toBe('Figma');
    expect(unfiled.category).toBeNull();
    expect(unfiled.subcategory).toBeNull();
  });

  it('CSV prints the filed names, never the stale AI text', async () => {
    const csv = await (await exportAs('csv')).text();
    const [header, ...rows] = csv.split('\n');
    const cols = header.split(',');
    const catIdx = cols.indexOf('Category');
    const subIdx = cols.indexOf('Subcategory');
    expect(subIdx).toBe(catIdx + 1);

    expect(rows[0].split(',')[catIdx]).toBe('Design & UX');
    expect(rows[0].split(',')[subIdx]).toBe('Figma');
    expect(rows[1].split(',')[catIdx]).toBe('');
    expect(csv).not.toContain('Tech & Programming');
    expect(csv).not.toContain('Memes & Humor');
  });

  it('Markdown groups by the filed category; unfiled rows are Uncategorized', async () => {
    const md = await (await exportAs('markdown')).text();
    expect(md).toContain('## Design & UX');
    expect(md).toContain('Figma');
    expect(md).toContain('## Uncategorized');
    expect(md).not.toContain('## Tech & Programming');
    expect(md).not.toContain('## Memes & Humor');
  });
});
