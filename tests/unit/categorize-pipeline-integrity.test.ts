import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression tests for two ways the categorize pipeline stranded rows:
 *
 *  1. ensureCategory returned null on 23505 (a concurrent run inserted the
 *     same `(user_id, parent_id, name)` first). The caller then wrote the AI
 *     text with no filing — out of the pending set (`category` set) and out
 *     of every category, permanently.
 *  2. `entities_extracted_at` was stamped when entities were NOT recorded:
 *     before a link that then failed, on the single-bookmark fallback (whose
 *     prompt never asks for entities), and — in the entity backfill — on the
 *     whole batch, including failed links and indices the model omitted.
 *     A stamped row is never looked at again.
 */

const state = vi.hoisted(() => ({
  client: null as unknown,
  create: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => state.client,
}));
vi.mock('@/lib/ai/client', () => ({
  chat: (...a: unknown[]) => state.create(...a),
}));
vi.mock('@/lib/metrics', () => ({
  recordCategorizationBacklog: vi.fn(),
}));

import { categorizeUncategorized, extractEntitiesForExisting, normalizeCategoryName } from '@/lib/ai/categorize';

// ── a tiny recording PostgREST fake ─────────────────────────────────────────
type Filter = [op: string, col: string, val: unknown];
interface Query {
  table: string;
  op: 'select' | 'insert' | 'update' | 'delete';
  payload?: Record<string, unknown>;
  filters: Filter[];
  head?: boolean;
}
type Handler = (q: Query) => { data?: unknown; error?: unknown; count?: number };

function makeClient(handler: Handler, rpc: (fn: string, args: Record<string, unknown>) => { error: unknown }) {
  const calls: Query[] = [];
  const builder = (q: Query) => {
    const run = () => {
      calls.push(q);
      return Promise.resolve({ data: null, error: null, ...handler(q) });
    };
    const b: Record<string, unknown> = {
      select: (_cols?: string, opts?: { head?: boolean }) => {
        if (q.op === 'select') q.head = !!opts?.head;
        return b;
      },
      insert: (p: Record<string, unknown>) => { q.op = 'insert'; q.payload = p; return b; },
      update: (p: Record<string, unknown>) => { q.op = 'update'; q.payload = p; return b; },
      eq: (c: string, v: unknown) => { q.filters.push(['eq', c, v]); return b; },
      or: (expr: string) => { q.filters.push(['or', expr, null]); return b; },
      is: (c: string, v: unknown) => { q.filters.push(['is', c, v]); return b; },
      in: (c: string, v: unknown) => { q.filters.push(['in', c, v]); return b; },
      limit: () => b,
      single: run,
      maybeSingle: run,
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => run().then(res, rej),
    };
    return b;
  };
  return {
    calls,
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => rpc(fn, args)),
    from: (table: string) =>
      builder({ table, op: 'select', filters: [] }),
  };
}

/** Evaluates the `.or('col.is.null,col.eq.x')` shapes categorize.ts uses. */
function matchesOr(row: Record<string, unknown>, expr: string): boolean {
  return expr.split(',').some((term) => {
    const [col, op, val] = term.split('.');
    if (op === 'is' && val === 'null') return row[col] == null;
    if (op === 'eq') return row[col] === val;
    throw new Error(`fake: unsupported or-term ${term}`);
  });
}

/** No suppressions unless a test says otherwise. */
function suppressionsTable(names: string[] | { error: unknown } = []) {
  return (q: Query) => {
    if ('error' in names) return { error: names.error };
    const wanted = filterVal(q, 'eq', 'normalized_name');
    const rows = names.map((normalized_name) => ({ normalized_name }));
    return wanted === undefined ? { data: rows } : { data: rows.find((r) => r.normalized_name === wanted) ?? null };
  };
}

const has = (q: Query, op: string, col: string) => q.filters.some(([o, c]) => o === op && c === col);
const filterVal = (q: Query, op: string, col: string) => q.filters.find(([o, c]) => o === op && c === col)?.[2];

function llmReply(results: unknown[]) {
  return { choices: [{ message: { content: JSON.stringify({ results }) } }], usage: { total_tokens: 1 } };
}

/** Pending bookmarks that leave the pending set once `category` is written. */
function bookmarkTable(rows: Array<Record<string, unknown>>) {
  return (q: Query) => {
    if (q.op === 'select' && q.head) return { count: rows.filter((r) => r.category == null).length };
    // Copies, like a real DB: a later change to the row must not leak into
    // the snapshot the pipeline already read.
    if (q.op === 'select') return { data: rows.filter((r) => r.category == null).map((r) => ({ ...r })) };
    if (q.op === 'update' && has(q, 'eq', 'id')) {
      const row = rows.find((r) => r.id === filterVal(q, 'eq', 'id'));
      const or = q.filters.find(([op]) => op === 'or');
      if (row && (!or || matchesOr(row, or[1]))) Object.assign(row, q.payload);
      return {};
    }
    return {};
  };
}

const bookmarkUpdates = (calls: Query[]) =>
  calls.filter((q) => q.table === 'bookmarks' && q.op === 'update' && has(q, 'eq', 'id'));
/** Every column written to one bookmark, across however many updates. */
const written = (calls: Query[], id = 'b1') =>
  Object.assign({}, ...bookmarkUpdates(calls).filter((q) => filterVal(q, 'eq', 'id') === id).map((q) => q.payload));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ensureCategory under a concurrent insert (23505)', () => {
  it("files the bookmark under the winner's category instead of stranding it", async () => {
    let inserted = false;
    const rows = [{ id: 'b1', content: 'postgres tips', author_username: 'a', category: null, category_source: null }];
    const bookmarks = bookmarkTable(rows);
    const client = makeClient(
      (q) => {
        if (q.table === 'category_suppressions') return suppressionsTable()(q);
        if (q.table === 'categories') {
          if (q.op === 'insert') {
            inserted = true;
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          }
          // Not there on our first look; the concurrent run's row is there after.
          return inserted ? { data: { id: 'cat-winner' } } : { data: null };
        }
        return bookmarks(q);
      },
      () => ({ error: null })
    );
    state.client = client;
    state.create = vi.fn().mockResolvedValue(
      llmReply([{ index: 0, category: 'Tech & Programming', subcategory: null, tags: ['db'], summary: 's', readTime: '<2min', entities: [] }])
    );

    await categorizeUncategorized('user-1');

    expect(written(client.calls)).toMatchObject({ category: 'Tech & Programming', user_category_id: 'cat-winner' });
    expect(rows[0]).toMatchObject({ user_category_id: 'cat-winner', category_source: 'ai' });
  });
});

describe('entities_extracted_at in categorizeUncategorized', () => {
  function setup(opts: { entities: unknown[]; linkError?: unknown; omitFromBatch?: boolean }) {
    const rows = [{ id: 'b1', content: 'Claude Code is great', author_username: 'a', category: null, category_source: null }];
    const bookmarks = bookmarkTable(rows);
    const client = makeClient(
      (q) =>
        q.table === 'category_suppressions'
          ? suppressionsTable()(q)
          : q.table === 'categories'
            ? { data: { id: 'cat-1' } }
            : bookmarks(q),
      () => ({ error: opts.linkError ?? null })
    );
    state.client = client;
    const item = { index: 0, category: 'AI & Machine Learning', subcategory: null, tags: [], summary: 's', readTime: '<2min', entities: opts.entities };
    state.create = vi.fn().mockResolvedValueOnce(llmReply(opts.omitFromBatch ? [] : [item]));
    // categorizeSingle fallback reply (no entities field — its prompt never asks)
    state.create.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ category: 'AI & Machine Learning', tags: [], summary: 's' }) } }],
      usage: { total_tokens: 1 },
    });
    return client;
  }

  it('is NOT stamped when linking the extracted entities failed', async () => {
    const client = setup({ entities: [{ name: 'Claude Code', type: 'tool' }], linkError: { message: 'rpc down' } });
    await categorizeUncategorized('user-1');

    expect(client.rpc).toHaveBeenCalledWith('link_bookmark_entities', expect.anything());
    expect(written(client.calls)).toMatchObject({ category: 'AI & Machine Learning' });
    expect(written(client.calls)).not.toHaveProperty('entities_extracted_at');
  });

  it('is NOT stamped by the single-bookmark fallback, which never asked for entities', async () => {
    const client = setup({ entities: [], omitFromBatch: true });
    await categorizeUncategorized('user-1');

    expect(written(client.calls)).toMatchObject({ category: 'AI & Machine Learning' });
    expect(written(client.calls)).not.toHaveProperty('entities_extracted_at');
  });

  it('is stamped once the entities are linked', async () => {
    const client = setup({ entities: [{ name: 'Claude Code', type: 'tool' }] });
    await categorizeUncategorized('user-1');
    expect(written(client.calls)).toHaveProperty('entities_extracted_at');
  });

  it('is stamped when the model genuinely found no entities', async () => {
    const client = setup({ entities: [] });
    await categorizeUncategorized('user-1');
    expect(client.rpc).not.toHaveBeenCalled();
    expect(written(client.calls)).toHaveProperty('entities_extracted_at');
  });
});

describe('entities_extracted_at in extractEntitiesForExisting', () => {
  it('stamps only rows whose entities were linked or explicitly empty', async () => {
    const pending = ['b0', 'b1', 'b2', 'b3'].map((id) => ({ id, content: `post ${id}`, author_username: 'a' }));
    const client = makeClient(
      (q) => (q.op === 'select' ? { data: pending } : {}),
      (_fn, args) => ({ error: args.p_bookmark_id === 'b0' ? { message: 'link failed' } : null })
    );
    state.client = client;
    state.create = vi.fn().mockResolvedValue(
      llmReply([
        { index: 0, entities: [{ name: 'Rust', type: 'tool' }] }, // link fails
        { index: 1, entities: [] }, // genuinely none
        { index: 2, entities: [{ name: 'PostgreSQL', type: 'tool' }] }, // linked
        // index 3 omitted by the model
      ])
    );

    const result = await extractEntitiesForExisting('user-1');

    const stamps = client.calls.filter((q) => q.table === 'bookmarks' && q.op === 'update');
    const stamped = stamps.flatMap((q) => filterVal(q, 'in', 'id') as string[]);
    expect(stamped.sort()).toEqual(['b1', 'b2']);
    expect(result).toEqual({ processed: 2, entitiesLinked: 1 });
  });
});

// ── shared fixtures for the race + suppression cases ────────────────────────

/** categories table: existing rows by `${parentId ?? 'root'}:${name}`; inserts recorded. */
function categoriesTable(existing: Record<string, string> = {}) {
  const inserts: Array<Record<string, unknown>> = [];
  const handler = (q: Query) => {
    const parent = (filterVal(q, 'eq', 'parent_id') as string | undefined) ?? 'root';
    if (q.op === 'insert') {
      inserts.push(q.payload!);
      const id = `new:${q.payload!.name}`;
      existing[`${(q.payload!.parent_id as string) ?? 'root'}:${q.payload!.name}`] = id;
      return { data: { id } };
    }
    const id = existing[`${parent}:${filterVal(q, 'eq', 'name')}`];
    return { data: id ? { id } : null };
  };
  return { handler, inserts };
}

function pendingRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, content: `post ${id}`, author_username: 'a',
    category: null, subcategory: null, tags: null, summary: null,
    user_category_id: null, user_subcategory_id: null, category_source: null,
    ...extra,
  };
}

const classified = (category: string, subcategory: string | null = null) => ({
  category, subcategory, tags: ['t'], summary: 's', readTime: '<2min', entities: [],
});

function setupRun(opts: {
  rows: Array<Record<string, unknown>>;
  suppressions?: string[] | { error: unknown };
  categories?: Record<string, string>;
  reply: (prompt: string) => unknown[];
  onLlmCall?: () => void;
}) {
  const bookmarks = bookmarkTable(opts.rows);
  const cats = categoriesTable(opts.categories);
  const sup = suppressionsTable(opts.suppressions ?? []);
  const client = makeClient(
    (q) => (q.table === 'category_suppressions' ? sup(q) : q.table === 'categories' ? cats.handler(q) : bookmarks(q)),
    () => ({ error: null })
  );
  state.client = client;
  const prompts: string[] = [];
  state.create = vi.fn(async (params: { messages: { content: string }[] }) => {
    const prompt = params.messages[0].content;
    prompts.push(prompt);
    opts.onLlmCall?.();
    return llmReply(opts.reply(prompt).map((r, index) => ({ index, ...(r as object) })));
  });
  return { client, cats, prompts };
}

describe('a hand filing made while the LLM call is in flight', () => {
  it("is kept: the AI writes its text, never the filing, once the row's current source is 'user'", async () => {
    const rows = [pendingRow('b1')];
    setupRun({
      rows,
      categories: { 'root:AI & Machine Learning': 'cat-ai' },
      reply: () => [classified('AI & Machine Learning')],
      // The user files it by hand AFTER the pending snapshot was read.
      onLlmCall: () => Object.assign(rows[0], { user_category_id: 'cat-hand', category_source: 'user' }),
    });

    expect(await categorizeUncategorized('user-1')).toEqual({ processed: 1, errors: 0 });
    expect(rows[0]).toMatchObject({
      user_category_id: 'cat-hand',
      category_source: 'user',
      category: 'AI & Machine Learning', // text still lands → row leaves the pending set
      tags: ['t'],
    });
  });

  it('a row nobody touched is still filed as the AI\'s', async () => {
    const rows = [pendingRow('b1')];
    setupRun({ rows, categories: { 'root:AI & Machine Learning': 'cat-ai' }, reply: () => [classified('AI & Machine Learning')] });
    await categorizeUncategorized('user-1');
    expect(rows[0]).toMatchObject({ user_category_id: 'cat-ai', category_source: 'ai' });
  });
});

describe('category suppressions (names the user deleted)', () => {
  it('a suppressed category is never recreated; the row is classified but unfiled, and does not loop', async () => {
    const rows = [
      pendingRow('b1'),
      // AI-filed elsewhere, re-pended (e.g. title-heal): its old AI filing goes too.
      pendingRow('b2', { user_category_id: 'cat-old', category_source: 'ai' }),
    ];
    const { cats } = setupRun({
      rows,
      suppressions: ['memesandhumor'],
      reply: () => [classified('Memes and Humor'), classified('Memes & Humor')],
    });

    expect(await categorizeUncategorized('user-1')).toEqual({ processed: 2, errors: 0 });
    expect(cats.inserts).toEqual([]);
    for (const row of rows) {
      expect(row).toMatchObject({
        category: 'Memes & Humor',
        user_category_id: null,
        user_subcategory_id: null,
        category_source: null,
      });
    }
    // Out of the pending set: one LLM call, no re-classification loop.
    expect(state.create).toHaveBeenCalledTimes(1);
  });

  it('tells the model: suppressed categories leave the list, suppressed labels are named', async () => {
    const { prompts } = setupRun({
      rows: [pendingRow('b1')],
      suppressions: ['memesandhumor', 'llms'],
      categories: { 'root:Tech & Programming': 'cat-tech' },
      reply: () => [classified('Tech & Programming')],
    });
    await categorizeUncategorized('user-1');

    const categoriesLine = prompts[0].split('\n').find((l) => l.startsWith('Categories:'))!;
    expect(categoriesLine).toContain('Tech & Programming');
    expect(categoriesLine).not.toContain('Memes & Humor');
    expect(prompts[0]).toMatch(/NEVER use these labels[^\n]*llms/);
  });

  it('a suppressed subcategory is not recreated; the bookmark is filed under its parent only', async () => {
    const rows = [pendingRow('b1'), pendingRow('b2'), pendingRow('b3')]; // 3 = subcategory threshold
    const { cats } = setupRun({
      rows,
      suppressions: ['llms'],
      categories: { 'root:AI & Machine Learning': 'cat-ai' },
      reply: () => rows.map(() => classified('AI & Machine Learning', 'LLMs')),
    });
    await categorizeUncategorized('user-1');

    expect(cats.inserts).toEqual([]);
    for (const row of rows) {
      expect(row).toMatchObject({ user_category_id: 'cat-ai', user_subcategory_id: null, category_source: 'ai' });
    }
  });

  it('a category deleted DURING the run is not recreated by that run', async () => {
    const suppressions: string[] = []; // nothing suppressed when the wave starts
    const rows = [pendingRow('b1')];
    const { cats } = setupRun({
      rows,
      suppressions,
      reply: () => [classified('Memes & Humor')],
      onLlmCall: () => suppressions.push('memesandhumor'), // user deletes it mid-call
    });

    expect(await categorizeUncategorized('user-1')).toEqual({ processed: 1, errors: 0 });
    expect(cats.inserts).toEqual([]);
    expect(rows[0]).toMatchObject({ category: 'Memes & Humor', user_category_id: null, category_source: null });
  });

  it('categorizes normally when the suppression read fails (fail-open)', async () => {
    const rows = [pendingRow('b1')];
    setupRun({
      rows,
      suppressions: { error: { message: 'relation "category_suppressions" does not exist' } },
      categories: { 'root:Memes & Humor': 'cat-memes' },
      reply: () => [classified('Memes & Humor')],
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await categorizeUncategorized('user-1')).toEqual({ processed: 1, errors: 0 });
    expect(rows[0]).toMatchObject({ user_category_id: 'cat-memes', category_source: 'ai' });
  });
});

describe('normalizeCategoryName', () => {
  it('ignores case, & vs and, punctuation and spacing; keeps digits and non-Latin letters', () => {
    expect(normalizeCategoryName('Memes & Humor')).toBe(normalizeCategoryName(' memes and humor. '));
    expect(normalizeCategoryName('Web3')).not.toBe(normalizeCategoryName('Web'));
    expect(normalizeCategoryName('機械学習')).not.toBe('');
  });
});
