import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Who filed a bookmark — the AI or the user — is explicit (`category_source`,
 * migration 20261110000000). Eviction only protects hand filings, so every
 * manual filing path must record 'user' and every unfiling must clear it.
 */

const updates: Array<Record<string, unknown>> = [];
const chain = {
  update: vi.fn((u: Record<string, unknown>) => { updates.push(u); return chain; }),
  eq: vi.fn(() => chain),
  in: vi.fn(() => chain),
  select: vi.fn(() => chain),
  single: vi.fn(async () => ({ data: { id: 'b1' }, error: null })),
  then: (resolve: (v: unknown) => void) => resolve({ error: null, count: 1 }),
};
const client = {
  auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
  from: vi.fn(() => chain),
};
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client) }));

const { PATCH } = await import('@/app/api/bookmarks/[id]/route');
const { POST: BULK } = await import('@/app/api/bookmarks/bulk/route');

const req = (body: unknown) =>
  new NextRequest('http://localhost/api/x', { method: 'POST', body: JSON.stringify(body) });
const params = { params: Promise.resolve({ id: 'b1' }) };

beforeEach(() => { updates.length = 0; });

describe('category_source on manual filing', () => {
  it('PATCH with a category marks the filing as the user\'s', async () => {
    await PATCH(req({ user_category_id: 'cat-1' }), params);
    expect(updates[0]).toEqual({ user_category_id: 'cat-1', category_source: 'user', user_subcategory_id: null });
  });

  it('PATCH clearing the category clears the source', async () => {
    await PATCH(req({ user_category_id: null }), params);
    expect(updates[0]).toEqual({ user_category_id: null, category_source: null, user_subcategory_id: null });
  });

  it('PATCH of unrelated fields leaves the source alone', async () => {
    await PATCH(req({ is_starred: true }), params);
    expect(updates[0]).toEqual({ is_starred: true });
  });

  it('bulk set_category / remove_category record and clear the source', async () => {
    await BULK(req({ ids: ['b1', 'b2'], action: 'set_category', value: 'cat-1' }));
    await BULK(req({ ids: ['b1'], action: 'remove_category' }));
    expect(updates).toEqual([
      { user_category_id: 'cat-1', user_subcategory_id: null, category_source: 'user' },
      { user_category_id: null, user_subcategory_id: null, category_source: null },
    ]);
  });
});
