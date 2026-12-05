'use server';

import { revalidateTag } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { fetchViewPage, isShelf, isTopicId, type LibraryView } from '@/lib/library-views';
import type { Bookmark } from '@/types';

/**
 * Invalidate the caller's cached library data (topics, counts, hints).
 * Called by the header pill the moment categorization drains to zero, so
 * background completions — extension ingest, a self-healed run — refresh the
 * Library without the user reloading. Runs as a server action, so
 * `revalidateTag` has the request context it needs (a detached background
 * kick does not).
 */
export async function revalidateBookmarkData(): Promise<void> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;
  revalidateTag(`user-data:${user.id}`, 'max');
  revalidateTag(`categories:${user.id}`, 'max');
}

/**
 * The next page of a Library list ("Show more"). `slug` is the same value as
 * the `/bookmarks/[slug]` segment: a shelf name or a topic id.
 */
export async function loadLibraryPage(
  slug: string,
  page: number
): Promise<{ ok: true; rows: Bookmark[] } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: 'Please sign in again.' };
  if (!Number.isInteger(page) || page < 1) return { ok: false, error: 'Bad page' };

  let view: LibraryView;
  if (isShelf(slug)) {
    view = { kind: slug };
  } else if (isTopicId(slug)) {
    const { data: topic } = await supabase
      .from('categories')
      .select('id, parent_id')
      .eq('id', slug)
      .eq('user_id', user.id)
      .maybeSingle();
    if (!topic) return { ok: false, error: 'That topic no longer exists.' };
    view = { kind: 'topic', id: topic.id, parentId: topic.parent_id };
  } else {
    return { ok: false, error: 'Unknown list' };
  }

  try {
    const { rows } = await fetchViewPage(supabase, user.id, view, page);
    return { ok: true, rows };
  } catch (err) {
    console.error('[library] page load failed:', err);
    return { ok: false, error: 'Could not load more. Try again.' };
  }
}
