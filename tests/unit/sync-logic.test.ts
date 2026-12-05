import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { XApiClient } from '@/lib/x-api/client';
import type { XBookmarksResponse, XTweet, XUser } from '@/types';

/**
 * Sync engine behaviour tests.
 *
 * These are cost regression guards first and correctness tests second. X bills
 * per post *returned* (~$0.001), so the assertions that matter most here are
 * the ones counting `postsRead` — above all the probe short-circuit, which must
 * cost exactly ONE post read when nothing has changed. That bug has shipped
 * twice; it is cheap to write and expensive to miss.
 */

// --- Module mocks --------------------------------------------------------
// createAdminClient is resolved per call, so each test can install its own DB.
let currentDb: FakeDb;

vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => currentDb.client,
  createClient: async () => currentDb.client,
}));

vi.mock('@/lib/x-api/token-refresh', () => ({
  ensureFreshTokens: vi.fn(async () => 'fresh-access-token'),
}));

vi.mock('@/lib/error-logger', () => ({
  logError: vi.fn(async () => {}),
}));

vi.mock('@/lib/ai/categorize', () => ({
  categorizeUncategorized: vi.fn(async () => ({ processed: 0, errors: 0 })),
}));

// Imported after the mocks above (vi.mock is hoisted, so this is safe).
const { runBookmarkSync, __resetDailySyncCountsForTests } = await import('@/lib/x-api/sync');
const { FAIR_USE_MONTHLY_POST_READS } = await import('@/lib/plans');
type RunOptions = Parameters<typeof runBookmarkSync>[0];

// --- Fake Supabase -------------------------------------------------------

type Op = { m: string; args: unknown[] };

interface DbState {
  profile: Record<string, unknown> | null;
  subscription: { plan_tier: string; status: string } | null;
  syncUsage: { bookmarks_synced: number; posts_read: number } | null;
  runningSyncJob: { id: string; started_at: string } | null;
  bookmarkCount: number;
  existingTweetIds: string[];
  /** Result of the "do we already have this tweet?" probe fallback lookup. */
  probeTweetKnown: boolean;
  upsertError: { message: string } | null;
  /** PostgREST's db-max-rows: a single response never returns more rows. */
  maxRows?: number;
}

/**
 * Chainable stand-in for the PostgREST query builder. It records the call chain
 * and resolves against plain in-memory state — enough to exercise every query
 * shape the sync engine issues, and nothing more.
 */
class FakeQuery implements PromiseLike<unknown> {
  private ops: Op[] = [];

  constructor(private table: string, private db: FakeDb) {}

  private push(m: string, args: unknown[]) {
    this.ops.push({ m, args });
    return this;
  }

  select(...a: unknown[]) { return this.push('select', a); }
  insert(...a: unknown[]) { return this.push('insert', a); }
  update(...a: unknown[]) { return this.push('update', a); }
  delete(...a: unknown[]) { return this.push('delete', a); }
  eq(...a: unknown[]) { return this.push('eq', a); }
  neq(...a: unknown[]) { return this.push('neq', a); }
  gt(...a: unknown[]) { return this.push('gt', a); }
  gte(...a: unknown[]) { return this.push('gte', a); }
  lt(...a: unknown[]) { return this.push('lt', a); }
  lte(...a: unknown[]) { return this.push('lte', a); }
  in(...a: unknown[]) { return this.push('in', a); }
  is(...a: unknown[]) { return this.push('is', a); }
  order(...a: unknown[]) { return this.push('order', a); }
  limit(...a: unknown[]) { return this.push('limit', a); }
  range(...a: unknown[]) { return this.push('range', a); }
  single() { return this.db.resolve(this.table, this.push('single', []).ops); }
  maybeSingle() { return this.db.resolve(this.table, this.push('maybeSingle', []).ops); }

  then<R1, R2>(
    onFulfilled?: ((v: unknown) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((e: unknown) => R2 | PromiseLike<R2>) | null
  ): PromiseLike<R1 | R2> {
    return this.db.resolve(this.table, this.ops).then(onFulfilled, onRejected);
  }
}

class FakeDb {
  state: DbState;
  updates: Array<{ table: string; payload: Record<string, unknown> }> = [];
  inserts: Array<{ table: string; payload: Record<string, unknown> }> = [];
  deletes: Array<{ table: string; filter: Op[] }> = [];
  rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  queries: Array<{ table: string; ops: Op[] }> = [];

  constructor(overrides: Partial<DbState> = {}) {
    this.state = {
      profile: null,
      subscription: null,
      syncUsage: null,
      runningSyncJob: null,
      bookmarkCount: 0,
      existingTweetIds: [],
      probeTweetKnown: false,
      upsertError: null,
      ...overrides,
    };
  }

  get client() {
    return {
      from: (table: string) => new FakeQuery(table, this) as unknown as never,
      rpc: (name: string, params: Record<string, unknown>) => {
        this.rpcCalls.push({ name, params });
        if (name === 'upsert_bookmarks') {
          if (this.state.upsertError) {
            return Promise.resolve({ data: null, error: this.state.upsertError });
          }
          const rows = (params.p_bookmarks as unknown[]) ?? [];
          return Promise.resolve({ data: rows.length, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
    } as never;
  }

  /** Every payload written to `table`, in order. */
  updatesFor(table: string) {
    return this.updates.filter((u) => u.table === table).map((u) => u.payload);
  }

  /** Every `.delete()` call issued against `table`, in order. */
  deletesFor(table: string) {
    return this.deletes.filter((d) => d.table === table);
  }

  rpc(name: string) {
    return this.rpcCalls.filter((r) => r.name === name);
  }

  async resolve(table: string, ops: Op[]): Promise<unknown> {
    this.queries.push({ table, ops });

    const head = ops[0];
    const selectOp = ops.find((o) => o.m === 'select');
    const selectCols = selectOp?.args[0] as string | undefined;
    const isCount = (selectOp?.args[1] as { count?: string } | undefined)?.count === 'exact';

    if (head.m === 'update') {
      this.updates.push({ table, payload: head.args[0] as Record<string, unknown> });
      return { data: null, error: null };
    }

    if (head.m === 'delete') {
      this.deletes.push({ table, filter: ops.slice(1) });
      return { data: null, error: null };
    }

    if (head.m === 'insert') {
      const payload = head.args[0] as Record<string, unknown>;
      this.inserts.push({ table, payload });
      if (table === 'sync_jobs') return { data: { id: 'job-1', ...payload }, error: null };
      return { data: payload, error: null };
    }

    switch (table) {
      case 'profiles':
        return this.state.profile
          ? { data: this.state.profile, error: null }
          : { data: null, error: { message: 'not found' } };

      case 'subscriptions':
        return { data: this.state.subscription, error: null };

      case 'sync_usage':
        return { data: this.state.syncUsage, error: null };

      case 'sync_jobs':
        return { data: this.state.runningSyncJob, error: null };

      case 'bookmarks': {
        if (isCount) return { count: this.state.bookmarkCount, data: null, error: null };
        if (selectCols === 'tweet_id') {
          const range = ops.find((o) => o.m === 'range');
          const from = (range?.args[0] as number) ?? 0;
          const to = (range?.args[1] as number) ?? this.state.existingTweetIds.length;
          const cap = this.state.maxRows ?? Infinity;
          return {
            data: this.state.existingTweetIds
              .slice(from, Math.min(to + 1, from + cap))
              .map((id) => ({ tweet_id: id })),
            error: null,
          };
        }
        return {
          data: this.state.probeTweetKnown ? { id: 'existing-row' } : null,
          error: null,
        };
      }

      default:
        return { data: null, error: null };
    }
  }
}

// --- Fake X API client ---------------------------------------------------

const FAKE_USERS: XUser[] = [
  { id: 'a1', username: 'syncsmith', name: 'Sync Smith' },
];

function tweet(n: number): XTweet {
  return {
    id: `t${n}`,
    text: `post ${n}`,
    author_id: 'a1',
    created_at: '2026-07-01T00:00:00.000Z',
    conversation_id: `t${n}`,
  };
}

function tweets(count: number): XTweet[] {
  return Array.from({ length: count }, (_, i) => tweet(i + 1));
}

/**
 * Serves a fixed, newest-first library over cursor pagination. Mirrors
 * XApiClient's public contract — including the deadline/maxPages stop
 * conditions — but never sleeps. The real client's pagination is covered by
 * tests/unit/x-api-client.test.ts.
 */
class FakeXClient {
  postsRead = 0;
  /** Every getBookmarks call, probe and pagination alike. */
  calls: Array<{ maxResults: number; paginationToken?: string; via: 'direct' | 'paginate' }> = [];
  /** How many times getAllBookmarks was entered — 0 proves nothing paginated. */
  generatorRuns = 0;

  private via: 'direct' | 'paginate' = 'direct';

  constructor(private items: XTweet[]) {}

  private offsetOf(token?: string) {
    return token ? Number(token.slice(4)) : 0;
  }

  async getBookmarks(
    _userId: string,
    options: { maxResults?: number; paginationToken?: string } = {}
  ): Promise<XBookmarksResponse> {
    const maxResults = Math.min(options.maxResults ?? 50, 50);
    const offset = this.offsetOf(options.paginationToken);
    const data = this.items.slice(offset, offset + maxResults);
    const nextOffset = offset + data.length;

    this.postsRead += data.length;
    this.calls.push({ maxResults, paginationToken: options.paginationToken, via: this.via });

    const meta: { result_count: number; next_token?: string } = { result_count: data.length };
    if (nextOffset < this.items.length) meta.next_token = `cur-${nextOffset}`;

    return { data, includes: { users: FAKE_USERS }, meta };
  }

  async *getAllBookmarks(
    userId: string,
    options: {
      maxResults?: number;
      maxPages?: number;
      delayMs?: number;
      startToken?: string;
      deadline?: number;
    } = {}
  ): AsyncGenerator<XBookmarksResponse, void, unknown> {
    this.generatorRuns++;
    let token = options.startToken;
    let pageCount = 0;
    const maxResults = options.maxResults || 50;
    const maxPages = options.maxPages || Infinity;
    const delayMs = options.delayMs ?? 1000;
    const deadline = options.deadline ?? Infinity;

    do {
      this.via = 'paginate';
      const response = await this.getBookmarks(userId, { maxResults, paginationToken: token });
      this.via = 'direct';
      pageCount++;
      yield response;

      token = response.meta?.next_token;
      if (token && pageCount < maxPages && Date.now() + delayMs >= deadline) return;
    } while (token && pageCount < maxPages && Date.now() < deadline);
  }
}

// --- Helpers -------------------------------------------------------------

const USER = 'user-123';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ago(ms: number) {
  return new Date(Date.now() - ms).toISOString();
}

function profile(overrides: Record<string, unknown> = {}) {
  return {
    id: USER,
    x_user_id: 'x-user-1',
    x_access_token_encrypted: 'enc-token',
    x_refresh_token_encrypted: 'enc-refresh',
    x_token_expires_at: new Date(Date.now() + HOUR).toISOString(),
    last_sync_at: ago(2 * HOUR),
    last_sync_cursor: null,
    sync_resume_token: null,
    // Default fixture is a normal previously-synced user: their initial import
    // finished. First-sync tests override last_sync_at: null; the interrupted-
    // backfill test overrides this to false.
    backfill_complete: true,
    post_upgrade_syncs: 0,
    ...overrides,
  };
}

const PRO = { plan_tier: 'pro_monthly', status: 'active' };

function setup(state: Partial<DbState>) {
  currentDb = new FakeDb(state);
  return currentDb;
}

function run(client: FakeXClient, opts: Partial<RunOptions> = {}) {
  return runBookmarkSync({
    userId: USER,
    clientFactory: () => client as unknown as XApiClient,
    ...opts,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetDailySyncCountsForTests();
});

// =========================================================================
// (a) The probe short-circuit — the single most important cost guard.
// =========================================================================
describe('probe short-circuit', () => {
  it('costs EXACTLY 1 post read and performs zero pagination when nothing changed', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't1' }),
      subscription: PRO,
      bookmarkCount: 42,
    });
    const client = new FakeXClient(tweets(500));

    const result = await run(client);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // THE assertion. One post. Not one page, not one request — one post.
    expect(client.postsRead).toBe(1);
    expect(result.postsRead).toBe(1);

    // And it must not have paginated at all.
    expect(client.generatorRuns).toBe(0);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].maxResults).toBe(1);
    expect(result.pagesFetched).toBe(0);

    expect(result.probeSkip).toBe(true);
    expect(result.earlyStop).toBe(true);
    expect(result.bookmarksFetched).toBe(0);
    expect(result.bookmarksSynced).toBe(0);
    expect(result.totalBookmarks).toBe(42);
    expect(result.resumable).toBe(false);
    expect(result.depthLimitHit).toBe(false);

    // Nothing was written to the bookmarks table.
    expect(db.rpc('upsert_bookmarks')).toHaveLength(0);
    // But the one post read is still billed.
    expect(db.rpc('increment_sync_usage')[0].params).toMatchObject({
      p_count: 0,
      p_posts_read: 1,
    });
  });

  it('bills exactly 1 post read across repeated no-op syncs', async () => {
    for (let i = 0; i < 3; i++) {
      setup({ profile: profile({ last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 42 });
      const client = new FakeXClient(tweets(500));
      const result = await run(client);
      expect(result.ok && result.postsRead).toBe(1);
    }
  });

  it('short-circuits on a DB hit when no cursor is stored yet', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: null }),
      subscription: PRO,
      bookmarkCount: 10,
      probeTweetKnown: true,
    });
    const client = new FakeXClient(tweets(500));

    const result = await run(client);

    expect(result.ok && result.probeSkip).toBe(true);
    expect(client.postsRead).toBe(1);
    expect(client.generatorRuns).toBe(0);
    // The cursor is backfilled so the next sync skips the DB round trip.
    expect(db.updatesFor('profiles')[0]).toMatchObject({ last_sync_cursor: 't1' });
  });

  it('completes on an empty bookmark library without paginating', async () => {
    setup({ profile: profile({ last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 0 });
    const client = new FakeXClient([]);

    const result = await run(client);

    expect(result.ok && result.probeSkip).toBe(true);
    expect(client.postsRead).toBe(0);
    expect(client.generatorRuns).toBe(0);
  });

  it('paginates when the newest tweet does NOT match the cursor', async () => {
    setup({ profile: profile({ last_sync_cursor: 't5' }), subscription: PRO, bookmarkCount: 4 });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok && result.probeSkip).toBe(false);
    expect(client.generatorRuns).toBe(1);
  });

  it('skips the probe entirely on a first sync — there is nothing to compare against', async () => {
    setup({ profile: profile({ last_sync_at: null }), subscription: PRO, bookmarkCount: 0 });
    const client = new FakeXClient(tweets(20));

    const result = await run(client);

    expect(result.ok && result.isFirstSync).toBe(true);
    // No 1-post probe call: every call came from pagination.
    expect(client.calls.every((c) => c.via === 'paginate')).toBe(true);
  });
});

// =========================================================================
// (b) Boundary stop
// =========================================================================
describe('incremental boundary stop', () => {
  it('keeps only the bookmarks that precede the boundary in the page', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      bookmarkCount: 6,
    });
    // t1..t10, newest first. t5 is where the last sync stopped.
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Probe (t1) + t2, t3, t4 — everything strictly newer than the boundary.
    expect(result.bookmarksFetched).toBe(4);
    const written = db.rpc('upsert_bookmarks')[0].params.p_bookmarks as Array<{ tweet_id: string }>;
    expect(written.map((b) => b.tweet_id)).toEqual(['t1', 't2', 't3', 't4']);

    expect(result.earlyStop).toBe(true);
    expect(result.pagesFetched).toBe(1);
    // 1 probe post + a 5-post page (t2..t6) that contains the boundary. The
    // overshoot past t5 is exactly what shrinking the page size minimizes.
    expect(result.postsRead).toBe(6);

    // A boundary stop is NOT the API depth wall, and there is nothing to resume.
    expect(result.depthLimitHit).toBe(false);
    expect(result.resumable).toBe(false);
  });

  it('does not re-collect tweets already present in the database', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      bookmarkCount: 6,
      existingTweetIds: ['t3'],
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    const written = db.rpc('upsert_bookmarks')[0].params.p_bookmarks as Array<{ tweet_id: string }>;
    expect(written.map((b) => b.tweet_id)).toEqual(['t1', 't2', 't4']);
    expect(result.ok && result.bookmarksFetched).toBe(3);
  });

  it('loads the whole dedup set past PostgREST\'s 1,000-row response cap', async () => {
    // 2,500 known tweets; t3 sits beyond the first 1,000-row page. The old
    // loop asked for 5,000-row pages, got a short (capped) first page, took
    // that as "done", and re-collected t3 as new.
    const known = [...Array.from({ length: 2499 }, (_, i) => `known-${i}`), 't3'];
    const db = setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      bookmarkCount: 2500,
      existingTweetIds: known,
      maxRows: 1000,
    });
    const client = new FakeXClient(tweets(10));

    await run(client);

    const written = db.rpc('upsert_bookmarks')[0].params.p_bookmarks as Array<{ tweet_id: string }>;
    expect(written.map((b) => b.tweet_id)).toEqual(['t1', 't2', 't4']);
  });

  it('stamps bookmarked_at in descending array order so newest sorts first', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      bookmarkCount: 6,
    });
    const client = new FakeXClient(tweets(10));

    await run(client);

    const written = db.rpc('upsert_bookmarks')[0].params.p_bookmarks as Array<{
      tweet_id: string;
      bookmarked_at: string;
    }>;
    const times = written.map((b) => new Date(b.bookmarked_at).getTime());
    expect(times.every((t, i) => i === 0 || t < times[i - 1])).toBe(true);
  });

  it('advances the cursor to the newest tweet seen', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      bookmarkCount: 6,
    });
    const client = new FakeXClient(tweets(10));

    await run(client);

    expect(db.updatesFor('profiles').at(-1)).toMatchObject({ last_sync_cursor: 't1' });
  });

  it('stops on the first page with no fresh tweets when no cursor is stored', async () => {
    setup({
      profile: profile({ last_sync_cursor: null }),
      subscription: PRO,
      bookmarkCount: 10,
      // The probe tweet is unknown, but everything behind it is already stored.
      existingTweetIds: tweets(10).slice(1).map((t) => t.id),
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok && result.earlyStop).toBe(true);
    expect(result.ok && result.bookmarksFetched).toBe(1); // just the probe tweet
    expect(result.ok && result.pagesFetched).toBe(1);
  });
});

// =========================================================================
// (c) Plan limits: Free's rolling 200, Pro's 10,000, no monthly quota
// =========================================================================
describe('plan limits', () => {
  it('caps the Free first import at its 200-bookmark library', async () => {
    const db = setup({
      profile: profile({ last_sync_at: null }),
      subscription: null, // no subscription => free
      bookmarkCount: 0,
    });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.bookmarksFetched).toBe(200);
    expect(result.isFirstSync).toBe(true);
    // Four full 50-post backfill pages and not one more: a page past the
    // library limit would be billed by X and then evicted again.
    expect(result.pagesFetched).toBe(4);
    expect(result.postsRead).toBe(200);

    const written = db
      .rpc('upsert_bookmarks')
      .flatMap((c) => c.params.p_bookmarks as Array<{ tweet_id: string }>);
    expect(written).toHaveLength(200);
    expect(written[0].tweet_id).toBe('t1');
    expect(written.at(-1)?.tweet_id).toBe('t200');

    // A cap hit is not the API wall, and the engine does not offer to resume a
    // backfill the user's plan forbids finishing.
    expect(result.depthLimitHit).toBe(false);
    expect(result.resumable).toBe(false);
    expect(db.updatesFor('profiles').at(-1)).toMatchObject({
      sync_resume_token: null,
      backfill_complete: true,
    });
  });

  it("lets Pro import past Free's 200 on the first sync", async () => {
    setup({ profile: profile({ last_sync_at: null }), subscription: PRO, bookmarkCount: 0 });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok && result.bookmarksFetched).toBe(300);
    expect(result.ok && result.postsRead).toBe(300);
  });

  it('lets Free re-sync and keeps it to the newest 200 — the rolling window', async () => {
    // A full Free library whose newest stored bookmark is t6: t1–t5 arrived on
    // X since the last sync.
    const db = setup({
      profile: profile({ last_sync_at: ago(21 * HOUR), last_sync_cursor: 't6', bookmarks_count: 200 }),
      subscription: null,
      bookmarkCount: 205,
      existingTweetIds: tweets(205).slice(5).map((t) => t.id),
    });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bookmarksSynced).toBe(5);
    // Probe (1) + one 5-post incremental page that reaches the boundary.
    expect(result.postsRead).toBe(6);
    // Then the oldest untouched are trimmed back to the advertised 200.
    const evictions = db.rpc('evict_overflow_bookmarks');
    expect(evictions).toHaveLength(1);
    expect(evictions[0].params).toMatchObject({ p_user_id: USER, p_keep: 200 });
  });

  it('applies no monthly new-bookmark allowance on any plan', async () => {
    for (const subscription of [null, PRO]) {
      setup({
        profile: profile({ last_sync_at: ago(21 * HOUR), last_sync_cursor: 't3' }),
        subscription,
        // Far past what the old monthly quotas allowed.
        syncUsage: { bookmarks_synced: 5000, posts_read: 12 },
        bookmarkCount: 10,
      });
      const result = await run(new FakeXClient(tweets(20)));
      expect(result.ok).toBe(true);
      expect(result.ok && result.bookmarksFetched).toBe(2);
    }
  });

  it('lets a freshly upgraded user sync immediately, ignoring the cooldown', async () => {
    // Upgrading right after a sync is the common case: last_sync_at is minutes
    // old, so the plan cooldown would refuse the first thing they try after
    // paying. The webhook grants a few grace runs to cover exactly this.
    const db = setup({
      profile: profile({
        last_sync_at: ago(1 * MINUTE),
        // Not the newest tweet, so the probe finds new work and a real
        // incremental run happens — a no-op probe deliberately spends nothing.
        last_sync_cursor: 't5',
        post_upgrade_syncs: 4,
      }),
      subscription: PRO,
      bookmarkCount: 25,
    });
    const client = new FakeXClient(tweets(30));

    const result = await run(client);

    expect(result.ok).toBe(true);
    // One grace run spent, three left.
    expect(db.updatesFor('profiles').at(-1)).toMatchObject({ post_upgrade_syncs: 3 });
  });

  it('still enforces the cooldown once the grace runs are spent', async () => {
    setup({
      profile: profile({
        last_sync_at: ago(1 * MINUTE),
        last_sync_cursor: 't1',
        post_upgrade_syncs: 0,
      }),
      subscription: PRO,
      bookmarkCount: 25,
    });
    const client = new FakeXClient(tweets(30));

    const result = await run(client);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('cooldown');
    // The message names X's own rate limit, so the wait doesn't read as an
    // arbitrary restriction we invented.
    expect(result.error).toMatch(/X rate-limits/i);
  });

  it('restarts as a backfill when a prior import never completed', async () => {
    // Interrupted backfill: last_sync_at is set (slice 1 ran), the resume token
    // is gone (aged out / dropped on error), and backfill_complete is false.
    // A recent last_sync_at would trip the 15-min Pro cooldown AND the probe
    // short-circuit if this were treated as incremental — so proving it fetches
    // the whole library proves it restarted the backfill and bypassed cooldown.
    setup({
      profile: profile({
        last_sync_at: ago(1 * MINUTE),
        last_sync_cursor: 't1',
        sync_resume_token: null,
        backfill_complete: false,
      }),
      subscription: PRO,
      bookmarkCount: 50,
    });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bookmarksFetched).toBe(300); // full re-paginate, not a probe
    expect(result.postsRead).toBe(300);
    // The completed run marks the import done so the next sync goes incremental.
    expect(currentDb.updatesFor('profiles').at(-1)).toMatchObject({ backfill_complete: true });
  });
});

// =========================================================================
// (c1) Wipe and re-import — DELETE /api/bookmarks keeps last_sync_at and
// clears backfill_complete, so the next sync is a `restart` into an empty
// library. Free waits out its cooldown for that; nothing else changes.
// =========================================================================
describe('re-import after a library wipe', () => {
  /** The profile DELETE /api/bookmarks leaves behind. */
  const wiped = (lastSyncAgoMs: number) =>
    profile({
      last_sync_at: ago(lastSyncAgoMs),
      last_sync_cursor: null,
      sync_resume_token: null,
      backfill_complete: false,
      bookmarks_count: 0,
    });

  it('holds a Free re-import to the cooldown, reading nothing from X', async () => {
    const db = setup({ profile: wiped(2 * HOUR), subscription: null, bookmarkCount: 0 });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('cooldown');
    expect(result.upgrade).toBe(true);
    expect(result.retryAfter).toBeGreaterThan(17 * 3600);
    expect(client.postsRead).toBe(0);
    expect(db.rpc('upsert_bookmarks')).toHaveLength(0);
  });

  it('lets Free re-import its newest 200 once the cooldown has passed', async () => {
    setup({ profile: wiped(21 * HOUR), subscription: null, bookmarkCount: 0 });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // A full re-import from the top, not a 1-post probe.
    expect(result.bookmarksFetched).toBe(200);
    expect(result.postsRead).toBe(200);
    expect(currentDb.updatesFor('profiles').at(-1)).toMatchObject({ backfill_complete: true });
  });

  it('does not hold Pro: a wiped Pro library re-imports right away', async () => {
    setup({ profile: wiped(2 * MINUTE), subscription: PRO, bookmarkCount: 0 });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(true);
    expect(result.ok && result.bookmarksFetched).toBe(300);
  });

  it('still never holds a Free import that was interrupted part-way (it has bookmarks)', async () => {
    setup({
      profile: profile({ last_sync_at: ago(1 * MINUTE), last_sync_cursor: 't1', backfill_complete: false, bookmarks_count: 50 }),
      subscription: null,
      bookmarkCount: 50,
    });

    const result = await run(new FakeXClient(tweets(300)));

    expect(result.ok).toBe(true);
    expect(result.ok && result.postsRead).toBeGreaterThan(1);
  });

  it('still never holds a genuine first import', async () => {
    setup({ profile: profile({ last_sync_at: null, backfill_complete: false }), subscription: null, bookmarkCount: 0 });
    const result = await run(new FakeXClient(tweets(300)));
    expect(result.ok && result.isFirstSync).toBe(true);
    expect(result.ok && result.bookmarksFetched).toBe(200);
  });
});

// =========================================================================
// (c2) Library ceiling — how much the plan stores, independent of flow rate
// =========================================================================
describe('library ceiling', () => {
  it('refuses a Pro sync only past the hidden overflow buffer (10,000 + 100)', async () => {
    setup({
      profile: profile({
        last_sync_cursor: 't1',
        last_sync_at: ago(2 * HOUR),
        // At exactly the advertised limit a sync still runs (the buffer
        // absorbs it and eviction trims after); the refusal is at 10,100 —
        // meaning everything over 10,000 is user-touched and unevictable.
        bookmarks_count: 10_100,
      }),
      subscription: PRO,
      bookmarkCount: 10_100,
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('library_limit');
    expect(result.status).toBe(429);
    // Pro is the top plan: there is nothing to upgrade to.
    expect(result.upgrade).toBe(false);
    // Refused before spending anything, not after paginating.
    expect(client.postsRead).toBe(0);
  });

  it('refuses Free past 200 + buffer and points at Pro', async () => {
    setup({
      profile: profile({ last_sync_cursor: 't1', last_sync_at: ago(2 * DAY), bookmarks_count: 300 }),
      subscription: null,
      bookmarkCount: 300,
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('library_limit');
    expect(result.upgrade).toBe(true);
    expect(result.error).toContain('200 Free keeps');
    expect(result.error).toContain('Pro');
    expect(client.postsRead).toBe(0);
  });

  it('caps a run to the remaining headroom including the buffer', async () => {
    setup({
      // 5 advertised slots left, but the hidden buffer stretches headroom to
      // 10,100 - 9,995 = 105; eviction is what brings the library back to 10,000.
      profile: profile({ last_sync_at: null, bookmarks_count: 9_995 }),
      subscription: PRO,
      bookmarkCount: 9_995,
    });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(true);
    expect(result.ok && result.bookmarksFetched).toBe(105);
  });

  it('evicts overflow back to the advertised limit after a completed sync', async () => {
    const db = setup({
      profile: profile({ last_sync_at: null, bookmarks_count: 9_995 }),
      subscription: PRO,
      bookmarkCount: 9_995,
    });

    const result = await run(new FakeXClient(tweets(50)));

    expect(result.ok).toBe(true);
    const evictions = db.rpc('evict_overflow_bookmarks');
    expect(evictions).toHaveLength(1);
    // Trims to the ADVERTISED limit — the buffer stays invisible.
    expect(evictions[0].params).toMatchObject({ p_user_id: USER, p_keep: 10_000 });
  });

  it('does not evict when nothing was imported', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't1', bookmarks_count: 550 }),
      subscription: PRO,
      bookmarkCount: 550,
      probeTweetKnown: true,
    });

    const result = await run(new FakeXClient(tweets(1)));

    expect(result.ok).toBe(true);
    expect(db.rpc('evict_overflow_bookmarks')).toHaveLength(0);
  });

});

// =========================================================================
// (d) Fair-use ceiling
// =========================================================================
describe('fair-use ceiling', () => {
  it('refuses to spend once posts_read reaches the monthly ceiling', async () => {
    setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      syncUsage: { bookmarks_synced: 400, posts_read: FAIR_USE_MONTHLY_POST_READS },
      bookmarkCount: 400,
    });
    const client = new FakeXClient(tweets(50));

    const result = await run(client);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('fair_use_limit');
    expect(result.status).toBe(429);
    // Not even the probe.
    expect(client.postsRead).toBe(0);
  });

  it('allows a sync one post below the ceiling', async () => {
    setup({
      profile: profile({ last_sync_cursor: 't1' }),
      subscription: PRO,
      syncUsage: { bookmarks_synced: 40, posts_read: FAIR_USE_MONTHLY_POST_READS - 1 },
      bookmarkCount: 40,
    });
    const client = new FakeXClient(tweets(50));

    const result = await run(client);

    expect(result.ok).toBe(true);
    expect(client.postsRead).toBe(1);
  });

  it('bounds Free backfills too — wiping and re-importing cannot spend past it', async () => {
    // A first-sync backfill skips the cooldown and the daily cap, so this is
    // the guard that stops a Free account from re-importing in a loop.
    setup({
      profile: profile({ last_sync_at: null }),
      subscription: null,
      syncUsage: { bookmarks_synced: 0, posts_read: FAIR_USE_MONTHLY_POST_READS },
      bookmarkCount: 0,
    });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe('fair_use_limit');
    expect(client.postsRead).toBe(0);
  });

  it('is 5,000 posts on every plan — an abuse guard, not a tier', () => {
    expect(FAIR_USE_MONTHLY_POST_READS).toBe(5000);
  });
});

// =========================================================================
// (e) Cooldowns
// =========================================================================
describe('sync cooldown', () => {
  it('holds Free to a once-a-day re-sync and offers Pro', async () => {
    setup({
      profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }),
      subscription: null,
      bookmarkCount: 10,
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('cooldown');
    expect(result.status).toBe(429);
    expect(result.upgrade).toBe(true);
    // 20h cooldown, 2h in.
    expect(result.retryAfter).toBeGreaterThan(17 * 3600);
    expect(result.retryAfter).toBeLessThanOrEqual(18 * 3600);
    expect(result.error).toMatch(/Free syncs once a day/);
    expect(result.error).toMatch(/18 hours/);
    expect(result.error).toMatch(/Pro syncs every 15 minutes/);
    expect(client.postsRead).toBe(0);
  });

  it('lets Free sync again the next day, and an idle re-sync costs exactly 1 post read', async () => {
    setup({
      profile: profile({ last_sync_at: ago(21 * HOUR), last_sync_cursor: 't1', bookmarks_count: 200 }),
      subscription: null,
      bookmarkCount: 200,
    });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok).toBe(true);
    expect(result.ok && result.probeSkip).toBe(true);
    expect(client.postsRead).toBe(1);
    expect(client.generatorRuns).toBe(0);
  });

  it('holds Pro to 15 minutes and does not offer an upgrade', async () => {
    setup({
      profile: profile({ last_sync_at: ago(5 * MINUTE), last_sync_cursor: 't1' }),
      subscription: PRO,
      bookmarkCount: 10,
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('cooldown');
    expect(result.upgrade).toBe(false);
    expect(result.retryAfter).toBeGreaterThan(9 * 60);
    expect(result.retryAfter).toBeLessThanOrEqual(10 * 60);
  });

  it('lets Pro sync again after 15 minutes, where Free still waits', async () => {
    setup({
      profile: profile({ last_sync_at: ago(20 * MINUTE), last_sync_cursor: 't1' }),
      subscription: PRO,
      bookmarkCount: 10,
    });

    const result = await run(new FakeXClient(tweets(10)));
    expect(result.ok).toBe(true);

    setup({
      profile: profile({ last_sync_at: ago(20 * MINUTE), last_sync_cursor: 't1' }),
      subscription: null,
      bookmarkCount: 10,
    });
    const freeResult = await run(new FakeXClient(tweets(10)));
    expect(freeResult.ok).toBe(false);
    expect(!freeResult.ok && freeResult.code).toBe('cooldown');
  });

  it('never refuses the API path for a paid plan — every legacy paid row syncs as Pro', async () => {
    // Premium used to be extension-only. A paying user who signs in fresh must
    // see bookmarks without installing anything.
    for (const plan_tier of ['pro_monthly', 'pro_annual', 'premium_monthly', 'premium_annual']) {
      const db = setup({
        profile: profile({ last_sync_at: null }),
        subscription: { plan_tier, status: 'active' },
        bookmarkCount: 0,
      });
      const client = new FakeXClient(tweets(300));

      const result = await run(client);

      expect(result.ok).toBe(true);
      // Past Free's 200: the Pro library applies.
      expect(result.ok && result.bookmarksFetched).toBe(300);
      expect(db.rpc('upsert_bookmarks').length).toBeGreaterThan(0);
    }
  });

  it('enforces the daily cap on manual syncs — counted from runs that completed today', async () => {
    // sync_jobs rows are deleted when a run ends, so the cap used to count
    // completed rows and always see 0. It now counts completed runs itself.
    const incremental = () =>
      setup({
        profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }),
        subscription: PRO,
        bookmarkCount: 10,
      });

    for (let i = 0; i < 10; i++) {
      incremental();
      const ok = await run(new FakeXClient(tweets(10)));
      expect(ok.ok).toBe(true);
    }

    incremental();
    const client = new FakeXClient(tweets(10));
    const result = await run(client);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe('daily_limit');
    expect(!result.ok && result.status).toBe(429);
    expect(client.postsRead).toBe(0);
  });

  it('does not count backfill slices or refused syncs toward the daily cap', async () => {
    // Nine completed incremental runs, plus backfills and refusals around them.
    for (let i = 0; i < 9; i++) {
      setup({ profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 10 });
      expect((await run(new FakeXClient(tweets(10)))).ok).toBe(true);
    }
    for (let i = 0; i < 3; i++) {
      setup({ profile: profile({ last_sync_at: null }), subscription: PRO, bookmarkCount: 0 });
      expect((await run(new FakeXClient(tweets(20)))).ok).toBe(true);
      setup({ profile: profile({ last_sync_at: ago(1 * MINUTE), last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 10 });
      expect(!(await run(new FakeXClient(tweets(10)))).ok).toBe(true); // cooldown
    }

    // The tenth completed run is still allowed; the eleventh is not.
    setup({ profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 10 });
    expect((await run(new FakeXClient(tweets(10)))).ok).toBe(true);
    setup({ profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 10 });
    const refused = await run(new FakeXClient(tweets(10)));
    expect(!refused.ok && refused.code).toBe('daily_limit');
  });

  it('gives a fresh allowance on a new (UTC) day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-04T23:00:00Z'));
      for (let i = 0; i < 10; i++) {
        setup({ profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 10 });
        await run(new FakeXClient(tweets(10)));
      }
      setup({ profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 10 });
      const refused = await run(new FakeXClient(tweets(10)));
      expect(!refused.ok && refused.code).toBe('daily_limit');

      vi.setSystemTime(new Date('2026-12-05T00:30:00Z'));
      setup({ profile: profile({ last_sync_at: ago(2 * HOUR), last_sync_cursor: 't1' }), subscription: PRO, bookmarkCount: 10 });
      expect((await run(new FakeXClient(tweets(10)))).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// =========================================================================
// (f) Resume token
// =========================================================================
describe('resume token', () => {
  it('bypasses the cooldown and starts pagination from the stored token', async () => {
    const db = setup({
      profile: profile({
        // Well inside Free's 7-day cooldown — a stranded backfill must not wait it out.
        last_sync_at: ago(1 * MINUTE),
        sync_resume_token: 'cur-100',
        sync_resume_token_at: ago(1 * MINUTE),
        last_sync_cursor: 't1',
      }),
      subscription: null,
      bookmarkCount: 100,
    });
    const client = new FakeXClient(tweets(120));

    const result = await run(client);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // No probe — a resume continues the first-sync contract.
    expect(client.calls.every((c) => c.via === 'paginate')).toBe(true);
    expect(client.calls[0].paginationToken).toBe('cur-100');

    expect(result.bookmarksFetched).toBe(20);
    expect(result.postsRead).toBe(20);
    expect(result.resumable).toBe(false);
    // Backfill reads do not consume the monthly new-bookmark allowance.
    expect(db.rpc('increment_sync_usage')[0].params).toMatchObject({
      p_count: 0,
      p_posts_read: 20,
    });
    // The backfill finished, so the token is cleared.
    expect(db.updatesFor('profiles').at(-1)).toMatchObject({ sync_resume_token: null });
  });

  /**
   * A resumed backfill starts mid-library, so its first page does NOT hold the
   * newest bookmark. Adopting it as `last_sync_cursor` would point every later
   * incremental sync's probe at a tweet ~N pages deep: the probe would never
   * match, and the boundary search would never reach it within
   * INCREMENTAL_MAX_PAGES either — so every subsequent sync would paginate at
   * full cost, forever. The cursor recorded by the interrupted run must survive.
   */
  it('preserves last_sync_cursor across a resumed backfill', async () => {
    const db = setup({
      profile: profile({
        last_sync_at: ago(1 * MINUTE),
        sync_resume_token: 'cur-100',
        sync_resume_token_at: ago(1 * MINUTE),
        // The interrupted first run correctly recorded the newest tweet.
        last_sync_cursor: 't1',
      }),
      subscription: PRO,
      bookmarkCount: 100,
    });
    const client = new FakeXClient(tweets(120));

    await run(client);

    const written = db.updatesFor('profiles').at(-1)?.last_sync_cursor;
    expect(written).toBe('t1');
    expect(written).not.toBe('t101');
  });

  /**
   * X expires pagination cursors. Resuming with a dead one fails the same way
   * every time, and because a resume waives the cooldown the user would be
   * trapped retrying it — so an aged-out token is dropped and the backfill
   * restarts from the top instead.
   */
  it('discards a resume token older than the max age and restarts the backfill', async () => {
    const db = setup({
      profile: profile({
        last_sync_at: ago(2 * 60 * MINUTE),
        sync_resume_token: 'cur-100',
        sync_resume_token_at: ago(3 * 60 * MINUTE),
        last_sync_cursor: 't1',
      }),
      subscription: PRO,
      bookmarkCount: 100,
    });
    const client = new FakeXClient(tweets(120));

    const result = await run(client);

    expect(result.ok).toBe(true);
    // Pagination restarted at the top rather than at the stale cursor.
    expect(client.calls[0].paginationToken).toBeUndefined();
    // The dead token was cleared before the run began.
    expect(
      db.updatesFor('profiles').some((u) => u.sync_resume_token === null)
    ).toBe(true);
  });
});

// =========================================================================
// (g) Resumable pagination
// =========================================================================
describe('resumable backfill', () => {
  it('reports resumable and stores the token when pagination stops with one in hand', async () => {
    const db = setup({
      profile: profile({ last_sync_at: null }),
      subscription: PRO,
      bookmarkCount: 0,
    });
    const client = new FakeXClient(tweets(300));

    // A time budget too small to survive the inter-page delay: pagination stops
    // after page 1 with next_token still available.
    const result = await run(client, { timeBudgetMs: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.pagesFetched).toBe(1);
    expect(result.bookmarksFetched).toBe(50);
    expect(result.resumable).toBe(true);
    // Stopping early is not the API wall.
    expect(result.depthLimitHit).toBe(false);
    expect(db.updatesFor('profiles').at(-1)).toMatchObject({ sync_resume_token: 'cur-50' });
  });

  it('is not resumable when pagination ran to the end', async () => {
    const db = setup({
      profile: profile({ last_sync_at: null }),
      subscription: PRO,
      bookmarkCount: 0,
    });
    const client = new FakeXClient(tweets(80));

    const result = await run(client);

    expect(result.ok && result.resumable).toBe(false);
    expect(db.updatesFor('profiles').at(-1)).toMatchObject({ sync_resume_token: null });
  });
});

// =========================================================================
// (h) Depth limit (X's ~800 wall)
// =========================================================================
describe('API depth limit', () => {
  it('does NOT flag depthLimitHit for a small library that simply ran out', async () => {
    const db = setup({
      profile: profile({ last_sync_at: null }),
      subscription: PRO,
      bookmarkCount: 200,
    });
    const client = new FakeXClient(tweets(200));

    const result = await run(client);

    expect(result.ok && result.depthLimitHit).toBe(false);
    expect(db.updatesFor('profiles').at(-1)).not.toHaveProperty('api_depth_limit_hit');
  });

  it('does NOT flag depthLimitHit on a boundary stop', async () => {
    setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      bookmarkCount: 900, // deep library, but this is an incremental sync
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok && result.earlyStop).toBe(true);
    expect(result.ok && result.depthLimitHit).toBe(false);
  });

  it('does NOT flag depthLimitHit on a cap hit', async () => {
    setup({
      profile: profile({ last_sync_at: null }),
      subscription: null, // free, capped at its 200-bookmark library
      bookmarkCount: 900,
    });
    const client = new FakeXClient(tweets(300));

    const result = await run(client);

    expect(result.ok && result.bookmarksFetched).toBe(200);
    expect(result.ok && result.depthLimitHit).toBe(false);
  });

  it('does NOT flag depthLimitHit when the run stopped early with a token in hand', async () => {
    setup({
      profile: profile({ last_sync_at: null }),
      subscription: PRO,
      bookmarkCount: 900,
    });
    const client = new FakeXClient(tweets(850));

    const result = await run(client, { timeBudgetMs: 1 });

    expect(result.ok && result.resumable).toBe(true);
    expect(result.ok && result.depthLimitHit).toBe(false);
  });
});

// =========================================================================
// Guard rails and failure handling
// =========================================================================
describe('guard rails', () => {
  it('fails cleanly when the profile is missing', async () => {
    setup({ profile: null });
    const result = await run(new FakeXClient(tweets(10)));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe('profile_not_found');
    expect(!result.ok && result.status).toBe(404);
  });

  it('fails cleanly when no X account is connected', async () => {
    setup({ profile: profile({ x_access_token_encrypted: null }) });
    const result = await run(new FakeXClient(tweets(10)));

    expect(!result.ok && result.code).toBe('no_x_account');
  });

  it('refuses to start while another sync is running', async () => {
    setup({
      profile: profile({ last_sync_cursor: 't1' }),
      subscription: PRO,
      runningSyncJob: { id: 'job-running', started_at: new Date().toISOString() },
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(!result.ok && result.code).toBe('sync_in_progress');
    expect(!result.ok && result.status).toBe(409);
    expect(client.postsRead).toBe(0);
  });

  it('clears a stale running job and proceeds', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't1' }),
      subscription: PRO,
      runningSyncJob: { id: 'job-stale', started_at: ago(30 * MINUTE) },
      bookmarkCount: 10,
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok).toBe(true);
    // Stale row is deleted (was: updated to status=failed). Terminal rows
    // are no longer kept — the row's only job was holding the concurrency
    // slot; a stale row that no engine owns is just log noise.
    const staleDelete = db.deletesFor('sync_jobs').find((d) =>
      d.filter.some((op) => op.m === 'eq' && op.args[0] === 'id' && op.args[1] === 'job-stale')
    );
    expect(staleDelete).toBeTruthy();
  });

  it('bills for posts already read when the write fails mid-sync', async () => {
    const db = setup({
      profile: profile({ last_sync_cursor: 't5' }),
      subscription: PRO,
      bookmarkCount: 6,
      upsertError: { message: 'deadlock detected' },
    });
    const client = new FakeXClient(tweets(10));

    const result = await run(client);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe('failed');
    // Those posts cost money whether or not the write landed.
    expect(db.rpc('increment_sync_usage')[0].params).toMatchObject({
      p_count: 0,
      p_posts_read: 6, // probe + one 5-post page
    });
    // Failed row is deleted (was: updated to status=failed). The error log keeps
    // the diagnostic; the DB row would only be log noise.
    expect(db.deletesFor('sync_jobs').length).toBeGreaterThan(0);
  });

  it('writes in batches of 100', async () => {
    const db = setup({
      profile: profile({ last_sync_at: null }),
      subscription: PRO,
      bookmarkCount: 0,
    });
    const client = new FakeXClient(tweets(250));

    await run(client);

    const batches = db.rpc('upsert_bookmarks');
    expect(batches).toHaveLength(3);
    expect((batches[0].params.p_bookmarks as unknown[]).length).toBe(100);
    expect((batches[2].params.p_bookmarks as unknown[]).length).toBe(50);
  });

  it('never puts user_id inside the bookmark payload', async () => {
    const db = setup({
      profile: profile({ last_sync_at: null }),
      subscription: PRO,
      bookmarkCount: 0,
    });

    await run(new FakeXClient(tweets(5)));

    const [batch] = db.rpc('upsert_bookmarks');
    expect(batch.params.p_user_id).toBe(USER);
    for (const row of batch.params.p_bookmarks as Array<Record<string, unknown>>) {
      expect('user_id' in row).toBe(false);
    }
  });
});
