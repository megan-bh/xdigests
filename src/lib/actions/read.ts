'use server';

import { revalidateTag } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { appendFive, setLater, type ReadItem } from '@/lib/read-queue-server';

/**
 * Read's three actions. "Done" is the existing read flag (`bookmarks.is_read`);
 * "Later" and "five more" only touch today's stored queue.
 */

type Result = { ok: true } | { ok: false; error: string };

async function currentUserId(): Promise<string | null> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user?.id ?? null;
}

/** Done (read = true) or its undo (read = false). */
export async function setBookmarkRead(bookmarkId: string, read: boolean): Promise<Result> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: 'Please sign in again.' };

  const { error } = await supabase
    .from('bookmarks')
    .update({ is_read: read })
    .eq('id', bookmarkId)
    .eq('user_id', user.id);
  if (error) return { ok: false, error: 'Could not save that. Try again.' };

  try {
    revalidateTag(`user-data:${user.id}`, 'max');
  } catch {
    // Cache invalidation never fails a write that succeeded.
  }
  return { ok: true };
}

/** Later (defer = true) or its undo. */
export async function deferBookmark(bookmarkId: string, defer: boolean): Promise<Result> {
  const userId = await currentUserId();
  if (!userId) return { ok: false, error: 'Please sign in again.' };
  try {
    await setLater(userId, bookmarkId, defer);
    return { ok: true };
  } catch (err) {
    console.error('[read] defer failed:', err);
    return { ok: false, error: 'Could not save that. Try again.' };
  }
}

/** "Five more": appends up to five new picks to today's queue. */
export async function pullFiveMore(): Promise<
  { ok: true; items: ReadItem[]; moreAvailable: number; dayFull: boolean } | { ok: false; error: string }
> {
  const userId = await currentUserId();
  if (!userId) return { ok: false, error: 'Please sign in again.' };
  try {
    const { items, moreAvailable, dayFull } = await appendFive(userId);
    return { ok: true, items, moreAvailable, dayFull };
  } catch (err) {
    console.error('[read] five more failed:', err);
    return { ok: false, error: 'Could not pick five more right now. Try again.' };
  }
}
