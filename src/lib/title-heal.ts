/**
 * Self-heal for link-title-blind imports (used by /api/extension/ingest).
 *
 * Rows imported before the extension could read article/card titles were
 * classified from a bare "https://t.co/x" and buried in "Other". When a later
 * import delivers a title for such a row, its AI classification is cleared so
 * the next categorization pass redoes it with the title in view.
 *
 * Eligibility uses the explicit filing source (bookmarks.category_source,
 * migration 20261110000000): only AI filings, or rows with no filing at all.
 * It used to filter on `user_category_id IS NULL` as a proxy for "not
 * hand-filed", but the classifier sets user_category_id on every row it files,
 * so that matched nothing and the heal never ran. A filed row with an unknown
 * (NULL) source might be a hand filing from before the column existed, so it
 * is left alone, the same way eviction treats it.
 */

const HEALABLE = 'category_source.eq.ai,and(category_source.is.null,user_category_id.is.null,user_subcategory_id.is.null)';

// The service-role client from createAdminClient(); loosely typed on purpose
// (no generated DB types in this repo).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = any;

/** Tweet ids whose stored classification predates the title we just received. */
export async function findTitleHealCandidates(
  admin: Admin,
  userId: string,
  titledTweetIds: string[]
): Promise<string[]> {
  if (titledTweetIds.length === 0) return [];
  const { data: stale } = await admin
    .from('bookmarks')
    .select('tweet_id, urls')
    .eq('user_id', userId)
    .not('category', 'is', null)
    .or(HEALABLE)
    .in('tweet_id', titledTweetIds);
  return ((stale ?? []) as Array<{ tweet_id: string; urls: { title?: string }[] | null }>)
    .filter((r) => !(r.urls ?? []).some((u) => u?.title))
    .map((r) => r.tweet_id);
}

/**
 * Return the rows to the pending set (category IS NULL). The same eligibility
 * filter is re-applied, so a row the user hand-filed in the meantime is skipped.
 */
export async function resetForRecategorization(admin: Admin, userId: string, tweetIds: string[]) {
  return admin
    .from('bookmarks')
    .update({ category: null, subcategory: null })
    .eq('user_id', userId)
    .or(HEALABLE)
    .in('tweet_id', tweetIds);
}
