import { describe, it, expect } from 'vitest';
import { transformBookmarksResponse } from '@/lib/x-api/transform';
import type { XBookmarksResponse, XTweet } from '@/types';

/**
 * Unit coverage for the canonical transform.
 *
 * The parity contract against the extension's payload lives in
 * transform-parity.test.ts; this file pins the individual resolution rules
 * (long posts, media, article covers, thread detection) in isolation.
 */

const AUTHOR = {
  id: 'a1',
  username: 'syncsmith',
  name: 'Sync Smith',
  profile_image_url: 'https://pbs.twimg.com/profile_images/a1/avatar_normal.jpg',
};

function respond(partial: Partial<XTweet>, extra: Partial<XBookmarksResponse> = {}): XBookmarksResponse {
  return {
    data: [
      {
        id: 't1',
        text: 'default text',
        author_id: 'a1',
        ...partial,
      } as XTweet,
    ],
    includes: { users: [AUTHOR], ...(extra.includes ?? {}) },
    ...extra,
  };
}

describe('transformBookmarksResponse — long posts', () => {
  it('prefers note_tweet.text over the truncated text field', () => {
    const full =
      'The full body of a long post that runs well past the 280-character truncation point, ' +
      'which is exactly why note_tweet exists and exactly why the AI layer must never see the stub.';

    const [record] = transformBookmarksResponse(
      respond({
        text: 'The full body of a long post that runs well past the 280-char… https://t.co/xyz',
        note_tweet: { text: full },
      })
    );

    expect(record.content).toBe(full);
    expect(record.content).not.toContain('…');
  });

  it('falls back to text when note_tweet is absent', () => {
    const [record] = transformBookmarksResponse(respond({ text: 'A short post.' }));
    expect(record.content).toBe('A short post.');
  });

  it('falls back to text when note_tweet.text is empty', () => {
    const [record] = transformBookmarksResponse(
      respond({ text: 'A short post.', note_tweet: { text: '' } })
    );
    expect(record.content).toBe('A short post.');
  });

  it('prefers note_tweet entity URLs over the truncated entity set', () => {
    const [record] = transformBookmarksResponse(
      respond({
        entities: {
          urls: [
            { url: 'https://t.co/aaa', expanded_url: 'https://example.com/truncated', display_url: 'example.com/truncated' },
          ],
        },
        note_tweet: {
          text: 'full body',
          entities: {
            urls: [
              { url: 'https://t.co/aaa', expanded_url: 'https://example.com/one', display_url: 'example.com/one' },
              { url: 'https://t.co/bbb', expanded_url: 'https://example.com/two', display_url: 'example.com/two' },
            ],
          },
        },
      })
    );

    // The second URL only exists past the truncation point — losing it is the bug.
    expect(record.urls).toHaveLength(2);
    expect(record.urls?.map((u) => u.expanded_url)).toEqual([
      'https://example.com/one',
      'https://example.com/two',
    ]);
  });

  it('uses the truncated entity set when note_tweet carries no entities', () => {
    const [record] = transformBookmarksResponse(
      respond({
        entities: {
          urls: [{ url: 'https://t.co/aaa', expanded_url: 'https://example.com/only', display_url: 'example.com/only' }],
        },
        note_tweet: { text: 'full body without entities' },
      })
    );

    expect(record.urls).toHaveLength(1);
    expect(record.urls?.[0].expanded_url).toBe('https://example.com/only');
  });

  it('prefers unwound_url over expanded_url so shorteners resolve to the real target', () => {
    const [record] = transformBookmarksResponse(
      respond({
        entities: {
          urls: [
            {
              url: 'https://t.co/aaa',
              expanded_url: 'https://bit.ly/short',
              unwound_url: 'https://real.example.com/article',
              display_url: 'bit.ly/short',
            },
          ],
        },
      })
    );

    expect(record.urls?.[0].expanded_url).toBe('https://real.example.com/article');
  });

  it('returns null urls when the tweet has no entities at all', () => {
    const [record] = transformBookmarksResponse(respond({}));
    expect(record.urls).toBeNull();
  });

  it('omits optional card fields rather than emitting undefined keys', () => {
    const [record] = transformBookmarksResponse(
      respond({
        entities: {
          urls: [{ url: 'https://t.co/aaa', expanded_url: 'https://example.com/x', display_url: 'example.com/x' }],
        },
      })
    );

    expect(Object.keys(record.urls![0]).sort()).toEqual(['display_url', 'expanded_url', 'url']);
  });
});

describe('transformBookmarksResponse — media', () => {
  it('resolves media from includes.media by key', () => {
    const [record] = transformBookmarksResponse(
      respond(
        { attachments: { media_keys: ['m1', 'm2'] } },
        {
          includes: {
            users: [AUTHOR],
            media: [
              { media_key: 'm1', type: 'photo', url: 'https://pbs.twimg.com/media/one.jpg' },
              {
                media_key: 'm2',
                type: 'video',
                preview_image_url: 'https://pbs.twimg.com/thumb/two.jpg',
              },
            ],
          },
        }
      )
    );

    expect(record.has_media).toBe(true);
    expect(record.media_type).toBe('photo'); // first attachment wins
    expect(record.media_urls).toEqual([
      { type: 'photo', url: 'https://pbs.twimg.com/media/one.jpg', preview_url: undefined },
      {
        type: 'video',
        url: 'https://pbs.twimg.com/thumb/two.jpg',
        preview_url: 'https://pbs.twimg.com/thumb/two.jpg',
      },
    ]);
  });

  it('falls back to preview_image_url when a media item has no url (video)', () => {
    const [record] = transformBookmarksResponse(
      respond(
        { attachments: { media_keys: ['m1'] } },
        {
          includes: {
            users: [AUTHOR],
            media: [{ media_key: 'm1', type: 'video', preview_image_url: 'https://pbs.twimg.com/thumb.jpg' }],
          },
        }
      )
    );

    expect(record.media_type).toBe('video');
    expect(record.media_urls?.[0].url).toBe('https://pbs.twimg.com/thumb.jpg');
  });

  it('treats media keys with no matching include as no media', () => {
    const [record] = transformBookmarksResponse(
      respond({ attachments: { media_keys: ['missing-key'] } })
    );

    expect(record.has_media).toBe(false);
    expect(record.media_type).toBeNull();
    expect(record.media_urls).toBeNull();
  });

  it('reports no media when there are no attachments', () => {
    const [record] = transformBookmarksResponse(respond({}));
    expect(record.has_media).toBe(false);
    expect(record.media_type).toBeNull();
    expect(record.media_urls).toBeNull();
  });
});

describe('transformBookmarksResponse — article covers', () => {
  const articleTweet = (coverKey: string | undefined) =>
    respond(
      {
        article: {
          title: 'How the sync engine bills',
          preview_text: 'Per post returned, not per request.',
          ...(coverKey ? { cover_media: coverKey } : {}),
        },
        entities: {
          urls: [
            {
              url: 'https://t.co/art',
              expanded_url: 'https://x.com/syncsmith/article/12345',
              display_url: 'x.com/syncsmith/arti…',
            },
          ],
        },
      },
      {
        includes: {
          users: [AUTHOR],
          media: [{ media_key: 'cover-1', type: 'photo', url: 'https://pbs.twimg.com/article/cover.jpg' }],
        },
      }
    );

  it('resolves the article cover from includes.media and enriches the article URL', () => {
    const [record] = transformBookmarksResponse(articleTweet('cover-1'));

    expect(record.urls?.[0]).toEqual({
      url: 'https://t.co/art',
      expanded_url: 'https://x.com/syncsmith/article/12345',
      display_url: 'x.com/syncsmith/arti…',
      title: 'How the sync engine bills',
      description: 'Per post returned, not per request.',
      image: 'https://pbs.twimg.com/article/cover.jpg',
    });
    // The cover lives in includes.media, not in attachments — it is not "media".
    expect(record.has_media).toBe(false);
  });

  it('still enriches title/description when the cover key resolves to nothing', () => {
    const [record] = transformBookmarksResponse(articleTweet('no-such-key'));

    expect(record.urls?.[0]).toEqual({
      url: 'https://t.co/art',
      expanded_url: 'https://x.com/syncsmith/article/12345',
      display_url: 'x.com/syncsmith/arti…',
      title: 'How the sync engine bills',
      description: 'Per post returned, not per request.',
    });
  });

  it('does not apply article metadata to non-article URLs on the same post', () => {
    const response = articleTweet('cover-1');
    response.data![0].entities!.urls!.push({
      url: 'https://t.co/other',
      expanded_url: 'https://elsewhere.example.com/post',
      display_url: 'elsewhere.example.com/post',
    });

    const [record] = transformBookmarksResponse(response);

    expect(record.urls?.[1]).toEqual({
      url: 'https://t.co/other',
      expanded_url: 'https://elsewhere.example.com/post',
      display_url: 'elsewhere.example.com/post',
    });
  });
});

describe('transformBookmarksResponse — author resolution', () => {
  it("falls back to 'unknown' when the author is missing from includes.users", () => {
    const [record] = transformBookmarksResponse({
      data: [{ id: 't1', text: 'orphan', author_id: 'ghost' }],
      includes: { users: [] },
    });

    expect(record.author_username).toBe('unknown');
    expect(record.author_name).toBeNull();
    expect(record.author_avatar_url).toBeNull();
    // author_id is still preserved — it came from the tweet, not the include.
    expect(record.author_id).toBe('ghost');
  });

  /**
   * The username fallback must be the same in the column and in the URL built
   * from it. They used to disagree ('unknown' vs 'x'), so re-importing one
   * tweet through the two importers flipped the stored tweet_url depending on
   * which ran last. The extension's transformer uses 'unknown' as well.
   */
  it("builds the tweet_url with the same 'unknown' fallback as author_username", () => {
    const [record] = transformBookmarksResponse({
      data: [{ id: 't9', text: 'orphan', author_id: 'ghost' }],
    });

    expect(record.author_username).toBe('unknown');
    expect(record.tweet_url).toBe('https://x.com/unknown/status/t9');
  });

  it('resolves each tweet against its own author', () => {
    const records = transformBookmarksResponse({
      data: [
        { id: 't1', text: 'one', author_id: 'a1' },
        { id: 't2', text: 'two', author_id: 'a2' },
        { id: 't3', text: 'three', author_id: 'a1' },
      ],
      includes: {
        users: [AUTHOR, { id: 'a2', username: 'media_maven', name: 'Media Maven' }],
      },
    });

    expect(records.map((r) => r.author_username)).toEqual(['syncsmith', 'media_maven', 'syncsmith']);
    expect(records[1].author_avatar_url).toBeNull();
  });
});

describe('transformBookmarksResponse — thread detection', () => {
  it('marks is_thread_start true when conversation_id equals the tweet id', () => {
    const [record] = transformBookmarksResponse(respond({ id: 't1', conversation_id: 't1' }));
    expect(record.is_thread_start).toBe(true);
  });

  it('marks is_thread_start false for a reply inside someone else\'s thread', () => {
    const [record] = transformBookmarksResponse(
      respond({ id: 't2', conversation_id: 't1', in_reply_to_user_id: 'a9' })
    );

    expect(record.is_thread_start).toBe(false);
    expect(record.conversation_id).toBe('t1');
    expect(record.in_reply_to_user_id).toBe('a9');
  });

  it('marks is_thread_start false when conversation_id is absent entirely', () => {
    const [record] = transformBookmarksResponse(respond({ id: 't3' }));
    expect(record.is_thread_start).toBe(false);
    expect(record.conversation_id).toBeNull();
  });
});

describe('transformBookmarksResponse — defaults and edges', () => {
  it('returns an empty array for a response with no data', () => {
    expect(transformBookmarksResponse({})).toEqual([]);
    expect(transformBookmarksResponse({ data: undefined })).toEqual([]);
    expect(transformBookmarksResponse({ data: [] })).toEqual([]);
  });

  it('zeroes missing public metrics rather than emitting undefined', () => {
    const [record] = transformBookmarksResponse(respond({}));

    expect(record.likes_count).toBe(0);
    expect(record.retweets_count).toBe(0);
    expect(record.replies_count).toBe(0);
    expect(record.quotes_count).toBe(0);
  });

  it('nulls a missing created_at', () => {
    const [record] = transformBookmarksResponse(respond({}));
    expect(record.tweet_created_at).toBeNull();
  });

  it('never emits user_id — the RPC supplies it from the session', () => {
    const [record] = transformBookmarksResponse(respond({}), 'user-123');
    expect('user_id' in record).toBe(false);
  });

  it('does not assign bookmarked_at — the sync engine stamps it at write time', () => {
    const [record] = transformBookmarksResponse(respond({}));
    expect(record.bookmarked_at).toBeUndefined();
  });
});
