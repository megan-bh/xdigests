import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * The single-bookmark PATCH/DELETE and bulk routes never revalidated the
 * sidebar's `user-data:<id>` cache tag, so category counts stayed stale for up
 * to the 10-min TTL after a filing. Revalidation is best-effort: it can throw
 * outside a request context and must never fail a write that succeeded.
 */

const revalidateTag = vi.hoisted(() => vi.fn());
vi.mock('next/cache', () => ({ revalidateTag }));

let writeError: { code?: string; message: string } | null = null;
const chain = {
  update: vi.fn(() => chain),
  delete: vi.fn(() => chain),
  eq: vi.fn(() => chain),
  in: vi.fn(() => chain),
  select: vi.fn(() => chain),
  single: vi.fn(async () => ({ data: writeError ? null : { id: 'b1' }, error: writeError })),
  then: (resolve: (v: unknown) => void) => resolve({ error: writeError, count: 1 }),
};
const client = {
  auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
  from: vi.fn(() => chain),
};
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client) }));

const { PATCH, DELETE } = await import('@/app/api/bookmarks/[id]/route');
const { POST: BULK } = await import('@/app/api/bookmarks/bulk/route');

const req = (body?: unknown) =>
  new NextRequest('http://localhost/api/x', { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const params = { params: Promise.resolve({ id: 'b1' }) };

beforeEach(() => {
  writeError = null;
  revalidateTag.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('bookmark write routes revalidate the sidebar cache', () => {
  it('PATCH (re-filing) revalidates user-data', async () => {
    const res = await PATCH(req({ user_category_id: 'cat-1' }), params);
    expect(res.status).toBe(200);
    expect(revalidateTag).toHaveBeenCalledWith('user-data:user-1', 'max');
  });

  it('DELETE revalidates user-data', async () => {
    const res = await DELETE(req(), params);
    expect(res.status).toBe(200);
    expect(revalidateTag).toHaveBeenCalledWith('user-data:user-1', 'max');
  });

  it('bulk set_category revalidates user-data', async () => {
    const res = await BULK(req({ ids: ['b1', 'b2'], action: 'set_category', value: 'cat-1' }));
    expect(res.status).toBe(200);
    expect(revalidateTag).toHaveBeenCalledWith('user-data:user-1', 'max');
  });

  it('a failed write does not revalidate', async () => {
    writeError = { message: 'db down' };
    expect((await PATCH(req({ is_starred: true }), params)).status).toBe(500);
    expect((await DELETE(req(), params)).status).toBe(500);
    expect((await BULK(req({ ids: ['b1'], action: 'star' }))).status).toBe(500);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it('a throwing revalidateTag never fails a successful write', async () => {
    revalidateTag.mockImplementation(() => { throw new Error('outside request scope'); });
    expect((await PATCH(req({ user_category_id: 'cat-1' }), params)).status).toBe(200);
    expect((await DELETE(req(), params)).status).toBe(200);
    expect((await BULK(req({ ids: ['b1'], action: 'remove_category' }))).status).toBe(200);
    expect(revalidateTag).toHaveBeenCalledTimes(3);
  });
});
