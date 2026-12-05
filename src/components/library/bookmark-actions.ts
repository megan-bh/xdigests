import type { Bookmark } from '@/types';

export type BookmarkPatch = Partial<Pick<Bookmark, 'is_read' | 'is_starred' | 'is_archived' | 'user_category_id'>>;

/**
 * Every Library mutation goes through PATCH /api/bookmarks/[id], which owns
 * the invariants (category_source on filing, subcategory reset, cache
 * revalidation). Resolves to the server's verdict; never throws.
 */
export async function patchBookmark(id: string, patch: BookmarkPatch): Promise<boolean> {
  try {
    const res = await fetch(`/api/bookmarks/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** What a PATCH does to the row locally — mirrors the route (filing clears the subtopic). */
export function applyPatch(b: Bookmark, patch: BookmarkPatch): Bookmark {
  const next = { ...b, ...patch };
  if ('user_category_id' in patch) next.user_subcategory_id = null;
  return next;
}
