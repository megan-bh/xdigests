import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { XApiClient, XApiError, MAX_SAFE_PAGE_SIZE } from '@/lib/x-api/client';
import { buildLargePage, cursorFor } from '../fixtures/x-api-large';
import type { XBookmarksResponse } from '@/types';

/**
 * Contract tests for the X API client.
 *
 * The client is the billing surface: X charges per post *returned*
 * (~$0.001 each), so `postsRead` accounting and page-size clamping are the two
 * things here that cost real money when they regress.
 */

const mockFetch = vi.fn();

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return {
    ok: (init.status ?? 200) < 400,
    status: init.status ?? 200,
    headers: {
      get: (name: string) => init.headers?.[name.toLowerCase()] ?? null,
    },
    json: async () => body,
  };
}

/** Every request's URL, in call order. */
function requestedUrls(): string[] {
  return mockFetch.mock.calls.map((c) => String(c[0]));
}

function paramsOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

/** Drains an async generator into an array of pages. */
async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const page of gen) out.push(page);
  return out;
}

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('XApiClient — request shaping', () => {
  it('clamps max_results to MAX_SAFE_PAGE_SIZE when 90 is requested', async () => {
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 50 })));
    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('user-1', { maxResults: 90 });

    expect(paramsOf(requestedUrls()[0]).get('max_results')).toBe(String(MAX_SAFE_PAGE_SIZE));
    expect(MAX_SAFE_PAGE_SIZE).toBe(50);
  });

  it('clamps max_results to MAX_SAFE_PAGE_SIZE when the documented ceiling of 100 is requested', async () => {
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 50 })));
    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('user-1', { maxResults: 100 });

    expect(paramsOf(requestedUrls()[0]).get('max_results')).toBe('50');
  });

  it('passes small page sizes through untouched (the incremental path asks for 10)', async () => {
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 10 })));
    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('user-1', { maxResults: 10 });

    expect(paramsOf(requestedUrls()[0]).get('max_results')).toBe('10');
  });

  it('sends the bearer token and the expansions the transform depends on', async () => {
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 1 })));
    const client = new XApiClient({ accessToken: 'secret-token' });

    await client.getBookmarks('user-1');

    const [, init] = mockFetch.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer secret-token');

    const params = paramsOf(requestedUrls()[0]);
    expect(params.get('tweet.fields')).toContain('note_tweet');
    expect(params.get('expansions')).toContain('author_id');
    expect(params.get('expansions')).toContain('attachments.media_keys');
  });

  it('forwards pagination_token only when one is supplied', async () => {
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 1 })));
    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('user-1');
    expect(paramsOf(requestedUrls()[0]).has('pagination_token')).toBe(false);

    await client.getBookmarks('user-1', { paginationToken: cursorFor(50) });
    expect(paramsOf(requestedUrls()[1]).get('pagination_token')).toBe('cur-50');
  });

  it('respects the X_API_BASE env override so tests can point at a local mock', async () => {
    vi.stubEnv('X_API_BASE', 'http://127.0.0.1:4599/2');
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 1 })));
    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('user-42');

    expect(requestedUrls()[0].startsWith('http://127.0.0.1:4599/2/users/user-42/bookmarks?')).toBe(true);
  });

  it('defaults to the real X API base when X_API_BASE is unset', async () => {
    const original = process.env.X_API_BASE;
    delete process.env.X_API_BASE;
    try {
      mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 1 })));
      const client = new XApiClient({ accessToken: 'tok' });

      await client.getBookmarks('user-1');

      expect(requestedUrls()[0].startsWith('https://api.x.com/2/users/user-1/bookmarks?')).toBe(true);
    } finally {
      if (original === undefined) delete process.env.X_API_BASE;
      else process.env.X_API_BASE = original;
    }
  });

  it('resolves the base per call, so an override set after construction still applies', async () => {
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 1 })));
    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('user-1');
    vi.stubEnv('X_API_BASE', 'http://127.0.0.1:4599/2');
    await client.getBookmarks('user-1');

    expect(requestedUrls()[0]).toContain('https://api.x.com/2/');
    expect(requestedUrls()[1]).toContain('http://127.0.0.1:4599/2/');
  });
});

describe('XApiClient — postsRead accounting (billing driver)', () => {
  it('starts at zero', () => {
    expect(new XApiClient({ accessToken: 'tok' }).postsRead).toBe(0);
  });

  it('accumulates response.data.length across pages, not request count', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ offset: 0, limit: 50 })))
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ offset: 50, limit: 50 })))
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ offset: 100, limit: 10 })));

    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('u');
    expect(client.postsRead).toBe(50);

    await client.getBookmarks('u');
    expect(client.postsRead).toBe(100);

    await client.getBookmarks('u');
    expect(client.postsRead).toBe(110);
  });

  it('counts a 1-post probe as exactly 1', async () => {
    mockFetch.mockResolvedValue(jsonResponse(buildLargePage({ limit: 1 })));
    const client = new XApiClient({ accessToken: 'tok' });

    await client.getBookmarks('u', { maxResults: 1 });

    expect(client.postsRead).toBe(1);
  });

  it('counts an empty page as zero rather than throwing', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ meta: { result_count: 0 } }));
    const client = new XApiClient({ accessToken: 'tok' });

    const res = await client.getBookmarks('u');

    expect(res.data).toBeUndefined();
    expect(client.postsRead).toBe(0);
  });

  it('does not bill for a failed request', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ detail: 'nope' }, { status: 401 }));
    const client = new XApiClient({ accessToken: 'tok' });

    await expect(client.getBookmarks('u')).rejects.toBeInstanceOf(XApiError);
    expect(client.postsRead).toBe(0);
  });
});

describe('XApiClient — retry policy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Deterministic backoff: kills the jitter term.
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a 429 with backoff and succeeds on the follow-up', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ detail: 'Too Many Requests' }, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ limit: 3 })));

    const client = new XApiClient({ accessToken: 'tok' });
    const pending = client.getBookmarks('u');

    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(res.data).toHaveLength(3);
    expect(client.postsRead).toBe(3);
  });

  it('retries a 500 with backoff and succeeds on the follow-up', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ title: 'Internal Server Error' }, { status: 500 }))
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ limit: 2 })));

    const client = new XApiClient({ accessToken: 'tok' });
    const pending = client.getBookmarks('u');

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('honours Retry-After instead of its own backoff', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({ detail: 'slow down' }, { status: 429, headers: { 'retry-after': '5' } })
      )
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ limit: 1 })));

    const client = new XApiClient({ accessToken: 'tok' });
    const pending = client.getBookmarks('u');

    // Default backoff for attempt 0 would be ~1s. Retry-After says 5s, so at
    // 3s the retry must NOT have fired yet.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_500);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    await pending;
  });

  it('uses exponential backoff (~1s, ~2s, ~4s) when Retry-After is absent', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ detail: 'boom' }, { status: 503 }));

    const client = new XApiClient({ accessToken: 'tok' });
    const pending = client.getBookmarks('u').catch((e) => e);

    expect(mockFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(mockFetch).toHaveBeenCalledTimes(4);

    const err = await pending;
    expect(err).toBeInstanceOf(XApiError);
    expect((err as XApiError).status).toBe(503);
  });

  it('gives up after MAX_RETRIES and throws the last error', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ detail: 'still down' }, { status: 502 }));

    const client = new XApiClient({ accessToken: 'tok' });
    const pending = client.getBookmarks('u').catch((e) => e);

    await vi.advanceTimersByTimeAsync(60_000);
    const err = await pending;

    // 1 initial attempt + 3 retries.
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(err).toBeInstanceOf(XApiError);
    expect((err as XApiError).message).toBe('still down');
  });

  it('does NOT retry a 400 — a malformed request will never succeed', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ detail: 'Bad Request' }, { status: 400 }));

    const client = new XApiClient({ accessToken: 'tok' });
    const pending = client.getBookmarks('u').catch((e) => e);

    await vi.advanceTimersByTimeAsync(60_000);
    const err = await pending;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((err as XApiError).status).toBe(400);
  });

  it('does NOT retry a 401 — burning retries on a dead token wastes the budget', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ detail: 'Unauthorized' }, { status: 401 }));

    const client = new XApiClient({ accessToken: 'expired' });
    const pending = client.getBookmarks('u').catch((e) => e);

    await vi.advanceTimersByTimeAsync(60_000);
    const err = await pending;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((err as XApiError).status).toBe(401);
  });

  it('retries network-level failures', async () => {
    mockFetch
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ limit: 1 })));

    const client = new XApiClient({ accessToken: 'tok' });
    const pending = client.getBookmarks('u');

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('XApiClient — getAllBookmarks pagination', () => {
  /**
   * delayMs: 0 throughout — the inter-page pacing is not what these assertions
   * are about, and skipping it keeps them off fake timers entirely.
   */
  function servePages(pages: XBookmarksResponse[]) {
    let i = 0;
    mockFetch.mockImplementation(async () => jsonResponse(pages[Math.min(i++, pages.length - 1)]));
  }

  it('stops when next_token disappears', async () => {
    servePages([
      buildLargePage({ offset: 0, limit: 50, total: 120 }),
      buildLargePage({ offset: 50, limit: 50, total: 120 }),
      buildLargePage({ offset: 100, limit: 50, total: 120 }),
    ]);

    const client = new XApiClient({ accessToken: 'tok' });
    const pages = await collect(client.getAllBookmarks('u', { maxResults: 50, delayMs: 0 }));

    expect(pages).toHaveLength(3);
    expect(pages[2].meta?.next_token).toBeUndefined();
    expect(client.postsRead).toBe(120);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('stops at maxPages even when next_token is still available', async () => {
    servePages([
      buildLargePage({ offset: 0, limit: 50 }),
      buildLargePage({ offset: 50, limit: 50 }),
      buildLargePage({ offset: 100, limit: 50 }),
      buildLargePage({ offset: 150, limit: 50 }),
    ]);

    const client = new XApiClient({ accessToken: 'tok' });
    const pages = await collect(
      client.getAllBookmarks('u', { maxResults: 50, maxPages: 2, delayMs: 0 })
    );

    expect(pages).toHaveLength(2);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    // A token is still in hand — this is the "resumable" signal the sync engine reads.
    expect(pages[1].meta?.next_token).toBe(cursorFor(100));
    expect(client.postsRead).toBe(100);
  });

  it('starts from startToken when resuming an interrupted backfill', async () => {
    servePages([buildLargePage({ offset: 800, limit: 50 })]);

    const client = new XApiClient({ accessToken: 'tok' });
    await collect(
      client.getAllBookmarks('u', { maxResults: 50, delayMs: 0, startToken: cursorFor(800) })
    );

    expect(paramsOf(requestedUrls()[0]).get('pagination_token')).toBe('cur-800');
  });

  it('stops cleanly at a deadline, leaving next_token intact for a resume', async () => {
    servePages([
      buildLargePage({ offset: 0, limit: 50 }),
      buildLargePage({ offset: 50, limit: 50 }),
    ]);

    const client = new XApiClient({ accessToken: 'tok' });
    // delayMs 1000 with a deadline already in the past: the client must bail
    // before spending a request it has no time to finish.
    const pages = await collect(
      client.getAllBookmarks('u', { maxResults: 50, delayMs: 1000, deadline: Date.now() })
    );

    expect(pages).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(pages[0].meta?.next_token).toBe(cursorFor(50));
  });

  it('does not sleep past a deadline that leaves less than one delay of headroom', async () => {
    servePages([
      buildLargePage({ offset: 0, limit: 50 }),
      buildLargePage({ offset: 50, limit: 50 }),
    ]);

    const client = new XApiClient({ accessToken: 'tok' });
    const pages = await collect(
      client.getAllBookmarks('u', { maxResults: 50, delayMs: 5_000, deadline: Date.now() + 100 })
    );

    expect(pages).toHaveLength(1);
  });

  it('walks the full 850-item set to X\'s ~800 wall without losing posts', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      const token = paramsOf(String(url)).get('pagination_token');
      const offset = token ? Number(token.replace('cur-', '')) : 0;
      return jsonResponse(buildLargePage({ offset, limit: 50 }));
    });

    const client = new XApiClient({ accessToken: 'tok' });
    const pages = await collect(client.getAllBookmarks('u', { maxResults: 50, delayMs: 0 }));

    expect(pages).toHaveLength(17); // 850 / 50
    expect(client.postsRead).toBe(850);
    expect(pages.at(-1)?.data).toHaveLength(50);
    expect(pages.at(-1)?.meta?.next_token).toBeUndefined();
  });

  it('reports progress with an estimate derived from result_count', async () => {
    servePages([
      { data: buildLargePage({ offset: 0, limit: 50 }).data, meta: { result_count: 100, next_token: cursorFor(50) } },
      { data: buildLargePage({ offset: 50, limit: 50 }).data, meta: { result_count: 100 } },
    ]);

    const onProgress = vi.fn();
    const client = new XApiClient({ accessToken: 'tok' });
    await collect(client.getAllBookmarks('u', { maxResults: 50, delayMs: 0, onProgress }));

    expect(onProgress).toHaveBeenNthCalledWith(1, 1, 2);
    expect(onProgress).toHaveBeenNthCalledWith(2, 2, 2);
  });

  it('propagates a non-retryable failure mid-pagination instead of silently truncating', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(buildLargePage({ offset: 0, limit: 50 })))
      .mockResolvedValueOnce(jsonResponse({ detail: 'Unauthorized' }, { status: 401 }));

    const client = new XApiClient({ accessToken: 'tok' });
    const gen = client.getAllBookmarks('u', { maxResults: 50, delayMs: 0 });

    await gen.next();
    await expect(gen.next()).rejects.toBeInstanceOf(XApiError);
    // The first page's posts were still returned by X, so they were still billed.
    expect(client.postsRead).toBe(50);
  });
});

describe('XApiError', () => {
  it('carries the status and raw details for downstream classification', () => {
    const err = new XApiError('Payment required', 402, { detail: 'credits' });
    expect(err.name).toBe('XApiError');
    expect(err.status).toBe(402);
    expect(err.details).toEqual({ detail: 'credits' });
    expect(err).toBeInstanceOf(Error);
  });
});
