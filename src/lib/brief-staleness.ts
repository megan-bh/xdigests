import type { CategoryBrief } from '@/types';
import type { createClient } from '@/lib/supabase/server';

/**
 * Category brief staleness — the ONE definition. The topic page's server
 * render (`app/(dashboard)/bookmarks/[slug]/page.tsx`, via `loadTopicSummary`)
 * and `GET /api/categories/[id]/brief` both call `isBriefStale`, so they can't
 * disagree.
 *
 * A brief is generated from a **window**: the category's
 * `BRIEF_BOOKMARK_LIMIT` most recently bookmarked bookmarks. The brief row
 * stores that window as `bookmark_ids`.
 *
 *   stored window vs current window      → stale?
 *   ─────────────────────────────────────────────
 *   no brief                             → false (nothing to be stale)
 *   same set of ids                      → false
 *   an id added / removed / re-filed     → true
 *   change outside the window            → false (regenerating would read the
 *     (e.g. the 150th bookmark deleted)            identical input)
 *   stored ids unusable (legacy row)     → compare window sizes instead
 *
 * Why not counts: `bookmark_count_at_generation` is the window size, capped at
 * 100. The route used to compare an exact count against it (every brief over
 * 100 bookmarks was stale forever, even right after generating) while the page
 * compared a count it had itself capped at 100 (a brief over 100 could never
 * go stale). A count also can't see a swap — one bookmark out, one in.
 *
 * `isBriefStale` is pure: the caller fetches the current window; it only
 * decides. `loadTopicSummary` is the topic page's fetch-and-decide.
 */

/**
 * How many bookmarks a brief is generated from (the newest ones). Every query
 * for the window must be `.eq('user_category_id', id)` ordered
 * `bookmarked_at DESC, id ASC` and limited to this. The `id` tiebreak keeps the
 * window's edge deterministic — otherwise two equal timestamps at position 100
 * could swap between queries and flip a brief to stale with nothing changed.
 */
export const BRIEF_BOOKMARK_LIMIT = 100;

export function isBriefStale(
  brief: Pick<CategoryBrief, 'bookmark_ids' | 'bookmark_count_at_generation'> | null | undefined,
  currentWindowIds: readonly string[]
): boolean {
  if (!brief) return false;

  const stored = brief.bookmark_ids;
  if (!Array.isArray(stored)) {
    return Math.min(currentWindowIds.length, BRIEF_BOOKMARK_LIMIT) !== brief.bookmark_count_at_generation;
  }

  const current = new Set(currentWindowIds);
  const generated = new Set(stored);
  if (current.size !== generated.size) return true;
  for (const id of generated) {
    if (!current.has(id)) return true;
  }
  return false;
}

type Supabase = Awaited<ReturnType<typeof createClient>>;

/**
 * A topic's cached summary ("what's in here") and whether it is stale,
 * compared on the same window POST /api/categories/[id]/brief generates from.
 */
export async function loadTopicSummary(
  supabase: Supabase,
  userId: string,
  categoryId: string
): Promise<{ brief: CategoryBrief | null; stale: boolean; windowSize: number }> {
  const [{ data: windowRows, error: windowError }, { data: brief }] = await Promise.all([
    supabase
      .from('bookmarks')
      .select('id')
      .eq('user_category_id', categoryId)
      .eq('user_id', userId)
      .order('bookmarked_at', { ascending: false })
      .order('id', { ascending: true })
      .limit(BRIEF_BOOKMARK_LIMIT),
    supabase.from('category_briefs').select('*').eq('category_id', categoryId).eq('user_id', userId).maybeSingle(),
  ]);
  const ids = ((windowRows ?? []) as Array<{ id: string }>).map((b) => b.id);
  return {
    brief: (brief as CategoryBrief | null) ?? null,
    // A failed read can't prove the brief is out of date — don't nag.
    stale: !windowError && isBriefStale(brief as CategoryBrief | null, ids),
    windowSize: ids.length,
  };
}
