import type { XTweet, XUser, XMedia, XBookmarksResponse } from '@/types';

/**
 * The canonical shape a bookmark takes before it is written.
 *
 * Both importers — the X API sync and the browser extension — must produce
 * this exact shape, and both hand it to the `upsert_bookmarks` RPC. Keeping
 * one type and one write path is what stops the two pipes from drifting into
 * subtly different rows for the same tweet. `tests/unit/transform-parity.test.ts`
 * pins that guarantee.
 *
 * `user_id` is deliberately absent: it is supplied server-side by the RPC from
 * the authenticated session, never taken from a payload.
 */
export interface BookmarkRecord {
  tweet_id: string;
  author_id: string;
  author_username: string;
  author_name: string | null;
  author_avatar_url: string | null;
  content: string;
  tweet_url: string;
  tweet_created_at: string | null;
  bookmarked_at?: string;
  likes_count: number;
  retweets_count: number;
  replies_count: number;
  quotes_count: number;
  has_media: boolean;
  media_type: string | null;
  media_urls: { type: string; url: string; preview_url?: string }[] | null;
  urls: {
    url: string;
    expanded_url: string;
    display_url: string;
    title?: string;
    description?: string;
    image?: string;
  }[] | null;
  conversation_id: string | null;
  in_reply_to_user_id: string | null;
  is_thread_start: boolean;
}

/**
 * Transforms an X API bookmarks response into canonical bookmark records.
 *
 * Long posts arrive with the full body under `note_tweet` and a truncated
 * `text`; we always prefer `note_tweet` so AI categorization and briefs see
 * the whole post rather than the first 280 characters.
 */
export function transformBookmarksResponse(
  response: XBookmarksResponse
): BookmarkRecord[] {
  if (!response.data) return [];

  const usersMap = new Map<string, XUser>();
  const mediaMap = new Map<string, XMedia>();

  response.includes?.users?.forEach((user) => usersMap.set(user.id, user));
  response.includes?.media?.forEach((media) => mediaMap.set(media.media_key, media));

  return response.data.map((tweet: XTweet) => {
    const author = usersMap.get(tweet.author_id);

    const mediaKeys = tweet.attachments?.media_keys || [];
    const mediaItems = mediaKeys
      .map((key) => mediaMap.get(key))
      .filter((m): m is XMedia => m !== undefined);

    const hasMedia = mediaItems.length > 0;
    const mediaType = hasMedia ? mediaItems[0].type : null;
    const mediaUrls = hasMedia
      ? mediaItems.map((m) => ({
          type: m.type,
          url: m.url || m.preview_image_url || '',
          preview_url: m.preview_image_url,
        }))
      : null;

    // Article covers live in includes.media, referenced by key.
    let articleCoverUrl: string | null = null;
    if (tweet.article?.cover_media) {
      const coverMedia = mediaMap.get(tweet.article.cover_media);
      if (coverMedia) {
        articleCoverUrl = coverMedia.url || coverMedia.preview_image_url || null;
      }
    }

    // Long posts carry their own entity set; prefer it so URLs past the
    // 280-char truncation point are not lost.
    const rawUrls = tweet.note_tweet?.entities?.urls || tweet.entities?.urls;
    const urls = rawUrls?.map((u) => {
      const expanded = u.unwound_url || u.expanded_url;
      const isArticleUrl = expanded.includes('/article/') &&
        (expanded.includes('x.com') || expanded.includes('twitter.com'));

      if (isArticleUrl && tweet.article) {
        return {
          url: u.url,
          expanded_url: expanded,
          display_url: u.display_url,
          ...(tweet.article.title && { title: tweet.article.title }),
          ...(tweet.article.preview_text && { description: tweet.article.preview_text }),
          ...(articleCoverUrl && { image: articleCoverUrl }),
        };
      }

      return {
        url: u.url,
        expanded_url: expanded,
        display_url: u.display_url,
        ...(u.title && { title: u.title }),
        ...(u.description && { description: u.description }),
        ...(u.images?.[0]?.url && { image: u.images[0].url }),
      };
    }) || null;

    // One fallback, used for both the column and the URL built from it. These
    // used to disagree ('unknown' vs 'x'), so re-importing the same tweet
    // flipped the stored tweet_url depending on which importer ran last. The
    // extension uses 'unknown' too — all three must stay in step.
    const username = author?.username || 'unknown';

    return {
      tweet_id: tweet.id,
      author_id: tweet.author_id,
      author_username: username,
      author_name: author?.name || null,
      author_avatar_url: author?.profile_image_url || null,
      content: tweet.note_tweet?.text || tweet.text,
      tweet_url: `https://x.com/${username}/status/${tweet.id}`,
      tweet_created_at: tweet.created_at || null,
      likes_count: tweet.public_metrics?.like_count || 0,
      retweets_count: tweet.public_metrics?.retweet_count || 0,
      replies_count: tweet.public_metrics?.reply_count || 0,
      quotes_count: tweet.public_metrics?.quote_count || 0,
      has_media: hasMedia,
      media_type: mediaType,
      media_urls: mediaUrls,
      urls,
      conversation_id: tweet.conversation_id || null,
      in_reply_to_user_id: tweet.in_reply_to_user_id || null,
      is_thread_start: tweet.conversation_id === tweet.id,
    };
  });
}
