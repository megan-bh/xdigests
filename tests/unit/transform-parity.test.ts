import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { transformBookmarksResponse } from '@/lib/x-api/transform';
import apiFixture from '../fixtures/x-api-bookmarks.json';
import extensionFixture from '../fixtures/extension-ingest.json';
import type { XBookmarksResponse } from '@/types';

/**
 * THE contract test.
 *
 * Two importers, one row. The X API sync runs its response through
 * `transformBookmarksResponse`; the browser extension posts a payload that the
 * ingest route validates with Zod. Both hand the result to the same
 * `upsert_bookmarks` RPC, so if the two shapes ever drift, the same tweet lands
 * as two different rows depending on which pipe delivered it — different
 * content (truncated vs. full), different urls, different media.
 *
 * Both fixtures describe the same three tweets. This file asserts they collapse
 * to byte-identical records, `bookmarked_at` excluded (the sync engine
 * synthesizes it from array order at write time; the extension reads it from
 * the DOM).
 */

/** Vitest runs from the repo root (see vitest.config.ts). */
const ROUTE_PATH = resolve(process.cwd(), 'src/app/api/extension/ingest/route.ts');

/**
 * A local copy of the ingest route's `bookmarkSchema`.
 *
 * The route does not export it (Next.js route modules may only export HTTP
 * handlers and a small set of config keys), so it is duplicated here. The
 * "schema has not drifted" test below re-reads the route source and compares
 * field lists, so a field added or removed there fails this file rather than
 * silently escaping coverage.
 */
const bookmarkSchema = z.object({
  tweet_id: z.string().min(1),
  author_id: z.string().min(1),
  author_username: z.string().default(''),
  author_name: z.string().nullable(),
  author_avatar_url: z.string().nullable(),
  content: z.string(),
  tweet_url: z.string().min(1),
  tweet_created_at: z.string().nullable(),
  likes_count: z.number().int().min(0).default(0),
  retweets_count: z.number().int().min(0).default(0),
  replies_count: z.number().int().min(0).default(0),
  quotes_count: z.number().int().min(0).default(0),
  has_media: z.boolean().default(false),
  media_type: z.string().nullable().default(null),
  media_urls: z
    .array(
      z.object({
        type: z.string(),
        url: z.string(),
        preview_url: z.string().optional(),
      })
    )
    .nullable()
    .default(null),
  urls: z
    .array(
      z.object({
        url: z.string(),
        expanded_url: z.string(),
        display_url: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        image: z.string().optional(),
      })
    )
    .nullable()
    .default(null),
  conversation_id: z.string().nullable().default(null),
  in_reply_to_user_id: z.string().nullable().default(null),
  is_thread_start: z.boolean().default(false),
  bookmarked_at: z.string().optional(),
});

/**
 * Drops keys whose value is `undefined` (the transform emits
 * `preview_url: undefined` where Zod simply omits the key) so the two sides can
 * be compared with strict key-set equality.
 */
function normalize(record: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(record));
  delete clone.bookmarked_at;
  return clone;
}

const apiRecords = transformBookmarksResponse(apiFixture as unknown as XBookmarksResponse);
const extensionRecords = extensionFixture.bookmarks.map((b) => bookmarkSchema.parse(b));

describe('importer parity — X API sync vs. browser extension', () => {
  it('both fixtures describe the same three tweets', () => {
    expect(apiRecords).toHaveLength(3);
    expect(extensionRecords).toHaveLength(3);
    expect(apiRecords.map((r) => r.tweet_id)).toEqual(extensionRecords.map((r) => r.tweet_id));
  });

  it.each([0, 1, 2])('produces an identical record for tweet %i', (i) => {
    const fromApi = normalize(apiRecords[i]);
    const fromExtension = normalize(extensionRecords[i] as unknown as Record<string, unknown>);

    // Field-for-field: same keys, same values, no extras on either side.
    expect(Object.keys(fromExtension).sort()).toEqual(Object.keys(fromApi).sort());
    expect(fromExtension).toEqual(fromApi);
  });

  it('agrees on the long post — full note_tweet body, both card URLs', () => {
    const [fromApi] = apiRecords;
    const [fromExtension] = extensionRecords;

    expect(fromApi.content).toBe(fromExtension.content);
    expect(fromApi.content.length).toBeGreaterThan(280);
    expect(fromApi.urls).toHaveLength(2);
    expect(fromApi.urls).toEqual(fromExtension.urls);
  });

  it('agrees on the media post — same type, same ordered urls', () => {
    const fromApi = apiRecords[1];
    const fromExtension = extensionRecords[1];

    expect(fromApi.has_media).toBe(true);
    expect(fromApi.media_type).toBe(fromExtension.media_type);
    expect(normalize(fromApi).media_urls).toEqual(normalize(fromExtension as unknown as Record<string, unknown>).media_urls);
  });

  it('agrees on the reply — unwound URL, thread flags', () => {
    const fromApi = apiRecords[2];
    const fromExtension = extensionRecords[2];

    expect(fromApi.urls?.[0].expanded_url).toBe('https://benchmarks.example.com/x-api-costs');
    expect(fromApi.urls?.[0].expanded_url).toBe(fromExtension.urls?.[0].expanded_url);
    expect(fromApi.is_thread_start).toBe(false);
    expect(fromApi.is_thread_start).toBe(fromExtension.is_thread_start);
    expect(fromApi.in_reply_to_user_id).toBe(fromExtension.in_reply_to_user_id);
  });

  it('neither importer emits user_id — the RPC supplies it server-side', () => {
    for (const record of [...apiRecords, ...extensionRecords]) {
      expect('user_id' in record).toBe(false);
    }
  });
});

describe('bookmarkSchema drift guard', () => {
  /**
   * Extracts the top-level keys of the `bookmarkSchema` object literal straight
   * from the route source. String literals are stripped first so a brace inside
   * a string cannot skew the depth count.
   */
  function routeSchemaFields(): string[] {
    const source = readFileSync(ROUTE_PATH, 'utf8');
    const declIndex = source.indexOf('const bookmarkSchema = z.object(');
    expect(declIndex, 'bookmarkSchema declaration not found in the ingest route').toBeGreaterThan(-1);

    const open = source.indexOf('{', declIndex);
    let depth = 0;
    let close = -1;
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    expect(close, 'bookmarkSchema object literal is unbalanced').toBeGreaterThan(open);

    const body = source
      .slice(open + 1, close)
      .replace(/'(?:[^'\\]|\\.)*'/g, "''")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, '``')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');

    const keys: string[] = [];
    let nested = 0;
    let tokenStart = -1;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch === '{' || ch === '(' || ch === '[') {
        nested++;
        tokenStart = -1;
      } else if (ch === '}' || ch === ')' || ch === ']') {
        nested--;
        tokenStart = -1;
      } else if (nested === 0) {
        if (/[A-Za-z0-9_$]/.test(ch)) {
          if (tokenStart === -1) tokenStart = i;
        } else if (ch === ':' && tokenStart !== -1) {
          keys.push(body.slice(tokenStart, i));
          tokenStart = -1;
        } else {
          tokenStart = -1;
        }
      }
    }
    return keys;
  }

  it('the local copy of bookmarkSchema matches the route field-for-field', () => {
    const fromRoute = routeSchemaFields().sort();
    const local = Object.keys(bookmarkSchema.shape).sort();

    expect(fromRoute.length).toBeGreaterThan(0);
    expect(local).toEqual(fromRoute);
  });

  it('covers every field the canonical transform emits', () => {
    const schemaFields = new Set(Object.keys(bookmarkSchema.shape));
    for (const field of Object.keys(apiRecords[0])) {
      expect(schemaFields.has(field), `bookmarkSchema is missing "${field}"`).toBe(true);
    }
  });

  it('rejects a payload missing a required field', () => {
    const withoutId: Record<string, unknown> = { ...extensionFixture.bookmarks[0] };
    delete withoutId.tweet_id;
    expect(bookmarkSchema.safeParse(withoutId).success).toBe(false);
  });

  it('rejects an empty tweet_id — a blank primary key would collide on upsert', () => {
    expect(
      bookmarkSchema.safeParse({ ...extensionFixture.bookmarks[0], tweet_id: '' }).success
    ).toBe(false);
  });

  it('applies the same defaults the transform hard-codes', () => {
    const minimal = bookmarkSchema.parse({
      tweet_id: 't1',
      author_id: 'a1',
      author_name: null,
      author_avatar_url: null,
      content: 'hi',
      tweet_url: 'https://x.com/x/status/t1',
      tweet_created_at: null,
    });

    expect(minimal).toMatchObject({
      author_username: '',
      likes_count: 0,
      retweets_count: 0,
      replies_count: 0,
      quotes_count: 0,
      has_media: false,
      media_type: null,
      media_urls: null,
      urls: null,
      conversation_id: null,
      in_reply_to_user_id: null,
      is_thread_start: false,
    });
  });
});
