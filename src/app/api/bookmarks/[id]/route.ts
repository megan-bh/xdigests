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
 * PATCH /api/bookmarks/[id]
 * Updates a bookmark (category, notes, read/starred status).
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const updates: Record<string, unknown> = {};

  // Allowed fields to update
  const allowedFields = [
    'is_read',
    'is_starred',
    'is_archived',
    'user_notes',
    'user_category_id',
  ];

  for (const field of allowedFields) {
    if (body[field] !== undefined) {
      updates[field] = body[field];
    }
  }

  // A hand filing is the user's (protected from eviction, kept by later AI
  // passes); clearing it leaves nothing filed. See migration 20261110000000.
  if ('user_category_id' in updates) {
    updates.category_source = updates.user_category_id ? 'user' : null;
    // The old subcategory belonged to the previous parent. Left behind, it
    // filed the row under a child of a different category, and on an unfiled
    // row it read as "filed, unknown source", which eviction protects forever.
    updates.user_subcategory_id = null;
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No updates provided' }, { status: 400 });
  }

  const { data: bookmark, error } = await supabase
    .from('bookmarks')
    .update(updates)
    .eq('id', id)
    .eq('user_id', user.id)
    .select()
    .single();

  if (error) {
    if (error.code === 'PGRST116') {
      return NextResponse.json({ error: 'Bookmark not found' }, { status: 404 });
    }
    console.error('Failed to update bookmark:', error);
    return NextResponse.json({ error: 'Failed to update bookmark' }, { status: 500 });
  }

  invalidateUserData(user.id);
  return NextResponse.json({ bookmark });
}

/**
 * DELETE /api/bookmarks/[id]
 * Deletes a single bookmark.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { error } = await supabase
    .from('bookmarks')
    .delete()
    .eq('id', id)
    .eq('user_id', user.id);

  if (error) {
    console.error('Failed to delete bookmark:', error);
    return NextResponse.json({ error: 'Failed to delete bookmark' }, { status: 500 });
  }

  invalidateUserData(user.id);
  return NextResponse.json({ success: true });
}
