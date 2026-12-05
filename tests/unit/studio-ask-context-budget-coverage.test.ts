// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Studio coverage must count only the bookmarks the model actually saw.
 *
 * The bug: `/api/studio/ask` reported every retrieved bookmark as analyzed
 * (`orderedBookmarks.map(b => b.id)`), but `generateStudioAnswer` packs them
 * into a 50K-character context budget and silently drops whatever doesn't fit.
 * Long articles exhaust that budget after ~7 bookmarks, so a 50-bookmark answer
 * claimed "Analyzed 50 of 50" — no "Continue analysis" button — and, when the
 * button did show, the continuation excluded ~43 bookmarks nobody had read.
 * They could never be analyzed in that conversation.
 *
 * The real route and the real context packer run here; search, Supabase and
 * the model are fakes.
 */

const state = vi.hoisted(() => ({
  bookmarks: [] as Array<{ id: string; tweet_id: string; content: string; author_username: string; tweet_url: string }>,
  relevantCount: 0,
  lastSearchExclude: undefined as Set<string> | undefined,
  modelPrompt: '',
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => {
      if (table === 'bookmarks') {
        return {
          select: () => ({
            in: async (_col: string, ids: string[]) => ({
              data: state.bookmarks.filter((b) => ids.includes(b.id)),
            }),
          }),
        };
      }
      // studio_conversations insert → { id }
      const q: Record<string, unknown> = {
        insert: () => q,
        select: () => q,
        single: async () => ({ data: { id: 'conv-1' } }),
      };
      return q;
    },
  }),
  createAdminClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
    }),
    rpc: async () => ({ data: true, error: null }),
  }),
}));

vi.mock('@/lib/ai/search', () => ({
  semanticSearchWithCount: vi.fn(async (_u: string, _q: string, limit: number, exclude?: Set<string>) => {
    state.lastSearchExclude = exclude;
    const remaining = state.bookmarks.filter((b) => !exclude?.has(b.id));
    return {
      results: remaining.slice(0, limit).map((b) => ({ id: b.id })),
      relevantCount: Math.min(state.relevantCount, remaining.length),
    };
  }),
}));

vi.mock('@/lib/ai/client', () => ({
  chat: async ({ messages }: { messages: Array<{ content: string }> }) => {
    state.modelPrompt = messages.at(-1)!.content;
    return {
      choices: [{ message: { content: 'Answer [1].' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
  },
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ allowed: true }),
  RATE_LIMITS: { studio: {} },
}));
vi.mock('@/lib/error-logger', () => ({ logError: vi.fn() }));
vi.mock('@/lib/metrics', () => ({
  recordRouteLatency: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }));

const { POST } = await import('@/app/api/studio/ask/route');

function bookmark(i: number, chars: number) {
  return {
    id: `bm-${i}`,
    tweet_id: `tw-${i}`,
    content: `article ${i} `.padEnd(chars, 'x'),
    author_username: `author${i}`,
    tweet_url: `https://x.com/author${i}/status/tw-${i}`,
  };
}

async function ask(body: Record<string, unknown>) {
  state.modelPrompt = '';
  const res = await POST(
    new NextRequest('http://localhost/api/studio/ask', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    })
  );
  expect(res.status).toBe(200);
  return (await res.json()) as {
    coverage: { analyzedCount: number; totalFound: number; analyzedBookmarkIds: string[] };
  };
}

/** IDs of the bookmarks whose header actually appears in the model prompt. */
function idsInPrompt(): string[] {
  return state.bookmarks
    .filter((b) => state.modelPrompt.includes(`tweet_id=${b.tweet_id} `))
    .map((b) => b.id);
}

beforeEach(() => {
  state.bookmarks = [];
  state.relevantCount = 0;
  state.lastSearchExclude = undefined;
  state.modelPrompt = '';
});

describe('POST /api/studio/ask coverage vs the context budget', () => {
  it('counts only bookmarks that fit the context budget as analyzed', async () => {
    // 50 relevant long articles: the 50K budget fits ~7 of them.
    state.bookmarks = Array.from({ length: 50 }, (_, i) => bookmark(i, 8_000));
    state.relevantCount = 50;

    const { coverage } = await ask({ question: 'what do my bookmarks say about evals' });

    const seen = idsInPrompt();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThan(50);
    expect(coverage.analyzedBookmarkIds).toEqual(seen);
    expect(coverage.analyzedCount).toBe(seen.length);
    expect(coverage.totalFound).toBe(50);
    // analyzedCount < totalFound → an honest "Continue analysis" button.
    expect(coverage.analyzedCount).toBeLessThan(coverage.totalFound);
  });

  it('continuation reaches the bookmarks the first pass dropped', async () => {
    state.bookmarks = Array.from({ length: 50 }, (_, i) => bookmark(i, 8_000));
    state.relevantCount = 50;

    const first = await ask({ question: 'evals' });
    const firstSeen = first.coverage.analyzedBookmarkIds;

    const second = await ask({
      question: 'evals',
      continuationOf: 'evals',
      excludeBookmarkIds: firstSeen,
      conversationHistory: [{ role: 'assistant', content: 'Answer [1].' }],
    });

    // Only what was really analyzed is excluded — the next unread article leads.
    expect(state.lastSearchExclude && Array.from(state.lastSearchExclude)).toEqual(firstSeen);
    const secondSeen = idsInPrompt();
    expect(secondSeen[0]).toBe(`bm-${firstSeen.length}`);
    expect(secondSeen.some((id) => firstSeen.includes(id))).toBe(false);
    // Coverage is cumulative and still only counts what was seen.
    expect(second.coverage.analyzedBookmarkIds).toEqual([...firstSeen, ...secondSeen]);
    expect(second.coverage.analyzedCount).toBe(firstSeen.length + secondSeen.length);
    expect(second.coverage.totalFound).toBe(50);
  });

  it('short tweets all fit: analyzed equals found and no continuation is offered', async () => {
    state.bookmarks = Array.from({ length: 6 }, (_, i) => bookmark(i, 200));
    state.relevantCount = 6;

    const { coverage } = await ask({ question: 'evals' });

    expect(coverage.analyzedBookmarkIds).toEqual(state.bookmarks.map((b) => b.id));
    expect(coverage.analyzedCount).toBe(6);
    expect(coverage.totalFound).toBe(6);
  });
});
