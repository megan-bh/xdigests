import type { XBookmarksResponse, XTweet, XUser } from '@/types';

/**
 * Generator for a large, paginated bookmarks set.
 *
 * 850 items is deliberate: it sits just past X's observed ~800-bookmark
 * pagination ceiling, so anything consuming this set exercises the wall —
 * `depthLimitHit`, the Deep Import upsell, and the resume-token path.
 *
 * A generator rather than a checked-in 850-object JSON blob: the file would be
 * ~1 MB of noise, and every consumer wants a different slice of it anyway.
 * Output is fully deterministic — same index always yields the same tweet.
 */

export const LARGE_SET_TOTAL = 850;

/** Cursor format shared by the unit fakes and the e2e mock server. */
export const CURSOR_PREFIX = 'cur-';

export function cursorFor(offset: number): string {
  return `${CURSOR_PREFIX}${offset}`;
}

export function offsetFromCursor(token: string | undefined | null): number {
  if (!token) return 0;
  const n = Number(token.slice(CURSOR_PREFIX.length));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export const LARGE_SET_USERS: XUser[] = [
  {
    id: '2001',
    username: 'bulk_author_a',
    name: 'Bulk Author A',
    profile_image_url: 'https://pbs.twimg.com/profile_images/2001/avatar_normal.jpg',
  },
  {
    id: '2002',
    username: 'bulk_author_b',
    name: 'Bulk Author B',
    profile_image_url: 'https://pbs.twimg.com/profile_images/2002/avatar_normal.jpg',
  },
];

/**
 * Newest-first, matching X's ordering: index 0 is the most recently bookmarked.
 * IDs are zero-padded so lexical and numeric ordering agree, which makes test
 * failures readable.
 */
export function buildLargeTweet(index: number): XTweet {
  const author = LARGE_SET_USERS[index % LARGE_SET_USERS.length];
  const id = `29${String(index).padStart(16, '0')}`;
  // Newest first: index 0 is the most recent timestamp.
  const created = new Date(Date.UTC(2026, 0, 1) + (LARGE_SET_TOTAL - index) * 3_600_000);

  return {
    id,
    text: `Bulk bookmark #${index} — generated for pagination and depth-limit coverage.`,
    author_id: author.id,
    created_at: created.toISOString(),
    conversation_id: id,
    public_metrics: {
      like_count: index * 3,
      retweet_count: index,
      reply_count: index % 7,
      quote_count: index % 5,
    },
  };
}

export function buildLargeSet(total: number = LARGE_SET_TOTAL): XTweet[] {
  return Array.from({ length: total }, (_, i) => buildLargeTweet(i));
}

/**
 * One page of the large set, shaped exactly like an X API v2 response.
 * `next_token` is omitted (not null) once the set is exhausted — the client
 * treats "absent" as the end of pagination.
 */
export function buildLargePage(options: {
  offset?: number;
  limit?: number;
  total?: number;
} = {}): XBookmarksResponse {
  const total = options.total ?? LARGE_SET_TOTAL;
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, options.limit ?? 50);

  const end = Math.min(offset + limit, total);
  const data: XTweet[] = [];
  for (let i = offset; i < end; i++) data.push(buildLargeTweet(i));
  const nextOffset = offset + data.length;

  const meta: NonNullable<XBookmarksResponse['meta']> = { result_count: data.length };
  if (nextOffset < total) meta.next_token = cursorFor(nextOffset);

  return {
    data,
    includes: { users: LARGE_SET_USERS },
    meta,
  };
}
