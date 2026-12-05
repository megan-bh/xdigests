/**
 * Fixtures mirroring X's internal GraphQL `Bookmarks` response.
 *
 * This is an undocumented, unversioned API that X reshapes without notice — it
 * is the single most breakage-prone surface in the extension. Two variants are
 * modelled deliberately:
 *
 *  - `legacyShape`: identity under `core.user_results.result.legacy`
 *  - `coreShape`:   identity under `core.user_results.result.core`, which X
 *                   migrated to during 2026
 *
 * The transformer must handle both, because a response can carry either (or,
 * during a rollout, a mix) and dropping one means importing nothing while
 * reporting success.
 */

interface TweetOpts {
  id: string;
  screenName: string;
  name: string;
  text: string;
  /** Places identity in core.core instead of legacy — X's 2026 shape. */
  useCoreShape?: boolean;
  /** Omits the user legacy object entirely, as a full migration would. */
  dropUserLegacy?: boolean;
  noteTweetText?: string;
  withMedia?: boolean;
  withUrls?: boolean;
  /** Replaces the url entities entirely (wins over withUrls). */
  urlEntities?: unknown[];
  /** Raw `article` object as GraphQL nests it on the tweet result. */
  article?: unknown;
  /** Raw `card` object as GraphQL nests it on the tweet result. */
  card?: unknown;
  conversationId?: string;
  typename?: string;
}

export function makeTweetEntry(opts: TweetOpts) {
  const {
    id,
    screenName,
    name,
    text,
    useCoreShape = false,
    dropUserLegacy = false,
    noteTweetText,
    withMedia = false,
    withUrls = false,
    urlEntities,
    article,
    card,
    conversationId,
    typename = 'Tweet',
  } = opts;

  const userLegacy = dropUserLegacy
    ? undefined
    : {
        screen_name: useCoreShape ? undefined : screenName,
        name: useCoreShape ? undefined : name,
        profile_image_url_https: `https://pbs.twimg.com/profile_images/${id}/pic_normal.jpg`,
      };

  const userCore = useCoreShape || dropUserLegacy
    ? { screen_name: screenName, name }
    : undefined;

  return {
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: typename,
            rest_id: id,
            core: {
              user_results: {
                result: {
                  rest_id: `user-${screenName}`,
                  ...(userCore ? { core: userCore } : {}),
                  ...(userLegacy ? { legacy: userLegacy } : {}),
                  avatar: { image_url: `https://pbs.twimg.com/profile_images/${id}/pic_normal.jpg` },
                },
              },
            },
            ...(noteTweetText
              ? { note_tweet: { note_tweet_results: { result: { text: noteTweetText } } } }
              : {}),
            ...(article ? { article } : {}),
            ...(card ? { card } : {}),
            legacy: {
              id_str: id,
              user_id_str: `user-${screenName}`,
              full_text: text,
              created_at: 'Mon Jan 05 12:30:00 +0000 2026',
              favorite_count: 42,
              retweet_count: 7,
              reply_count: 3,
              quote_count: 1,
              conversation_id_str: conversationId ?? id,
              in_reply_to_user_id_str: null,
              ...(withMedia
                ? {
                    extended_entities: {
                      media: [
                        {
                          type: 'photo',
                          media_url_https: 'https://pbs.twimg.com/media/Abc123.jpg',
                          url: 'https://t.co/shortened',
                        },
                      ],
                    },
                  }
                : {}),
              entities: {
                ...(urlEntities
                  ? { urls: urlEntities }
                  : withUrls
                  ? {
                      urls: [
                        {
                          url: 'https://t.co/aBcD1234',
                          expanded_url: 'https://example.com/article',
                          display_url: 'example.com/article',
                          title: 'An article title',
                          description: 'A meta description.',
                        },
                      ],
                    }
                  : { urls: [] }),
              },
            },
          },
        },
      },
    },
  };
}

export function makeCursorEntry(value: string, type: 'Bottom' | 'Top' = 'Bottom') {
  return {
    entryId: `cursor-${type.toLowerCase()}-${value}`,
    content: { cursorType: type, value },
  };
}

/** A full response under the `bookmark_timeline_v2` key X currently uses. */
export function makeBookmarksResponse(
  entries: unknown[],
  timelineKey = 'bookmark_timeline_v2'
) {
  return {
    data: {
      [timelineKey]: {
        timeline: {
          instructions: [{ type: 'TimelineAddEntries', entries }],
        },
      },
    },
  };
}

/** Two tweets plus a bottom cursor — the ordinary page. */
export const legacyShapeResponse = makeBookmarksResponse([
  makeTweetEntry({ id: '1001', screenName: 'alice', name: 'Alice', text: 'First bookmark about Rust' }),
  makeTweetEntry({ id: '1002', screenName: 'bob', name: 'Bob', text: 'Second about Postgres', withUrls: true }),
  makeCursorEntry('CURSOR_PAGE_2'),
]);

/** The same page in X's 2026 identity shape. */
export const coreShapeResponse = makeBookmarksResponse([
  makeTweetEntry({ id: '2001', screenName: 'carol', name: 'Carol', text: 'Core shape tweet', useCoreShape: true }),
  makeCursorEntry('CURSOR_PAGE_2'),
]);

/** Identity only in core.core — simulates X finishing the migration. */
export const noUserLegacyResponse = makeBookmarksResponse([
  makeTweetEntry({ id: '3001', screenName: 'dave', name: 'Dave', text: 'No user legacy at all', dropUserLegacy: true }),
]);

/** Final page: no bottom cursor. */
export const lastPageResponse = makeBookmarksResponse([
  makeTweetEntry({ id: '4001', screenName: 'erin', name: 'Erin', text: 'Last one' }),
]);
