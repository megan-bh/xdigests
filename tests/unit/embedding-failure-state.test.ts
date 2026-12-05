import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `embedding IS NULL` was the only state: a row the API rejects on every
 * call was re-sent on every sync forever (failing its whole batch each time).
 * Now: rejections are charged per row (`embedding_attempts`), rows at the cap
 * are skipped, success resets the count, and transient failures are never
 * charged — they stay pending for the scheduler's backlog sweep.
 */

const createMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/client', () => ({
  getAIClient: () => ({ embeddings: { create: createMock } }),
  embedModel: () => 'text-embedding-3-small',
}));
vi.mock('@/lib/metrics', () => ({ recordExternalApiError: vi.fn(), recordLlmSpend: vi.fn() }));

type Row = {
  id: string;
  user_id: string;
  content: string;
  author_username: string;
  embedding: string | null;
  embedding_attempts: number;
  embedding_last_error_at: string | null;
};
const GATEWAY_MAX_IN_IDS = 700;
const db = vi.hoisted(() => ({ rows: [] as Row[], noAttemptsColumn: false, sent: [] as string[] }));

function fakeClient() {
  const from = (table: string) => {
    if (table !== 'bookmarks') throw new Error(`fake: unexpected table ${table}`);
    const filters: Array<(r: Row) => boolean> = [];
    let cols = '';
    let patch: Partial<Row> | null = null;
    let inSize = 0;
    const run = () => {
      // Supabase's gateway rejects a query string past ~700 uuids (measured).
      if (inSize > GATEWAY_MAX_IN_IDS) {
        return Promise.resolve({ data: null, error: { message: 'Bad Request' } });
      }
      if (patch) {
        db.rows.filter((r) => filters.every((f) => f(r))).forEach((r) => Object.assign(r, patch));
        return Promise.resolve({ data: null, error: null });
      }
      if (db.noAttemptsColumn && cols.includes('embedding_attempts')) {
        return Promise.resolve({ data: null, error: { message: 'column bookmarks.embedding_attempts does not exist' } });
      }
      return Promise.resolve({ data: db.rows.filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r })), error: null });
    };
    const b: Record<string, unknown> = {
      select: (c: string) => { cols = c; return b; },
      update: (p: Partial<Row>) => { patch = p; return b; },
      eq: (c: keyof Row, v: unknown) => { filters.push((r) => r[c] === v); return b; },
      is: (c: keyof Row, v: unknown) => { filters.push((r) => r[c] === v); return b; },
      lt: (c: keyof Row, v: number) => {
        if (db.noAttemptsColumn) return b;
        filters.push((r) => (r[c] as number) < v);
        return b;
      },
      in: (c: keyof Row, v: unknown[]) => { inSize = Math.max(inSize, v.length); filters.push((r) => v.includes(r[c])); return b; },
      limit: () => b,
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => run().then(res, rej),
    };
    return b;
  };
  const rpc = async (fn: string, args: { p_user_id: string; p_rows: Array<{ id: string; embedding: string }> }) => {
    if (fn !== 'set_bookmark_embeddings') throw new Error(`fake: unexpected rpc ${fn}`);
    let n = 0;
    for (const { id, embedding } of args.p_rows) {
      const row = db.rows.find((r) => r.id === id && r.user_id === args.p_user_id);
      if (row) { row.embedding = embedding; n++; }
    }
    return { data: n, error: null };
  };
  return { from, rpc };
}
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => fakeClient() }));

import { embedPendingBookmarks } from '@/lib/ai/embeddings';

const DIMS = 768;
const row = (id: string, extra: Partial<Row> = {}): Row => ({
  id, user_id: 'u1', content: `post ${id}`, author_username: 'a',
  embedding: null, embedding_attempts: 0, embedding_last_error_at: null, ...extra,
});
const get = (id: string) => db.rows.find((r) => r.id === id)!;

/** The API: inputs containing POISON are rejected (400); `outage` fails everything (503). */
let outage = false;
function api() {
  createMock.mockImplementation(async ({ input }: { input: string[] }) => {
    db.sent.push(...input);
    if (outage) throw Object.assign(new Error('unavailable'), { status: 503 });
    if (input.some((t) => t.includes('POISON'))) throw Object.assign(new Error('bad input'), { status: 400 });
    return { data: input.map((_, index) => ({ index, embedding: new Array(DIMS).fill(0.1) })) };
  });
}

/** Run with fake timers so embedRaw's retry backoff doesn't take real seconds. */
async function withTimers<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const p = fn();
    await vi.runAllTimersAsync();
    return await p;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  db.rows = [];
  db.sent = [];
  db.noAttemptsColumn = false;
  outage = false;
  createMock.mockReset();
  api();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('embedding failure state', () => {
  it('charges an attempt to a row the API rejects — and only to that row, not its batch-mates', async () => {
    db.rows = [row('ok1'), row('bad', { content: 'POISON' }), row('ok2')];

    const result = await embedPendingBookmarks('u1');

    expect(result).toMatchObject({ embedded: 2, failed: 1, retryable: 0 });
    expect(get('bad')).toMatchObject({ embedding: null, embedding_attempts: 1 });
    expect(get('bad').embedding_last_error_at).not.toBeNull();
    expect(get('ok1').embedding).not.toBeNull();
    expect(get('ok2').embedding).not.toBeNull();
    expect(get('ok1').embedding_attempts).toBe(0);
  });

  it('stops re-sending a row once it reaches the attempt cap', async () => {
    db.rows = [row('bad', { content: 'POISON' })];
    for (let i = 0; i < 8; i++) await embedPendingBookmarks('u1');

    expect(get('bad').embedding_attempts).toBe(5);
    expect(db.sent.filter((t) => t.includes('POISON'))).toHaveLength(5);
  });

  it('resets the count once the row finally embeds', async () => {
    db.rows = [row('flaky', { embedding_attempts: 3, embedding_last_error_at: '2026-11-01T00:00:00Z' })];
    await embedPendingBookmarks('u1');
    expect(get('flaky')).toMatchObject({ embedding_attempts: 0, embedding_last_error_at: null });
    expect(get('flaky').embedding).not.toBeNull();
  });

  it('never charges a transient outage — an outage must not retire the library', async () => {
    outage = true;
    db.rows = [row('a'), row('b')];

    const result = await withTimers(() => embedPendingBookmarks('u1'));

    expect(result).toMatchObject({ embedded: 0, failed: 2, retryable: 2 });
    expect(get('a').embedding_attempts).toBe(0);
    expect(get('b').embedding_attempts).toBe(0);
  });

  it('still embeds (without bookkeeping) when the attempts column is not there yet', async () => {
    db.noAttemptsColumn = true;
    db.rows = [row('a')];
    expect(await embedPendingBookmarks('u1')).toMatchObject({ embedded: 1 });
  });
});

describe('embedding refusals', () => {
  it('never charges rows when the account is refused — depleted prepaid credits (402) retire nothing', async () => {
    // The regression: a 402 is a 4xx, so it read as "this row was rejected".
    // Five runs during a billing outage would have retired the whole library.
    db.rows = Array.from({ length: 250 }, (_, i) => row(`r${i}`));
    createMock.mockImplementation(async () => {
      throw Object.assign(new Error('Your prepayment credits are depleted.'), { status: 402 });
    });

    const result = await withTimers(() => embedPendingBookmarks('u1'));

    expect(result).toMatchObject({ embedded: 0, failed: 250, retryable: 250 });
    expect(db.rows.every((r) => r.embedding_attempts === 0)).toBe(true);
    // It stops at the first refusal instead of retrying 250 rows one by one.
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('never charges rows when every input is refused — some providers answer 400 for a bad API key too', async () => {
    db.rows = [row('a'), row('b'), row('c')];
    createMock.mockImplementation(async () => {
      throw Object.assign(new Error('API key not valid. Please pass a valid API key.'), { status: 400 });
    });

    const result = await withTimers(() => embedPendingBookmarks('u1'));

    expect(result).toMatchObject({ embedded: 0, retryable: 3 });
    expect(db.rows.every((r) => r.embedding_attempts === 0)).toBe(true);
  });

  it('still charges a lone bad row when a canary proves the API is healthy', async () => {
    db.rows = [row('bad', { content: 'POISON' })];

    const result = await withTimers(() => embedPendingBookmarks('u1'));

    expect(result).toMatchObject({ embedded: 0, failed: 1, retryable: 0 });
    expect(get('bad').embedding_attempts).toBe(1);
  });
  it('records the outage on every row of a 1,000-row run — writes are chunked under the gateway URL limit', async () => {
    // The regression: one `.in('id', 1000 ids)` write is a ~37KB URL, which the
    // gateway answers with 400, so a large run recorded nothing at all.
    db.rows = Array.from({ length: 1000 }, (_, i) => row(`r${i}`));
    outage = true;

    await withTimers(() => embedPendingBookmarks('u1'));

    expect(db.rows.every((r) => r.embedding_last_error_at !== null)).toBe(true);
    expect(db.rows.every((r) => r.embedding_attempts === 0)).toBe(true);
  });
});
