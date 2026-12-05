import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Studio "Continue analysis" coverage semantics.
 *
 * The bug these guard against: coverage used to report the *retrieval candidate
 * count* as "matching bookmarks". Hybrid retrieval over-recalls on purpose —
 * the vector arm always returns something — so a question whose re-rank found 6
 * genuinely relevant bookmarks out of 70 candidates rendered "Analyzed 6 of 70"
 * plus a "Continue analysis" button. Clicking it excluded the 6 and re-ranked
 * the other 64: precisely the set the same model had just scored below the
 * relevance bar. It could only ever return empty, so the button was a
 * guaranteed dead end that still burned a Studio question from the monthly
 * quota.
 *
 * The invariant: `relevantCount > results.length` if and only if `limit`
 * truncated the results — never because retrieval cast a wide net.
 */

let hybridRows: Array<{ id: string; content: string; author_username: string; tweet_url: string; matched_by?: string }> = [];
/** Scores the fake ranker returns, keyed by candidate id. Missing = irrelevant. */
let rankScores: Record<string, number> = {};
let rankCalls = 0;

vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string) => {
      if (fn === 'hybrid_search_bookmarks') return { data: hybridRows, error: null };
      return { data: [], error: null };
    },
    from: () => ({
      select: () => ({ in: async () => ({ data: [] }) }),
    }),
  }),
  createClient: async () => ({}),
}));

vi.mock('@/lib/ai/embeddings', () => ({
  embedQuery: vi.fn(async () => null),
  toVectorLiteral: (v: number[]) => JSON.stringify(v),
}));

const rankWithFakeModel = async ({ messages }: { messages: Array<{ content: string }> }) => {
  rankCalls++;
  // Echo back a score for every candidate the prompt actually listed,
  // so the fake ranker sees the same exclusion the real one would.
  const prompt = messages[0].content;
  const results: Array<{ index: number; score: number }> = [];
  const lines = prompt.split('\n').filter((l) => /^\[\d+\] @/.test(l));
  lines.forEach((line, index) => {
    const id = line.match(/@(\S+)/)?.[1] ?? '';
    const score = rankScores[id];
    if (score != null) results.push({ index, score });
  });
  return {
    choices: [{ message: { content: JSON.stringify({ results }) } }],
    usage: { total_tokens: 1 },
  };
};

vi.mock('@/lib/ai/client', () => ({
  chat: vi.fn((opts: { messages: Array<{ content: string }> }) => rankWithFakeModel(opts)),
}));

const { semanticSearchWithCount } = await import('@/lib/ai/search');

/** Candidate whose author_username IS its id, so the fake ranker can score it. */
function candidate(id: string) {
  return { id, content: `content ${id}`, author_username: id, tweet_url: `https://x.com/${id}` };
}

beforeEach(() => {
  rankCalls = 0;
  rankScores = {};
  hybridRows = [];
});

describe('semanticSearchWithCount coverage', () => {
  it('reports only the relevant count, not the retrieval candidate set', async () => {
    // The reported bug, to scale: 70 candidates recalled, 6 actually relevant.
    hybridRows = Array.from({ length: 70 }, (_, i) => candidate(`b${i}`));
    for (let i = 0; i < 6; i++) rankScores[`b${i}`] = 0.9;

    const { results, relevantCount } = await semanticSearchWithCount('u1', 'kimi k3', 50);

    expect(results).toHaveLength(6);
    // 6, not 70 — otherwise the UI offers a continuation over 64 rejects.
    expect(relevantCount).toBe(6);
    // analyzedCount === totalFound → no "Continue analysis" button.
    expect(relevantCount).toBe(results.length);
  });

  it('reports more than it returns only when limit truncated the results', async () => {
    hybridRows = Array.from({ length: 70 }, (_, i) => candidate(`b${i}`));
    for (let i = 0; i < 60; i++) rankScores[`b${i}`] = 0.9;

    const { results, relevantCount } = await semanticSearchWithCount('u1', 'kimi k3', 50);

    expect(results).toHaveLength(50);
    expect(relevantCount).toBe(60); // 10 genuinely left → button is honest
  });

  it('continuation returns the relevant remainder after a truncated first pass', async () => {
    hybridRows = Array.from({ length: 70 }, (_, i) => candidate(`b${i}`));
    for (let i = 0; i < 60; i++) rankScores[`b${i}`] = 0.9;

    const first = await semanticSearchWithCount('u1', 'kimi k3', 50);
    const analyzed = new Set(first.results.map((r) => r.id));

    const second = await semanticSearchWithCount('u1', 'kimi k3', 50, analyzed);

    expect(second.results).toHaveLength(10);
    expect(second.results.every((r) => !analyzed.has(r.id))).toBe(true);
    // Cumulative coverage closes out at 60 of 60.
    expect(first.results.length + second.results.length).toBe(60);
    expect(analyzed.size + second.relevantCount).toBe(60);
  });

  it('re-ranks on continuation even when few candidates remain', async () => {
    // Non-continuation small sets skip the ranker as a cost saving. A
    // continuation must not: what remains is what the ranker already rejected,
    // so waving it through would feed the answer generator known-irrelevant
    // bookmarks and invite invented insight.
    hybridRows = Array.from({ length: 30 }, (_, i) => candidate(`b${i}`));
    rankScores = {}; // nothing clears the bar

    const excluded = new Set(['b0', 'b1']);
    const { results, relevantCount } = await semanticSearchWithCount('u1', 'q', 50, excluded);

    expect(rankCalls).toBe(1);
    expect(results).toHaveLength(0);
    expect(relevantCount).toBe(0);
  });

  it('skips the ranker for a small first-pass candidate set', async () => {
    hybridRows = Array.from({ length: 5 }, (_, i) => candidate(`b${i}`));

    const { results, relevantCount } = await semanticSearchWithCount('u1', 'q', 50);

    expect(rankCalls).toBe(0);
    expect(results).toHaveLength(5);
    expect(relevantCount).toBe(5);
  });

  it('ranks a small set when any candidate is only a vector neighbour', async () => {
    // Seen on prod once embeddings worked: "staying healthy while working long
    // hours" recalled 1 keyword hit (an off-topic AI post) plus 40 vector-only
    // neighbours. With limit 50 the set went straight through unranked, so the
    // off-topic post came first and every card read "100%".
    hybridRows = [
      { ...candidate('offtopic'), matched_by: 'fts' },
      { ...candidate('health'), matched_by: 'vector' },
      { ...candidate('money'), matched_by: 'vector' },
    ];
    rankScores = { health: 0.9 };

    const { results, relevantCount } = await semanticSearchWithCount('u1', 'q', 50);

    expect(rankCalls).toBe(1);
    expect(results.map((r) => r.id)).toEqual(['health']);
    expect(relevantCount).toBe(1);
  });

  it('never claims more relevant results than it returns when ranking fails', async () => {
    hybridRows = Array.from({ length: 70 }, (_, i) => candidate(`b${i}`));
    rankScores = {};
    // Force the catch path: the ranker throws, search degrades to unranked FTS.
    const client = await import('@/lib/ai/client');
    vi.mocked(client.chat).mockRejectedValueOnce(new Error('upstream down'));

    const { results, relevantCount } = await semanticSearchWithCount('u1', 'q', 50);

    // A degraded result must not sprout a "Continue analysis" button.
    expect(relevantCount).toBe(results.length);
    vi.restoreAllMocks();
  });
});
