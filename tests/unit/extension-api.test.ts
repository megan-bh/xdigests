import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The extension's upload layer. Two bugs previously lived here and both were
 * silent — the extension reported progress while making none:
 *
 *  1. a 429 on batch 11 caused ALL bookmarks to be re-queued, including the
 *     1,000 already delivered, so a large Deep Import re-sent the same first
 *     1,000 forever and never advanced
 *  2. a 402 (free user) was retried on the 30-second alarm indefinitely
 *
 * These tests pin the contract that fixed them: `unsent` is exactly the
 * undelivered tail, and non-retryable outcomes are reported distinctly.
 */

const storage: Record<string, unknown> = {};

/** Minimal chrome.storage.local backed by a plain object. */
function chromeStub() {
  return {
    storage: {
      local: {
        get: vi.fn(async (keys: string[] | string) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (k in storage) out[k] = storage[k];
          return out;
        }),
        set: vi.fn(async (obj: Record<string, unknown>) => Object.assign(storage, obj)),
        remove: vi.fn(async (keys: string[] | string) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete storage[k];
        }),
      },
    },
  };
}

// @ts-expect-error — plain JS extension module, no types
import { sendBookmarks } from '../../extension/lib/api.js';

function bookmarks(n: number) {
  return Array.from({ length: n }, (_, i) => ({ tweet_id: `t${i}`, content: `c${i}` }));
}

function okResponse(received: number) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ success: true, received }),
  };
}

function errorResponse(status: number, body: Record<string, unknown> = {}, retryAfter?: string) {
  return {
    ok: false,
    status,
    headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? retryAfter ?? null : null) },
    json: async () => body,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const k of Object.keys(storage)) delete storage[k];
  storage.apiKey = 'ext_testkey';
  storage.apiUrl = 'https://example.test';

  // Re-stubbed per test: afterEach's unstubAllGlobals would otherwise remove
  // this after the first case and every later one would hit "chrome is not defined".
  vi.stubGlobal('chrome', chromeStub());

  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // Pacing sleeps between batches; without fake timers these tests would take
  // 6.5 seconds per batch boundary.
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Runs a promise that awaits timers, advancing them until it settles. */
async function runWithTimers<T>(promise: Promise<T>): Promise<T> {
  const result = promise.then((v) => ({ v }), (e) => ({ e }));
  await vi.runAllTimersAsync();
  const settled = (await result) as { v?: T; e?: unknown };
  if (settled.e) throw settled.e;
  return settled.v as T;
}

describe('sendBookmarks', () => {
  it('sends a single batch and reports nothing unsent', async () => {
    fetchMock.mockResolvedValue(okResponse(50));

    const result = await runWithTimers(sendBookmarks(bookmarks(50)));

    expect(result.success).toBe(true);
    expect(result.received).toBe(50);
    expect(result.unsent).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('splits into 100-item batches, matching the server schema cap', async () => {
    fetchMock.mockResolvedValue(okResponse(100));

    await runWithTimers(sendBookmarks(bookmarks(250)));

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(firstBody.bookmarks).toHaveLength(100);
    const lastBody = JSON.parse(fetchMock.mock.calls[2][1].body);
    expect(lastBody.bookmarks).toHaveLength(50);
  });

  it('marks only the final batch with X-Final-Batch', async () => {
    fetchMock.mockResolvedValue(okResponse(100));

    await runWithTimers(sendBookmarks(bookmarks(250)));

    const headerFor = (i: number) => fetchMock.mock.calls[i][1].headers['X-Final-Batch'];
    expect(headerFor(0)).toBeUndefined();
    expect(headerFor(1)).toBeUndefined();
    expect(headerFor(2)).toBe('true');
  });

  it('sends the bearer key', async () => {
    fetchMock.mockResolvedValue(okResponse(1));
    await runWithTimers(sendBookmarks(bookmarks(1)));
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer ext_testkey');
  });

  it('refuses to send without an API key, keeping everything unsent', async () => {
    delete storage.apiKey;

    const result = await runWithTimers(sendBookmarks(bookmarks(10)));

    expect(result.success).toBe(false);
    expect(result.unsent).toHaveLength(10);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /**
   * The core regression. Batches 1-2 succeed, batch 3 hits the rate limit.
   * `unsent` must contain exactly the undelivered tail — not the whole set,
   * which would make the queue re-send what already landed, forever.
   */
  it('returns only the undelivered tail when a batch is rate limited', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse(100))
      .mockResolvedValueOnce(okResponse(100))
      .mockResolvedValueOnce(errorResponse(429, { error: 'Rate limited' }));

    const result = await runWithTimers(sendBookmarks(bookmarks(350)));

    expect(result.success).toBe(false);
    expect(result.rateLimited).toBe(true);
    expect(result.received).toBe(200);
    // 350 total, 200 delivered → the 150 from batch 3 onward.
    expect(result.unsent).toHaveLength(150);
    expect(result.unsent[0].tweet_id).toBe('t200');
  });

  it('reports a retryAt when rate limited', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(429, {}, '30'));

    const result = await runWithTimers(sendBookmarks(bookmarks(10)));

    expect(result.rateLimited).toBe(true);
    expect(typeof result.retryAt).toBe('number');
    expect(result.retryAt).toBeGreaterThan(Date.now());
  });

  it('falls back to a default backoff when Retry-After is absent', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(429, {}));

    const result = await runWithTimers(sendBookmarks(bookmarks(10)));

    expect(result.rateLimited).toBe(true);
    expect(result.retryAt).toBeGreaterThan(Date.now());
  });

  /**
   * A free user's extension must not hot-loop against the Pro gate. The
   * distinct `needsUpgrade` flag is what lets the service worker pause
   * indefinitely instead of retrying every 30 seconds.
   */
  it('flags a 402 as needing an upgrade rather than a generic failure', async () => {
    fetchMock.mockResolvedValueOnce(
      errorResponse(402, {
        error: 'Importing with the Chrome extension is a Pro feature.',
        code: 'extension_requires_pro',
        upgrade_url: '/pricing',
      })
    );

    const result = await runWithTimers(sendBookmarks(bookmarks(10)));

    expect(result.success).toBe(false);
    expect(result.needsUpgrade).toBe(true);
    expect(result.upgradeUrl).toContain('/pricing');
    expect(result.unsent).toHaveLength(10);
    expect(result.rateLimited).toBeFalsy();
  });

  it('keeps delivered batches when a later batch fails outright', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse(100))
      .mockResolvedValueOnce(errorResponse(500, { error: 'boom' }));

    const result = await runWithTimers(sendBookmarks(bookmarks(200)));

    expect(result.received).toBe(100);
    expect(result.unsent).toHaveLength(100);
    expect(result.unsent[0].tweet_id).toBe('t100');
  });

  it('treats a network throw as an undelivered tail, not data loss', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse(100))
      .mockRejectedValueOnce(new Error('network down'));

    const result = await runWithTimers(sendBookmarks(bookmarks(200)));

    expect(result.success).toBe(false);
    expect(result.unsent).toHaveLength(100);
  });

  it('does nothing for an empty input', async () => {
    const result = await runWithTimers(sendBookmarks([]));
    expect(result.success).toBe(true);
    expect(result.unsent).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /**
   * The server allows 10 requests per 60s. Without spacing, an import above
   * 1,000 bookmarks trips the limit on batch 11 every single time.
   */
  it('paces batches so a 1,000-bookmark import stays under the server limit', async () => {
    fetchMock.mockResolvedValue(okResponse(100));

    const start = Date.now();
    await runWithTimers(sendBookmarks(bookmarks(1000)));
    const elapsed = Date.now() - start;

    expect(fetchMock).toHaveBeenCalledTimes(10);
    // 9 inter-batch gaps at >=6s each. Anything faster saturates the window.
    expect(elapsed).toBeGreaterThanOrEqual(9 * 6000);
  });
});
