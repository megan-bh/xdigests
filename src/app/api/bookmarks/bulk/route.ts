import { NextRequest, NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import { createClient } from '@/lib/supabase/server';

/**
 * Sidebar loaders (category counts, tags, entities, authors, months) are
 * cached under `user-data:${userId}` with a 10-min TTL; without this a filing,
 * flag change or delete left the counts stale for up to that long. Same shape
 * as `invalidateUserData` in src/lib/x-api/sync.ts: revalidation can throw
 * outside a request context, and it must never fail a write that succeeded.
 */
function invalidateUserData(userId: string): void {
  try {
    revalidateTag(`user-data:${userId}`, 'max');
  } catch (err) {
    console.warn('[Bookmarks] revalidateTag failed (non-fatal):', err);
  }
}

/**
 * POST /api/bookmarks/bulk
 * Bulk update bookmarks (category, read/starred status).
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const { ids, action, value } = body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return NextResponse.json({ error: 'No bookmark IDs provided' }, { status: 400 });
  }

  if (ids.length > 100) {
    return NextResponse.json({ error: 'Maximum 100 bookmarks per request' }, { status: 400 });
  }

  let updates: Record<string, unknown> = {};

  switch (action) {
    case 'mark_read':
      updates = { is_read: true };
      break;
    case 'mark_unread':
      updates = { is_read: false };
      break;
    case 'star':
      updates = { is_starred: true };
      break;
    case 'unstar':
      updates = { is_starred: false };
      break;
    case 'archive':
      updates = { is_archived: true };
      break;
    case 'unarchive':
      updates = { is_archived: false };
      break;
    // category_source: see migration 20261110000000 — a hand filing is the
    // user's (protected from eviction, kept by later AI passes).
    // user_subcategory_id is cleared too: it belonged to the previous parent
    // (see the PATCH route).
    case 'set_category':
      updates = { user_category_id: value || null, user_subcategory_id: null, category_source: value ? 'user' : null };
      break;
    case 'remove_category':
      updates = { user_category_id: null, user_subcategory_id: null, category_source: null };
      break;
    default:
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  }

  const { error, count } = await supabase
    .from('bookmarks')
    .update(updates)
    .in('id', ids)
    .eq('user_id', user.id);

  if (error) {
    console.error('Bulk update failed:', error);
    return NextResponse.json({ error: 'Bulk update failed' }, { status: 500 });
  }

  invalidateUserData(user.id);
  return NextResponse.json({ success: true, updated: count || ids.length });
}
