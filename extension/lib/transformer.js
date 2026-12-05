/**
 * Transforms X's internal GraphQL response into BookmarkInsert objects
 * matching the webapp's database schema.
 *
 * X's internal GraphQL returns deeply nested tweet data in varying shapes
 * depending on the endpoint version. This transformer tries multiple known
 * paths to find tweet data.
 */

/**
 * Extract tweets from any bookmark-related GraphQL response.
 * Tries multiple known response shapes.
 */
export function extractFromBookmarksResponse(data) {
  const tweets = [];

  try {
    // Find the timeline object — X nests it under varying keys
    const timeline = findTimeline(data?.data);
    if (!timeline) {
      console.warn('[XBA] Could not find timeline in response. Keys:', Object.keys(data?.data || {}));
      return tweets;
    }

    const instructions = timeline.instructions || [];

    for (const instruction of instructions) {
      // Handle both "entries" (TimelineAddEntries) and "entry" (TimelineReplaceEntry)
      const entries = instruction.entries || (instruction.entry ? [instruction.entry] : []);

      for (const entry of entries) {
        // Skip cursor entries
        if (entry.entryId?.startsWith('cursor-')) continue;

        // Try multiple paths to find tweet data
        const tweetResult =
          entry.content?.itemContent?.tweet_results?.result ||
          entry.content?.content?.tweetResult?.result ||
          entry.content?.itemContent?.tweetResult?.result;

        if (tweetResult) {
          const bookmark = transformTweet(tweetResult);
          if (bookmark) tweets.push(bookmark);
        }
      }
    }
  } catch (err) {
    console.warn('[XBA] Failed to extract bookmarks:', err);
  }

  console.log(`[XBA] Extracted ${tweets.length} tweets from response`);
  return tweets;
}

/**
 * Find the timeline object in the GraphQL response data.
 * X uses various key names: bookmark_timeline_v2, bookmark_timeline,
 * bookmarkTimeline_v2, etc.
 */
function findTimeline(data) {
  if (!data) return null;

  // Direct known paths
  const knownPaths = [
    data.bookmark_timeline_v2?.timeline,
    data.bookmark_timeline?.timeline,
    data.bookmarkTimeline_v2?.timeline,
    data.bookmarkTimeline?.timeline,
  ];

  for (const t of knownPaths) {
    if (t?.instructions) return t;
  }

  // Fallback: search all top-level keys for anything with a timeline.instructions
  for (const key of Object.keys(data)) {
    const val = data[key];
    if (val?.timeline?.instructions) return val.timeline;
  }

  return null;
}

/**
 * Transform a single tweet result (from GraphQL) to BookmarkInsert format.
 */
function transformTweet(tweetResult) {
  try {
    // Handle TweetWithVisibilityResults wrapper
    const tweet = tweetResult.tweet || tweetResult;

    // Skip tombstoned/unavailable tweets
    if (tweet.__typename === 'TweetTombstone') return null;
    if (tweet.__typename === 'TweetUnavailable') return null;

    const legacy = tweet.legacy;
    const core = tweet.core?.user_results?.result;
    const userLegacy = core?.legacy;

    // X moved identity fields out of user_results.result.legacy and into
    // core.core during 2026. Requiring userLegacy would mean that the day X
    // finishes that migration, every tweet silently transforms to null and the
    // extension imports nothing while reporting success. Accept either
    // location: the tweet's own `legacy` (still the source of text, counts and
    // ids) plus identity from whichever of the two the response carries.
    const coreUser = core?.core || {};
    const hasIdentity = !!(coreUser.screen_name || userLegacy?.screen_name);

    if (!legacy || !hasIdentity) return null;

    // Extract media
    const mediaEntities = legacy.extended_entities?.media || legacy.entities?.media || [];
    const hasMedia = mediaEntities.length > 0;
    const mediaType = hasMedia ? mediaEntities[0].type : null;
    const mediaUrls = hasMedia
      ? mediaEntities.map(m => ({
          type: m.type,
          url: m.media_url_https || m.url,
          preview_url: m.media_url_https,
        }))
      : null;

    // GraphQL legacy URL entities carry only url/expanded_url/display_url —
    // never a title. The human-readable metadata lives elsewhere on the tweet:
    // native X Articles under `article.article_results.result`, external link
    // previews under `card.legacy.binding_values`. Without folding those in,
    // an article bookmark's content is just "https://t.co/x" and the classifier
    // has nothing to categorize on — 500+ bookmarks landed in "Other" this way.
    const article = extractArticle(tweet);
    const card = extractCard(tweet);

    // Extract URLs (filter out media t.co URLs)
    const urlEntities = legacy.entities?.urls || [];
    const urls = urlEntities.length > 0
      ? urlEntities.map(u => {
          const expanded = u.expanded_url || '';
          const isArticleUrl = expanded.includes('/article/') &&
            (expanded.includes('x.com') || expanded.includes('twitter.com'));

          let meta = null;
          if (isArticleUrl && article) {
            meta = article;
          } else if (card && (!card.url || card.url === u.url)) {
            meta = card;
          }

          return {
            url: u.url,
            expanded_url: u.expanded_url,
            display_url: u.display_url,
            ...(u.title && { title: u.title }),
            ...(u.description && { description: u.description }),
            ...(meta?.title && !u.title && { title: meta.title }),
            ...(meta?.description && !u.description && { description: meta.description }),
            ...(meta?.image && { image: meta.image }),
          };
        })
      : null;

    // Use note_tweet text for long tweets, fall back to legacy full_text
    const noteTweet = tweet.note_tweet?.note_tweet_results?.result;
    const content = noteTweet?.text || legacy.full_text || '';

    // Parse X's date format: "Mon Jan 01 00:00:00 +0000 2026"
    let tweetCreatedAt = null;
    if (legacy.created_at) {
      try {
        tweetCreatedAt = new Date(legacy.created_at).toISOString();
      } catch {
        tweetCreatedAt = null;
      }
    }

    const tweetId = legacy.id_str || tweet.rest_id;

    // 'unknown' — not '' — because the server-side transformer
    // (src/lib/x-api/transform.ts) uses the same fallback, and both paths write
    // the same column through the same upsert_bookmarks RPC. An empty string
    // also produced a broken tweet_url of the form https://x.com//status/<id>.
    const username = coreUser.screen_name || userLegacy?.screen_name || 'unknown';
    const displayName = coreUser.name || userLegacy?.name || null;
    const avatarUrl = core?.avatar?.image_url?.replace('_normal', '_200x200')
      || userLegacy?.profile_image_url_https?.replace('_normal', '_200x200')
      || null;

    return {
      tweet_id: tweetId,
      author_id: core?.rest_id || legacy.user_id_str,
      author_username: username,
      author_name: displayName,
      author_avatar_url: avatarUrl,
      content,
      tweet_url: `https://x.com/${username}/status/${tweetId}`,
      tweet_created_at: tweetCreatedAt,
      likes_count: legacy.favorite_count || 0,
      retweets_count: legacy.retweet_count || 0,
      replies_count: legacy.reply_count || 0,
      quotes_count: legacy.quote_count || 0,
      has_media: hasMedia,
      media_type: mediaType,
      media_urls: mediaUrls,
      urls,
      conversation_id: legacy.conversation_id_str || null,
      in_reply_to_user_id: legacy.in_reply_to_user_id_str || null,
      is_thread_start: legacy.conversation_id_str === tweetId,
    };
  } catch (err) {
    console.warn('[XBA] Failed to transform tweet:', err);
    return null;
  }
}

/**
 * Native X Article metadata. GraphQL nests it as
 * `tweet.article.article_results.result` with `title`, `preview_text`, and a
 * cover image; older captures had the result directly under `tweet.article`.
 */
function extractArticle(tweet) {
  const result = tweet.article?.article_results?.result || tweet.article;
  if (!result || typeof result !== 'object') return null;

  const title = result.title;
  if (!title || typeof title !== 'string') return null;

  const cover = result.cover_media?.media_info || result.cover_media_results?.result?.media_info;
  const image = cover?.original_img_url;

  return {
    title,
    ...(typeof result.preview_text === 'string' && result.preview_text && { description: result.preview_text }),
    ...(typeof image === 'string' && image && { image }),
    url: null, // applies to the tweet's /i/article/ URL entity, matched by shape
  };
}

/**
 * External link-preview card. `binding_values` is a key/value list; `title`,
 * `description` and the image variants are the useful keys. `card.legacy.url`
 * is the t.co the card belongs to, used to match it to its URL entity.
 */
function extractCard(tweet) {
  const cardLegacy = tweet.card?.legacy;
  const bindings = cardLegacy?.binding_values;
  if (!Array.isArray(bindings)) return null;

  const values = {};
  for (const b of bindings) {
    if (b?.key && b?.value) values[b.key] = b.value;
  }

  const title = values.title?.string_value;
  if (!title) return null;

  const image =
    values.thumbnail_image_original?.image_value?.url ||
    values.photo_image_full_size_original?.image_value?.url ||
    values.summary_photo_image_original?.image_value?.url;

  return {
    title,
    ...(values.description?.string_value && { description: values.description.string_value }),
    ...(image && { image }),
    url: cardLegacy.url || values.card_url?.string_value || null,
  };
}
