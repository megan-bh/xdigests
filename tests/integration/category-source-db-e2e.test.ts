// @vitest-environment node
/**
 * END-TO-END: categorization -> filing -> eviction against a REAL Postgres,
 * served by the REAL PostgREST, through the app's own code paths.
 *
 * What is real: `categorizeUncategorized` (src/lib/ai/categorize.ts), the
 * PATCH and bulk routes, supabase-js / @supabase/ssr query builders,
 * PostgREST v14.1 (prod's version), RLS policies, triggers, FKs, and the
 * `upsert_bookmarks` / `link_bookmark_entities` / `evict_overflow_bookmarks`
 * functions. The schema is a production catalog dump
 * (tests/fixtures/category-db-e2e-schema.sql) with migration
 * 20261110000000_category_source.sql applied verbatim on top.
 *
 * What is mocked: the OpenAI client (deterministic classifications), GoTrue's
 * getUser (the user client still carries a real `authenticated` JWT, so RLS is
 * enforced by Postgres), and next/cache revalidateTag.
 *
 * Opt-in: needs the stack from `scripts/category-db-e2e.sh`. Without
 * CATEGORY_DB_E2E_URL the whole file is skipped, so the normal suite stays
 * green on machines without Postgres.
 *
 * See docs/state-machines.md #11 ("Filing source").
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { BookmarkRecord } from '@/lib/x-api/transform';
import { getTierLimits } from '@/lib/plans';

const REST_URL = process.env.CATEGORY_DB_E2E_URL;
const JWT_SECRET = process.env.CATEGORY_DB_E2E_JWT_SECRET ?? '';
const PG_URL = process.env.CATEGORY_DB_E2E_PG ?? '';
const PSQL = process.env.CATEGORY_DB_E2E_PSQL || 'psql';
const ROOT = path.resolve(__dirname, '../..');
const NEW_MIGRATION = path.join(ROOT, 'supabase/archive/20261110000000_category_source.sql');
const OLD_MIGRATION = path.join(ROOT, 'supabase/archive/20260731000000_evict_overflow.sql');

// ---------------------------------------------------------------- mocks ----

type Client = {
  from: (table: string) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
  rpc: (fn: string, args?: Record<string, unknown>) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
  auth: { getUser: () => Promise<{ data: { user: { id: string } | null }; error: null }> };
};

const h = vi.hoisted(() => ({
  admin: null as unknown,
  user: null as unknown,
  /** Runs inside the "LLM call", i.e. while categorize has rows in flight. */
  onLlmCall: null as null | (() => Promise<void>),
  llmCalls: 0,
  llmBookmarks: 0,
}));

vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => h.admin,
  createClient: async () => h.user,
}));

// The routes revalidate the sidebar cache after a write; there is no Next
// request context here, so make it a no-op rather than a caught throw.
vi.mock('next/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/cache')>()),
  revalidateTag: () => {},
}));

// The only LLM seam: categorize.ts calls chat() from the shared AI client.
vi.mock('@/lib/ai/client', () => ({
  chat: async (params: { messages: { content: string }[] }) => {
    h.llmCalls++;
    const prompt = params.messages[0].content;
    if (h.onLlmCall) await h.onLlmCall();
    const lines = [...prompt.matchAll(/^\[(\d+)\] \[[^\]]*\] @\S+: (.*)$/gm)];
    let body: unknown;
    if (lines.length > 0) {
      h.llmBookmarks += lines.length;
      body = {
        results: lines.map((m) => ({ index: Number(m[1]), ...classify(m[2]) })),
      };
    } else {
      // categorizeSingle fallback prompt
      const t = classify(prompt);
      body = { category: t.category, tags: t.tags, summary: t.summary };
    }
    return { choices: [{ message: { content: JSON.stringify(body) } }], usage: { total_tokens: 1 } };
  },
}));

// ------------------------------------------------------- deterministic LLM ----

const TOPICS = {
  ai: {
    phrase: 'Benchmark harness for LLM evals with Claude Code',
    category: 'AI & Machine Learning',
    subcategory: 'LLMs',
    tags: ['llm', 'evals'],
    entities: [{ name: 'Claude Code', type: 'tool' }],
  },
  design: {
    phrase: 'Typography grids for product design',
    category: 'Design and UX', // near-miss on purpose: resolveCategory maps it
    subcategory: null,
    tags: ['typography'],
    entities: [],
  },
  finance: {
    phrase: 'Index fund rebalancing and options hedging',
    category: 'Finance & Trading',
    subcategory: null,
    tags: ['investing'],
    entities: [],
  },
  tech: {
    phrase: 'Postgres partial indexes and the query planner',
    category: 'Tech & Programming',
    subcategory: null,
    tags: ['postgres'],
    entities: [{ name: 'PostgreSQL', type: 'tool' }],
  },
} as const;
type Topic = keyof typeof TOPICS;
const RESOLVED: Record<Topic, string> = {
  ai: 'AI & Machine Learning',
  design: 'Design & UX',
  finance: 'Finance & Trading',
  tech: 'Tech & Programming',
};

function classify(text: string) {
  const t = Object.values(TOPICS).find((x) => text.includes(x.phrase));
  if (!t) throw new Error(`mock LLM got an unexpected bookmark: ${text.slice(0, 80)}`);
  return {
    category: t.category,
    subcategory: t.subcategory,
    tags: [...t.tags],
    summary: `About ${t.tags[0]}`,
    readTime: '<2min',
    entities: [...t.entities],
  };
}

// --------------------------------------------------------------- stack ----

const GATEWAY = 'http://supabase.e2e.invalid';

function signJwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const data = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ iat: now, exp: now + 3600, ...claims })}`;
  return `${data}.${createHmac('sha256', JWT_SECRET).update(data).digest('base64url')}`;
}

function psql(args: string[]): string {
  return execFileSync(PSQL, [PG_URL, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// --------------------------------------------------------------- scenario ----

const PLAN = 'pro_monthly' as const;
const KEEP = getTierLimits(PLAN).libraryLimit; // the advertised cap the sync evicts to
const FRESH = 40; // one sync's worth of new bookmarks (< LIBRARY_OVERFLOW_BUFFER)
const T0 = Date.parse('2026-01-01T00:00:00Z');

/**
 * Index layout of the "old" library (0 = oldest). Every protected row sits at
 * the OLD end, so an eviction that ignored a protection would take it first.
 */
const LEGACY = [0, 1, 2, 3, 4]; //        filed by pre-column code: source NULL
const USER_PENDING = [5, 6, 7, 8, 9]; //  PATCH-filed while still pending (b)
const STARRED = [10, 11, 12];
const ARCHIVED = [13, 14, 15];
const ANNOTATED = [16, 17, 18];
const BULK_FILED = [19, 20, 21, 22, 23]; // bulk set_category after the AI pass (c)
const FIRST_UNPROTECTED = 24; //          24..KEEP-1: AI-filed, untouched
const PROTECTED = [...LEGACY, ...USER_PENDING, ...STARRED, ...ARCHIVED, ...ANNOTATED, ...BULK_FILED];

const topicOf = (i: number): Topic =>
  i < FIRST_UNPROTECTED ? 'ai' : (['ai', 'design', 'finance', 'tech'] as const)[i % 4];

function record(tag: string, kind: 'old' | 'fresh', i: number, topic: Topic): BookmarkRecord {
  const at = new Date(kind === 'old' ? T0 + i * 60_000 : T0 + 30 * 86_400_000 + i * 60_000).toISOString();
  const tweetId = `${tag}-${kind}-${String(i).padStart(4, '0')}`;
  return {
    tweet_id: tweetId,
    author_id: 'a1',
    author_username: 'e2e_author',
    author_name: 'E2E Author',
    author_avatar_url: null,
    content: `${TOPICS[topic].phrase} (${tweetId})`,
    tweet_url: `https://x.com/e2e_author/status/${tweetId}`,
    tweet_created_at: at,
    bookmarked_at: at,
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
  };
}

interface Row {
  id: string;
  tweet_id: string;
  category: string | null;
  subcategory: string | null;
  tags: string[] | null;
  summary: string | null;
  user_category_id: string | null;
  user_subcategory_id: string | null;
  category_source: 'ai' | 'user' | null;
  is_starred: boolean;
  is_archived: boolean;
  user_notes: string | null;
}

describe.skipIf(!REST_URL)('category_source end-to-end (real Postgres + PostgREST)', () => {
  let admin: Client;
  let PATCH: (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
  let BULK: (req: NextRequest) => Promise<Response>;
  let categorizeUncategorized: (userId: string, limit?: number) => Promise<{ processed: number; errors: number }>;
  const restoreConsole: Array<() => void> = [];

  // ------------------------------------------------------------- helpers ----

  async function makeClient(key: string, bearer?: string): Promise<Client> {
    const { createServerClient } = await import('@supabase/ssr');
    const { fetch: realFetch } = await import('undici');
    // A two-route "gateway": /rest/v1/* -> the local PostgREST. Anything else
    // (GoTrue, storage, an accidental real Supabase URL) fails loudly.
    const gatewayFetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const prefix = `${GATEWAY}/rest/v1`;
      if (!url.startsWith(prefix)) throw new Error(`unexpected network call in e2e: ${url}`);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      return realFetch(REST_URL + url.slice(prefix.length), { ...(init as object), headers } as never);
    };
    // Same constructor production's createAdminClient/createClient use.
    return createServerClient(GATEWAY, key, {
      cookies: { getAll: () => [], setAll: () => {} },
      global: {
        fetch: gatewayFetch as unknown as typeof fetch,
        ...(bearer ? { headers: { Authorization: `Bearer ${bearer}` } } : {}),
      },
    }) as unknown as Client;
  }

  async function newUser(label: string) {
    const id = randomUUID();
    psql(['-c', `INSERT INTO auth.users (id) VALUES ('${id}')`]);
    const { error } = await admin.from('profiles').insert({ id, x_username: `e2e_${label}` });
    if (error) throw new Error(`profile insert: ${error.message}`);
    const rest = await makeClient(signJwt({ role: 'anon' }), signJwt({ role: 'authenticated', sub: id, aud: 'authenticated' }));
    const client: Client = {
      from: (t) => rest.from(t),
      rpc: (fn, args) => rest.rpc(fn, args),
      auth: { getUser: async () => ({ data: { user: { id } }, error: null }) },
    };
    return { id, tag: label, client };
  }
  type User = Awaited<ReturnType<typeof newUser>>;

  async function asUser<T>(user: User, fn: () => Promise<T>): Promise<T> {
    h.user = user.client;
    try {
      return await fn();
    } finally {
      h.user = null;
    }
  }

  const req = (body: unknown) =>
    new NextRequest('http://localhost/api/e2e', { method: 'POST', body: JSON.stringify(body) });

  async function patch(user: User, bookmarkId: string, body: Record<string, unknown>) {
    const res = await asUser(user, () => PATCH(req(body), { params: Promise.resolve({ id: bookmarkId }) }));
    expect(res.status, `PATCH ${JSON.stringify(body)}`).toBe(200);
    return res.json();
  }

  async function bulk(user: User, ids: string[], action: string, value?: string) {
    const res = await asUser(user, () => BULK(req({ ids, action, value })));
    expect(res.status, `bulk ${action}`).toBe(200);
    return res.json();
  }

  /** The canonical write path both importers use. */
  async function importRecords(user: User, records: BookmarkRecord[]) {
    let inserted = 0;
    for (let i = 0; i < records.length; i += 100) {
      const { data, error } = await admin.rpc('upsert_bookmarks', {
        p_user_id: user.id,
        p_bookmarks: records.slice(i, i + 100),
      });
      if (error) throw new Error(`upsert_bookmarks: ${error.message}`);
      inserted += data as number;
    }
    return inserted;
  }

  async function rows(user: User): Promise<Map<string, Row>> {
    const { data, error } = await admin
      .from('bookmarks')
      .select('id, tweet_id, category, subcategory, tags, summary, user_category_id, user_subcategory_id, category_source, is_starred, is_archived, user_notes')
      .eq('user_id', user.id)
      .order('bookmarked_at', { ascending: true });
    if (error) throw new Error(error.message);
    return new Map((data as Row[]).map((r) => [r.tweet_id, r]));
  }

  async function categories(user: User) {
    const { data, error } = await admin.from('categories').select('id, name, parent_id, is_auto').eq('user_id', user.id);
    if (error) throw new Error(error.message);
    return data as { id: string; name: string; parent_id: string | null; is_auto: boolean }[];
  }

  async function entityCount(user: User, normalized: string) {
    const { data: ent } = await admin
      .from('entities')
      .select('id, mention_count')
      .eq('user_id', user.id)
      .eq('normalized_name', normalized)
      .single();
    const { count } = await admin
      .from('bookmark_entities')
      .select('bookmark_id', { count: 'exact', head: true })
      .eq('entity_id', ent.id);
    return { mentionCount: ent.mention_count as number, links: count as number };
  }

  const oldId = (user: User, i: number) => `${user.tag}-old-${String(i).padStart(4, '0')}`;
  const freshId = (user: User, j: number) => `${user.tag}-fresh-${String(j).padStart(4, '0')}`;

  /**
   * Builds the at-cap library: KEEP old bookmarks (legacy-filed, user-filed
   * while pending, AI-filed by a real categorize pass, then starred / archived /
   * annotated / bulk-filed), then a sync's worth of FRESH, not-yet-categorized
   * imports on top. Exactly the state eviction runs in: the sync evicts before
   * the queued categorization of the new rows has happened.
   */
  async function buildAtCapLibrary(user: User) {
    const out = { categorize: { processed: 0, errors: 0 }, readingListId: '', legacyCatId: '' };

    expect(await importRecords(user, Array.from({ length: KEEP }, (_, i) => record(user.tag, 'old', i, topicOf(i))))).toBe(KEEP);
    let r = await rows(user);

    // Legacy writer (code that predates category_source): files the row and
    // records the AI text, but never sets the source.
    const { data: legacyCat } = await admin
      .from('categories')
      .insert({ user_id: user.id, name: 'Tech & Programming', color: '#3b82f6', is_auto: true })
      .select('id')
      .single();
    out.legacyCatId = legacyCat.id;
    const { error: legacyErr } = await admin
      .from('bookmarks')
      .update({ category: 'Tech & Programming', subcategory: null, tags: ['legacy'], summary: 'legacy', user_category_id: legacyCat.id })
      .in('id', LEGACY.map((i) => r.get(oldId(user, i))!.id));
    expect(legacyErr).toBeNull();

    // The user's own category, created through RLS as the user.
    const { data: rl, error: rlErr } = await user.client
      .from('categories')
      .insert({ user_id: user.id, name: 'Reading List', color: '#111111' })
      .select('id')
      .single();
    expect(rlErr).toBeNull();
    out.readingListId = rl.id;

    // (b) setup: filed by hand while classification is still pending.
    for (const i of USER_PENDING) await patch(user, r.get(oldId(user, i))!.id, { user_category_id: rl.id });

    out.categorize = await categorizeUncategorized(user.id);
    r = await rows(user);

    for (const i of STARRED) await patch(user, r.get(oldId(user, i))!.id, { is_starred: true });
    for (const i of ARCHIVED) await patch(user, r.get(oldId(user, i))!.id, { is_archived: true });
    for (const i of ANNOTATED) await patch(user, r.get(oldId(user, i))!.id, { user_notes: 'keep: cited in my essay' });
    await bulk(user, BULK_FILED.map((i) => r.get(oldId(user, i))!.id), 'set_category', rl.id);

    expect(await importRecords(user, Array.from({ length: FRESH }, (_, j) => record(user.tag, 'fresh', j, topicOf(j))))).toBe(FRESH);
    return out;
  }

  // --------------------------------------------------------------- setup ----

  beforeAll(async () => {
    for (const k of ['log', 'warn'] as const) {
      const spy = vi.spyOn(console, k).mockImplementation(() => {});
      restoreConsole.push(() => spy.mockRestore());
    }
    admin = await makeClient(signJwt({ role: 'service_role' }));
    h.admin = admin;
    ({ PATCH } = await import('@/app/api/bookmarks/[id]/route'));
    ({ POST: BULK } = await import('@/app/api/bookmarks/bulk/route'));
    ({ categorizeUncategorized } = await import('@/lib/ai/categorize'));
    // Sanity: the stack is the one we think it is.
    expect(psql(['-c', "SELECT count(*) FROM pg_constraint WHERE conname = 'bookmarks_category_source_check'"]).trim()).toBe('1');
  }, 60_000);

  afterAll(() => {
    restoreConsole.forEach((f) => f());
  });

  // ------------------------------------------------- (a) + (b) + (d) ----

  let A: User;
  let built: Awaited<ReturnType<typeof buildAtCapLibrary>>;
  let rowsA: Map<string, Row>;

  it('builds an at-cap library through the real write paths', async () => {
    A = await newUser('a');
    built = await buildAtCapLibrary(A);
    rowsA = await rows(A);
    expect(rowsA.size).toBe(KEEP + FRESH);
    // Every not-yet-categorized old row went through the LLM exactly once.
    expect(built.categorize).toEqual({ processed: KEEP - LEGACY.length, errors: 0 });
  }, 120_000);

  it('(a) categorizeUncategorized files fresh, unfiled bookmarks as category_source=ai', async () => {
    const cats = await categories(A);
    const top = new Map(cats.filter((c) => !c.parent_id).map((c) => [c.name, c]));
    const llms = cats.find((c) => c.name === 'LLMs')!;
    expect(llms.parent_id).toBe(top.get('AI & Machine Learning')!.id);
    // The legacy row's existing category was reused, not duplicated.
    expect(top.get('Tech & Programming')!.id).toBe(built.legacyCatId);

    const protectedByHand = new Set([...USER_PENDING, ...BULK_FILED]);
    let aiFiled = 0;
    for (let i = 0; i < KEEP; i++) {
      if (LEGACY.includes(i) || protectedByHand.has(i)) continue;
      const row = rowsA.get(oldId(A, i))!;
      const t = topicOf(i);
      expect(row.category_source, oldId(A, i)).toBe('ai');
      expect(row.category).toBe(RESOLVED[t]);
      expect(row.user_category_id).toBe(top.get(RESOLVED[t])!.id);
      expect(row.user_subcategory_id).toBe(t === 'ai' ? llms.id : null);
      expect(row.tags).toEqual([...TOPICS[t].tags]);
      aiFiled++;
    }
    expect(aiFiled).toBe(KEEP - LEGACY.length - USER_PENDING.length - BULK_FILED.length); // 485

    // Legacy rows were not re-classified and keep their unknown source.
    for (const i of LEGACY) {
      const row = rowsA.get(oldId(A, i))!;
      expect(row).toMatchObject({ category_source: null, user_category_id: built.legacyCatId, tags: ['legacy'] });
    }

    // Fresh imports are still pending (categorization of them is queued, not done).
    for (let j = 0; j < FRESH; j++) {
      expect(rowsA.get(freshId(A, j))).toMatchObject({ category: null, user_category_id: null, category_source: null });
    }

    // Entity links rode along, and mention_count (trigger-maintained) matches.
    const linkedAi = Array.from({ length: KEEP }, (_, i) => i).filter((i) => !LEGACY.includes(i) && topicOf(i) === 'ai').length;
    expect(await entityCount(A, 'claude code')).toEqual({ mentionCount: linkedAi, links: linkedAi });
  });

  it('(b) a bookmark filed by hand while pending keeps the user\'s filing after the AI pass', async () => {
    for (const i of USER_PENDING) {
      const row = rowsA.get(oldId(A, i))!;
      expect(row, oldId(A, i)).toMatchObject({
        category_source: 'user',
        user_category_id: built.readingListId,
        user_subcategory_id: null, // the AI would have filed it under AI & ML / LLMs
        category: 'AI & Machine Learning', // AI text/tags/summary were still added
        tags: ['llm', 'evals'],
        summary: 'About llm',
      });
    }
  });

  let rowsC: Row[] = [];

  it('(c) bulk set_category records source=user; remove_category clears it', async () => {
    for (const i of BULK_FILED) {
      expect(rowsA.get(oldId(A, i))).toMatchObject({ category_source: 'user', user_category_id: built.readingListId });
    }
    // remove + re-file on a scratch user so the at-cap library above stays intact.
    const C = await newUser('c');
    await importRecords(C, [0, 1, 2, 3].map((i) => record(C.tag, 'old', i, 'ai')));
    expect(await categorizeUncategorized(C.id)).toEqual({ processed: 4, errors: 0 });
    let r = await rows(C);
    const ids = [...r.values()].map((x) => x.id);
    expect([...r.values()].map((x) => x.category_source)).toEqual(['ai', 'ai', 'ai', 'ai']);
    const aiCat = [...r.values()][0].user_category_id;

    const { data: mine } = await C.client.from('categories').insert({ user_id: C.id, name: 'Mine', color: '#000000' }).select('id').single();
    expect(await bulk(C, ids.slice(0, 3), 'set_category', mine.id)).toEqual({ success: true, updated: 3 });
    r = await rows(C);
    expect([...r.values()].map((x) => [x.user_category_id, x.category_source])).toEqual([
      [mine.id, 'user'], [mine.id, 'user'], [mine.id, 'user'], [aiCat, 'ai'],
    ]);

    await bulk(C, ids.slice(0, 2), 'remove_category');
    r = await rows(C);
    expect([...r.values()].map((x) => [x.user_category_id, x.category_source])).toEqual([
      [null, null], [null, null], [mine.id, 'user'], [aiCat, 'ai'],
    ]);

    // RLS is real (the routes run under it): A's JWT cannot touch C's rows,
    // even without the routes' own user_id filter.
    const { error: rlsErr } = await A.client.from('bookmarks').update({ category_source: 'user' }).in('id', ids);
    expect(rlsErr).toBeNull();
    r = await rows(C);
    expect([...r.values()].map((x) => x.category_source)).toEqual([null, null, 'user', 'ai']);
    rowsC = [...r.values()];
  }, 60_000);

  // ------------------------------------------------- formerly known bugs ----
  // Both cases below were found by this suite and pinned as `it.fails` until
  // fixed (stale subcategory on manual filing; AI write racing a hand filing).
  // Pattern for the next one: assert the CORRECT behaviour in an `it.fails`,
  // keep its setup in a plain `it` so a broken setup can't masquerade as "the
  // bug is still there", and flip it to `it` with the fix.

  it('bulk set_category / remove_category clear the AI subcategory (was a known bug)', () => {
    // C's rows were AI-filed under AI & Machine Learning / LLMs. After the user
    // moved rows 0-2 to "Mine" (and then unfiled 0-1), user_subcategory_id
    // still points at LLMs — a child of a different parent, and on the
    // unfiled rows a "filed, unknown source" state eviction protects forever.
    expect(rowsC).toHaveLength(4);
    expect(rowsC.slice(0, 3).map((x) => x.user_subcategory_id)).toEqual([null, null, null]);
  });

  let raceRow: Row | undefined;
  let raceReadingList = '';

  it('race setup: the user files a pending bookmark while its classification is in flight', async () => {
    const D = await newUser('d');
    await importRecords(D, [0, 1, 2].map((i) => record(D.tag, 'old', i, 'ai')));
    const { data: rl } = await D.client.from('categories').insert({ user_id: D.id, name: 'Reading List', color: '#111111' }).select('id').single();
    raceReadingList = rl.id;
    const target = [...(await rows(D)).values()][0];
    let midFlight: Row | undefined;
    h.onLlmCall = async () => {
      h.onLlmCall = null;
      await patch(D, target.id, { user_category_id: rl.id });
      midFlight = (await rows(D)).get(target.tweet_id);
    };
    try {
      expect(await categorizeUncategorized(D.id)).toEqual({ processed: 3, errors: 0 });
    } finally {
      h.onLlmCall = null;
    }
    // The hand filing really landed in the DB before the AI's write.
    expect(midFlight).toMatchObject({ user_category_id: rl.id, category_source: 'user' });
    raceRow = (await rows(D)).get(target.tweet_id);
    expect(raceRow).toBeDefined();
  });

  it('FIXED: a hand filing made while the LLM call is in flight survives the AI write (source stays user)', () => {
    // categorize.ts used to decide "user filed?" from the SELECT snapshot taken
    // before the LLM call, then write the filing unconditionally by id. The
    // filing write is now filtered on the row's CURRENT source in the DB.
    expect(raceRow).toMatchObject({ user_category_id: raceReadingList, category_source: 'user' });
  });

  it('(d) evict_overflow_bookmarks (migration 20261110000000) at the plan cap evicts the oldest AI-filed rows, never fresh imports or protected rows', async () => {
    const { data: evicted, error } = await admin.rpc('evict_overflow_bookmarks', { p_user_id: A.id, p_keep: KEEP });
    expect(error).toBeNull();
    expect(evicted).toBe(FRESH);

    const after = await rows(A);
    expect(after.size).toBe(KEEP);
    for (let j = 0; j < FRESH; j++) expect(after.has(freshId(A, j)), freshId(A, j)).toBe(true);
    for (const i of PROTECTED) expect(after.has(oldId(A, i)), oldId(A, i)).toBe(true);
    // Victims are exactly the FRESH oldest unprotected rows — all AI-filed.
    const victims = Array.from({ length: FRESH }, (_, k) => FIRST_UNPROTECTED + k);
    for (const i of victims) {
      expect(after.has(oldId(A, i)), oldId(A, i)).toBe(false);
      expect(rowsA.get(oldId(A, i))!.category_source).toBe('ai');
    }
    for (let i = FIRST_UNPROTECTED + FRESH; i < KEEP; i++) expect(after.has(oldId(A, i))).toBe(true);

    // FK cascade + mention_count trigger kept entities consistent.
    const linkedAi = Array.from({ length: KEEP }, (_, i) => i).filter((i) => !LEGACY.includes(i) && topicOf(i) === 'ai');
    const remaining = linkedAi.filter((i) => !victims.includes(i)).length;
    expect(await entityCount(A, 'claude code')).toEqual({ mentionCount: remaining, links: remaining });
  });

  it('(e) the OLD eviction (migration 20260731000000) on the same scenario deletes the fresh imports', async () => {
    const B = await newUser('b');
    await buildAtCapLibrary(B);
    const before = await rows(B);
    expect(before.size).toBe(KEEP + FRESH);

    psql(['-f', OLD_MIGRATION]);
    try {
      const { data: evicted, error } = await admin.rpc('evict_overflow_bookmarks', { p_user_id: B.id, p_keep: KEEP });
      expect(error).toBeNull();
      expect(evicted).toBe(FRESH);
    } finally {
      psql(['-f', NEW_MIGRATION]); // restore the function under test
    }

    const after = await rows(B);
    expect(after.size).toBe(KEEP);
    const freshKept = Array.from({ length: FRESH }, (_, j) => freshId(B, j)).filter((t) => after.has(t)).length;
    const oldKept = Array.from({ length: KEEP }, (_, i) => oldId(B, i)).filter((t) => after.has(t)).length;
    // The bug: every just-imported bookmark is thrown away, every old AI-filed one kept.
    expect({ freshKept, oldKept }).toEqual({ freshKept: 0, oldKept: KEEP });
  }, 120_000);

  it('title-heal selects AI filings (and unfiled rows), never hand filings; the old filter matched nothing', async () => {
    const { findTitleHealCandidates, resetForRecategorization } = await import('@/lib/title-heal');
    const H = await newUser('heal');
    await importRecords(H, [0, 1, 2, 3].map((i) => record(H.tag, 'old', i, 'ai')));
    expect(await categorizeUncategorized(H.id)).toEqual({ processed: 4, errors: 0 });
    let r = await rows(H);
    const tweetIds = [...r.keys()];
    const ids = [...r.values()].map((x) => x.id);
    // Title-blind link posts: stored urls carry no title.
    const { error: urlErr } = await admin
      .from('bookmarks').update({ urls: [{ url: 'https://t.co/x' }] }).eq('user_id', H.id);
    expect(urlErr).toBeNull();
    // Row 3 is hand-filed by the user.
    const { data: mine } = await H.client.from('categories').insert({ user_id: H.id, name: 'Keep', color: '#000000' }).select('id').single();
    await bulk(H, [ids[3]], 'set_category', mine.id);

    // The filter the ingest route used before (proxy for "not hand-filed").
    const { data: oldMatch } = await admin
      .from('bookmarks').select('tweet_id')
      .eq('user_id', H.id).not('category', 'is', null).is('user_category_id', null).in('tweet_id', tweetIds);
    expect(oldMatch).toEqual([]); // every AI-filed row has user_category_id set

    const candidates = await findTitleHealCandidates(admin, H.id, tweetIds);
    expect(candidates.sort()).toEqual(tweetIds.slice(0, 3).sort());

    const { error: resetErr } = await resetForRecategorization(admin, H.id, tweetIds); // try all four
    expect(resetErr).toBeNull();
    r = await rows(H);
    const after = tweetIds.map((t) => [r.get(t)!.category === null, r.get(t)!.category_source]);
    expect(after).toEqual([[true, 'ai'], [true, 'ai'], [true, 'ai'], [false, 'user']]);
  }, 60_000);
});
