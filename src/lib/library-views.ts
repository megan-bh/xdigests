import { BOOKMARK_COLUMNS } from '@/lib/bookmark-columns';
import type { createClient } from '@/lib/supabase/server';
import type { Bookmark } from '@/types';

/**
 * The Library's lists. A topic page (`/bookmarks/[slug]`) is one of these:
 * a real topic or subtopic by id, or one of four built-in shelves.
 */
export const SHELVES = ['all', 'starred', 'unsorted', 'archived'] as const;
export type Shelf = (typeof SHELVES)[number];

export type LibraryView =
  | { kind: Shelf }
  | { kind: 'topic'; id: string; parentId: string | null };

export const PAGE_SIZE = 20;

export const SHELF_TITLES: Record<Shelf, string> = {
  all: 'All bookmarks',
  starred: 'Starred',
  unsorted: 'Not in a topic yet',
  archived: 'Archived',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isShelf(slug: string): slug is Shelf {
  return (SHELVES as readonly string[]).includes(slug);
}

export function isTopicId(slug: string): boolean {
  return UUID_RE.test(slug);
}

/** Whether a bookmark still belongs in a view after a change (star, move, archive…). */
export function belongsIn(view: LibraryView | { kind: 'search' }, b: Bookmark): boolean {
  switch (view.kind) {
    case 'archived':
      return b.is_archived;
    case 'search':
      return !b.is_archived;
    case 'all':
      return !b.is_archived;
    case 'starred':
      return !b.is_archived && b.is_starred;
    case 'unsorted':
      return !b.is_archived && !b.user_category_id;
    case 'topic':
      return (
        !b.is_archived &&
        (view.parentId ? b.user_subcategory_id === view.id : b.user_category_id === view.id)
      );
  }
}

type Supabase = Awaited<ReturnType<typeof createClient>>;

/** One page of a view, newest saved first, with the view's total. */
export async function fetchViewPage(
  supabase: Supabase,
  userId: string,
  view: LibraryView,
  page: number
): Promise<{ rows: Bookmark[]; total: number }> {
  let q = supabase.from('bookmarks').select(BOOKMARK_COLUMNS, { count: 'exact' }).eq('user_id', userId);

  switch (view.kind) {
    case 'archived':
      q = q.eq('is_archived', true);
      break;
    case 'all':
      q = q.eq('is_archived', false);
      break;
    case 'starred':
      q = q.eq('is_archived', false).eq('is_starred', true);
      break;
    case 'unsorted':
      q = q.eq('is_archived', false).is('user_category_id', null);
      break;
    case 'topic':
      q = q.eq('is_archived', false).eq(view.parentId ? 'user_subcategory_id' : 'user_category_id', view.id);
      break;
  }

  const from = (page - 1) * PAGE_SIZE;
  const { data, count, error } = await q
    .order('bookmarked_at', { ascending: false, nullsFirst: false })
    .order('id', { ascending: true })
    .range(from, from + PAGE_SIZE - 1);

  if (error) throw new Error(`library view: ${error.message}`);
  return { rows: (data ?? []) as unknown as Bookmark[], total: count ?? 0 };
}
