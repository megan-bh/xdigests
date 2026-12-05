import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// @ts-expect-error — plain JS extension module, no types
import { extractFromBookmarksResponse } from '../../extension/lib/transformer.js';
// @ts-expect-error — plain JS extension module, no types
import { extractCursor, parseBookmarkRequestUrl, buildBookmarkUrl } from '../../extension/lib/x-graphql.js';
import {
  legacyShapeResponse,
  coreShapeResponse,
  noUserLegacyResponse,
  lastPageResponse,
  makeBookmarksResponse,
  makeTweetEntry,
  makeCursorEntry,
} from '../fixtures/x-graphql-bookmarks';

/**
 * The extension reads X's *internal* GraphQL API — undocumented, unversioned,
 * and reshaped without notice. These tests pin the shapes we know about so a
 * schema change surfaces here rather than as "sync succeeded, imported 0".
 */

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('extractFromBookmarksResponse', () => {
  it('extracts tweets from the legacy identity shape', () => {
    const tweets = extractFromBookmarksResponse(legacyShapeResponse);

    expect(tweets).toHaveLength(2);
    expect(tweets[0]).toMatchObject({
      tweet_id: '1001',
      author_username: 'alice',
      author_name: 'Alice',
      content: 'First bookmark about Rust',
      tweet_url: 'https://x.com/alice/status/1001',
      likes_count: 42,
      retweets_count: 7,
    });
  });

  it('extracts tweets from the 2026 core.core identity shape', () => {
    const tweets = extractFromBookmarksResponse(coreShapeResponse);

    expect(tweets).toHaveLength(1);
    expect(tweets[0].author_username).toBe('carol');
    expect(tweets[0].author_name).toBe('Carol');
  });

  /**
   * The regression this guards: the transformer used to hard-require
   * `user_results.result.legacy`. X is migrating identity out of that object,
   * so the day it disappears every tweet would transform to null — the
   * extension would report a successful sync having imported nothing.
   */
  it('still extracts when user legacy is gone entirely', () => {
    const tweets = extractFromBookmarksResponse(noUserLegacyResponse);

    expect(tweets).toHaveLength(1);
    expect(tweets[0].author_username).toBe('dave');
    expect(tweets[0].tweet_url).toBe('https://x.com/dave/status/3001');
  });

  it('skips cursor entries', () => {
    const tweets = extractFromBookmarksResponse(legacyShapeResponse);
    expect(tweets.every((t: { tweet_id: string }) => !t.tweet_id.startsWith('cursor'))).toBe(true);
  });

  it('skips tombstoned and unavailable tweets', () => {
    const response = makeBookmarksResponse([
      makeTweetEntry({ id: '1', screenName: 'a', name: 'A', text: 'ok' }),
      makeTweetEntry({ id: '2', screenName: 'b', name: 'B', text: 'gone', typename: 'TweetTombstone' }),
      makeTweetEntry({ id: '3', screenName: 'c', name: 'C', text: 'gone', typename: 'TweetUnavailable' }),
    ]);

    const tweets = extractFromBookmarksResponse(response);
    expect(tweets).toHaveLength(1);
    expect(tweets[0].tweet_id).toBe('1');
  });

  it('prefers note_tweet text over the truncated full_text', () => {
    const long = 'A long-form post '.repeat(50);
    const response = makeBookmarksResponse([
      makeTweetEntry({
        id: '5001',
        screenName: 'alice',
        name: 'Alice',
        text: 'truncated version…',
        noteTweetText: long,
      }),
    ]);

    expect(extractFromBookmarksResponse(response)[0].content).toBe(long);
  });

  it('extracts media and urls', () => {
    const response = makeBookmarksResponse([
      makeTweetEntry({ id: '6001', screenName: 'a', name: 'A', text: 'x', withMedia: true, withUrls: true }),
    ]);

    const [tweet] = extractFromBookmarksResponse(response);
    expect(tweet.has_media).toBe(true);
    expect(tweet.media_type).toBe('photo');
    expect(tweet.media_urls[0].url).toContain('pbs.twimg.com');
    expect(tweet.urls[0].expanded_url).toBe('https://example.com/article');
  });

  /**
   * The regression this guards: legacy URL entities never carry a title, so an
   * X Article bookmark's only text was "https://t.co/x" — the classifier saw
   * "(no text)" and filed 500+ of them under "Other". The article's real
   * subject lives in `article.article_results.result` and must be folded into
   * the matching URL entity.
   */
  it('folds the native X Article title into its /i/article/ url entity', () => {
    const response = makeBookmarksResponse([
      makeTweetEntry({
        id: '8001', screenName: 'amasad', name: 'Amjad', text: 'https://t.co/aivc7B4A7Z',
        urlEntities: [{
          url: 'https://t.co/aivc7B4A7Z',
          expanded_url: 'http://x.com/i/article/2077616768491585536',
          display_url: 'x.com/i/article/2077…',
        }],
        article: {
          article_results: {
            result: {
              title: 'Why Agents Need Their Own Browser',
              preview_text: 'The next platform shift is agentic…',
              cover_media: { media_info: { original_img_url: 'https://pbs.twimg.com/media/cover.jpg' } },
            },
          },
        },
      }),
    ]);

    const [tweet] = extractFromBookmarksResponse(response);
    expect(tweet.urls[0]).toMatchObject({
      url: 'https://t.co/aivc7B4A7Z',
      title: 'Why Agents Need Their Own Browser',
      description: 'The next platform shift is agentic…',
      image: 'https://pbs.twimg.com/media/cover.jpg',
    });
  });

  it('folds card binding_values into an untitled external url entity', () => {
    const response = makeBookmarksResponse([
      makeTweetEntry({
        id: '8002', screenName: 'b', name: 'B', text: 'great read https://t.co/ext1',
        urlEntities: [{
          url: 'https://t.co/ext1',
          expanded_url: 'https://blog.example.com/post',
          display_url: 'blog.example.com/post',
        }],
        card: {
          legacy: {
            url: 'https://t.co/ext1',
            binding_values: [
              { key: 'title', value: { string_value: 'A Great Blog Post' } },
              { key: 'description', value: { string_value: 'Meta description here.' } },
              { key: 'thumbnail_image_original', value: { image_value: { url: 'https://pbs.twimg.com/card.jpg' } } },
            ],
          },
        },
      }),
    ]);

    const [tweet] = extractFromBookmarksResponse(response);
    expect(tweet.urls[0]).toMatchObject({
      title: 'A Great Blog Post',
      description: 'Meta description here.',
      image: 'https://pbs.twimg.com/card.jpg',
    });
  });

  it('keeps a title already present on the url entity over card metadata', () => {
    const response = makeBookmarksResponse([
      makeTweetEntry({
        id: '8003', screenName: 'c', name: 'C', text: 'x https://t.co/abc', withUrls: true,
        card: {
          legacy: {
            url: 'https://t.co/aBcD1234',
            binding_values: [{ key: 'title', value: { string_value: 'Card title' } }],
          },
        },
      }),
    ]);

    const [tweet] = extractFromBookmarksResponse(response);
    expect(tweet.urls[0].title).toBe('An article title');
  });

  it('leaves url entities bare when the tweet has neither article nor card', () => {
    const response = makeBookmarksResponse([
      makeTweetEntry({
        id: '8004', screenName: 'd', name: 'D', text: 'x https://t.co/n1',
        urlEntities: [{
          url: 'https://t.co/n1',
          expanded_url: 'https://example.org/x',
          display_url: 'example.org/x',
        }],
      }),
    ]);

    const [tweet] = extractFromBookmarksResponse(response);
    expect(tweet.urls[0].title).toBeUndefined();
    expect(tweet.urls[0].image).toBeUndefined();
  });

  it('marks thread starts only when conversation_id equals the tweet id', () => {
    const response = makeBookmarksResponse([
      makeTweetEntry({ id: '7001', screenName: 'a', name: 'A', text: 'start' }),
      makeTweetEntry({ id: '7002', screenName: 'a', name: 'A', text: 'reply', conversationId: '7001' }),
    ]);

    const tweets = extractFromBookmarksResponse(response);
    expect(tweets[0].is_thread_start).toBe(true);
    expect(tweets[1].is_thread_start).toBe(false);
  });

  it('finds the timeline under alternative key names', () => {
    for (const key of ['bookmark_timeline', 'bookmarkTimeline_v2', 'bookmarkTimeline']) {
      const response = makeBookmarksResponse(
        [makeTweetEntry({ id: '1', screenName: 'a', name: 'A', text: 'x' })],
        key
      );
      expect(extractFromBookmarksResponse(response)).toHaveLength(1);
    }
  });

  it('returns an empty array rather than throwing on junk', () => {
    expect(extractFromBookmarksResponse(null)).toEqual([]);
    expect(extractFromBookmarksResponse({})).toEqual([]);
    expect(extractFromBookmarksResponse({ data: {} })).toEqual([]);
    expect(extractFromBookmarksResponse({ data: { errors: [{ message: 'Rate limited' }] } })).toEqual([]);
  });

  it('parses X\'s date format into ISO', () => {
    const [tweet] = extractFromBookmarksResponse(legacyShapeResponse);
    expect(tweet.tweet_created_at).toBe(new Date('Mon Jan 05 12:30:00 +0000 2026').toISOString());
  });
});

describe('extractCursor', () => {
  it('finds the bottom cursor', () => {
    expect(extractCursor(legacyShapeResponse)).toBe('CURSOR_PAGE_2');
  });

  /** No cursor is the stop signal for pagination — a false positive loops forever. */
  it('returns null on the last page', () => {
    expect(extractCursor(lastPageResponse)).toBeNull();
  });

  it('ignores the top cursor', () => {
    const response = makeBookmarksResponse([
      makeCursorEntry('TOP_CURSOR', 'Top'),
      makeTweetEntry({ id: '1', screenName: 'a', name: 'A', text: 'x' }),
    ]);
    expect(extractCursor(response)).toBeNull();
  });

  it('finds a cursor whose entryId does not use the expected prefix', () => {
    const response = makeBookmarksResponse([
      { entryId: 'some-other-id', content: { cursorType: 'Bottom', value: 'ODD_CURSOR' } },
    ]);
    expect(extractCursor(response)).toBe('ODD_CURSOR');
  });

  it('returns null rather than throwing on junk', () => {
    expect(extractCursor(null)).toBeNull();
    expect(extractCursor({})).toBeNull();
    expect(extractCursor({ data: {} })).toBeNull();
  });
});

describe('parseBookmarkRequestUrl', () => {
  const url =
    'https://x.com/i/api/graphql/AbCdEfGh123/Bookmarks' +
    '?variables=%7B%22count%22%3A20%2C%22includePromotedContent%22%3Afalse%7D' +
    '&features=%7B%22responsive_web_graphql_timeline_navigation_enabled%22%3Atrue%7D';

  it('extracts the queryId, variables, features and base url', () => {
    const parsed = parseBookmarkRequestUrl(url);

    expect(parsed.queryId).toBe('AbCdEfGh123');
    expect(parsed.variables).toMatchObject({ count: 20, includePromotedContent: false });
    expect(parsed.features).toMatchObject({ responsive_web_graphql_timeline_navigation_enabled: true });
    expect(parsed.baseUrl).toBe('https://x.com/i/api/graphql/AbCdEfGh123/Bookmarks');
  });

  it('survives a URL with no query string', () => {
    const parsed = parseBookmarkRequestUrl('https://x.com/i/api/graphql/XyZ/Bookmarks');
    expect(parsed.queryId).toBe('XyZ');
    expect(parsed.variables).toEqual({});
  });
});

describe('buildBookmarkUrl', () => {
  it('round-trips through parseBookmarkRequestUrl with the cursor applied', () => {
    const features = { some_feature: true };
    const built = buildBookmarkUrl(
      'https://x.com/i/api/graphql/AbC/Bookmarks',
      features,
      'CURSOR_XYZ',
      20
    );

    const parsed = parseBookmarkRequestUrl(built);
    expect(parsed.variables).toMatchObject({ cursor: 'CURSOR_XYZ', count: 20 });
    expect(parsed.features).toEqual(features);
    // Features must be echoed back verbatim: X rejects requests whose feature
    // flags do not match what its client sent.
    expect(parsed.baseUrl).toBe('https://x.com/i/api/graphql/AbC/Bookmarks');
  });
});
