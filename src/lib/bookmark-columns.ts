/**
 * The columns to select when fetching bookmark rows.
 *
 * Exists because `select('*')` became expensive: `bookmarks.embedding` is a
 * 768-dimension vector, so a wildcard select ships ~6KB of floats per row that
 * no client reads — roughly 120KB of dead JSON on a 20-row page, and megabytes
 * on an export. Postgres also has to serialise all of it.
 *
 * Use this for any query that returns rows. Count-only queries
 * (`{ count: 'exact', head: true }`) transfer no rows, so `select('*')` there
 * is harmless and stays as-is.
 *
 * Written as one literal with `as const`, not a joined array: the Supabase
 * client parses the column list at the type level, and a runtime-built string
 * widens to `string`, which makes every row come back as `GenericStringError`.
 *
 * Deliberately excluded:
 *  - `embedding`, `embedding_generated_at` — retrieval internals, never rendered
 *  - `entities_extracted_at` — a backfill marker
 */
// Kept on one line on purpose — splitting it with `+` widens the type back to
// `string` and defeats the parsing described above.
// prettier-ignore
export const BOOKMARK_COLUMNS = 'id, user_id, tweet_id, author_id, author_username, author_name, author_avatar_url, content, tweet_url, tweet_created_at, bookmarked_at, imported_at, likes_count, retweets_count, replies_count, quotes_count, has_media, media_type, media_urls, urls, conversation_id, in_reply_to_user_id, is_thread_start, thread_position, category, subcategory, tags, summary, is_read, is_starred, is_archived, user_notes, user_category_id, user_subcategory_id, read_time_minutes, updated_at';
