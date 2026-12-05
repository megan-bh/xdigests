import { createAdminClient } from '@/lib/supabase/server';
import { truncateContent } from '@/lib/text-utils';
import { chat } from './client';
import { embedQuery, toVectorLiteral } from './embeddings';

/**
 * Two-stage search: hybrid retrieval, then LLM re-ranking.
 *
 * 1. `hybrid_search_bookmarks` fuses full-text and vector rankings with RRF
 *    inside Postgres — cheap, and the only stage that can surface a bookmark
 *    sharing no words with the query
 * 2. The AI model (src/lib/ai/client.ts) re-ranks the survivors by semantic relevance to the query intent
 * 3. Category metadata rides along for topical disambiguation
 */

const MAX_CANDIDATES = 200;

interface Candidate {
  id: string;
  content: string;
  author_username: string;
  tweet_url: string;
  category_name: string | null;
  subcategory_name: string | null;
  /** Which arm of hybrid retrieval found it. Null for the OR full-text fallback (keyword hits). */
  matched_by: 'fts' | 'vector' | 'both' | null;
}

/** Found by keyword. A vector-only hit is just a nearest neighbour, and the vector arm always returns some. */
const isKeywordMatch = (c: Candidate) => c.matched_by !== 'vector';

interface SearchResult {
  id: string;
  content: string;
  author_username: string;
  tweet_url: string;
  similarity: number;
}

/**
 * Performs LLM-ranked semantic search on bookmarks.
 */
export async function semanticSearch(
  userId: string,
  query: string,
  limit: number = 20
): Promise<SearchResult[]> {
  const { results } = await semanticSearchWithCount(userId, query, limit);
  return results;
}

/**
 * Like semanticSearch, but also reports how much relevant material exists
 * beyond what it returned — the number Studio's "Analyzed N of M" bar and its
 * "Continue analysis" button are built on.
 *
 * `relevantCount` is the count that cleared the re-rank's relevance bar, NOT
 * the size of the retrieval candidate set. The distinction is the whole bug
 * this signature exists to prevent: hybrid retrieval deliberately over-recalls
 * (vector neighbours always return *something*), so the candidate set routinely
 * runs 10x the number of genuinely relevant bookmarks. Reporting it as "found"
 * told the user 64 more bookmarks were waiting when the ranker had already
 * judged all 64 irrelevant — and "Continue analysis" then re-fed the model the
 * exact set it had just rejected, which can only ever come back empty.
 *
 * With `relevantCount`, `analyzedCount < totalFound` means one specific thing:
 * the result set was truncated by `limit`, so there is provably more to fetch.
 */
export async function semanticSearchWithCount(
  userId: string,
  query: string,
  limit: number = 20,
  excludeIds?: Set<string>
): Promise<{ results: SearchResult[]; relevantCount: number }> {
  const supabase = createAdminClient();

  // Step 1: Get candidates via full-text search only (no backfill noise)
  const allCandidates = await getCandidates(supabase, userId, query, MAX_CANDIDATES);

  if (allCandidates.length === 0) return { results: [], relevantCount: 0 };

  // Filter out already-analyzed bookmarks (for "Continue analysis")
  const isContinuation = !!excludeIds && excludeIds.size > 0;
  const candidates = isContinuation
    ? allCandidates.filter((c) => !excludeIds!.has(c.id))
    : allCandidates;

  if (candidates.length === 0) return { results: [], relevantCount: 0 };

  // Step 2: A small candidate set goes straight through — ranking a set the
  // answer generator could swallow whole is a wasted LLM call.
  //
  // Except on a continuation: there, "what's left" is by definition what the
  // ranker already scored below the bar, so waving it through would hand the
  // answer generator known-irrelevant bookmarks and invite it to manufacture
  // insight from them. Continuations always re-rank.
  //
  // Only when every candidate matched by keyword. Vector-only hits are loose
  // neighbours (anything within max_semantic_distance), and passing them through
  // unranked put off-topic posts first on /search, every one shown as "100%".
  if (candidates.length <= limit && !isContinuation && candidates.every(isKeywordMatch)) {
    return {
      results: candidates.map((c) => ({
        id: c.id,
        content: c.content,
        author_username: c.author_username,
        tweet_url: c.tweet_url,
        similarity: 1,
      })),
      relevantCount: candidates.length,
    };
  }

  // Step 3: LLM-rank candidates with category context
  return rankWithLLM(query, candidates, limit);
}

/**
 * Gets candidate bookmarks via hybrid retrieval, with category context attached.
 *
 * Full-text alone cannot connect "LLM evals" to a bookmark reading "benchmark
 * harness for language models" — no shared term exists. The vector arm closes
 * that gap; RRF fuses the two rankings inside Postgres. The LLM re-rank
 * downstream is unchanged, but it now receives semantically-recalled candidates
 * instead of only lexical ones.
 */
async function getCandidates(
  supabase: ReturnType<typeof createAdminClient>,
  userId: string,
  query: string,
  maxCandidates: number
): Promise<Candidate[]> {
  // Null on failure, and the RPC treats that as "full-text only" — an embedding
  // outage degrades search rather than breaking it.
  const queryEmbedding = await embedQuery(query);

  const { data: hybridResults, error: hybridError } = await supabase.rpc('hybrid_search_bookmarks', {
    match_user_id: userId,
    query_text: query,
    query_embedding: queryEmbedding ? toVectorLiteral(queryEmbedding) : null,
    match_count: maxCandidates,
  });

  if (hybridError) {
    console.error('[Search] Hybrid search failed, falling back to FTS:', hybridError.message);
  }

  let results = hybridError ? null : hybridResults;

  // Last resort: OR-based full-text. Reached when hybrid found nothing at all,
  // which means the query shared no terms with the corpus AND either the
  // embedding failed or nothing is embedded yet.
  if (!results || results.length === 0) {
    console.log(`[Search] Hybrid returned 0 results for "${query}", trying OR fallback`);
    const { data: fallbackResults } = await supabase.rpc('search_bookmarks_fulltext_any', {
      query,
      match_user_id: userId,
      match_count: maxCandidates,
    });
    results = fallbackResults;
  }

  if (!results || results.length === 0) return [];

  // Fetch category names for these bookmarks
  const ftsIds = results.map((r: { id: string }) => r.id);
  const { data: bookmarkDetails } = await supabase
    .from('bookmarks')
    .select('id, user_category_id, user_subcategory_id')
    .in('id', ftsIds);

  // Collect unique category IDs to resolve names
  const categoryIds = new Set<string>();
  for (const b of bookmarkDetails || []) {
    if (b.user_category_id) categoryIds.add(b.user_category_id);
    if (b.user_subcategory_id) categoryIds.add(b.user_subcategory_id);
  }

  const categoryNameMap = new Map<string, string>();
  if (categoryIds.size > 0) {
    const { data: categories } = await supabase
      .from('categories')
      .select('id, name')
      .in('id', Array.from(categoryIds));
    for (const cat of categories || []) {
      categoryNameMap.set(cat.id, cat.name);
    }
  }

  // Build bookmark → category lookup
  const bookmarkCatMap = new Map<string, { category: string | null; subcategory: string | null }>();
  for (const b of bookmarkDetails || []) {
    bookmarkCatMap.set(b.id, {
      category: b.user_category_id ? categoryNameMap.get(b.user_category_id) || null : null,
      subcategory: b.user_subcategory_id ? categoryNameMap.get(b.user_subcategory_id) || null : null,
    });
  }

  return results.map(
    (r: { id: string; content: string; author_username: string; tweet_url: string; matched_by?: Candidate['matched_by'] }) => {
      const cats = bookmarkCatMap.get(r.id);
      return {
        id: r.id,
        content: r.content,
        author_username: r.author_username,
        tweet_url: r.tweet_url,
        category_name: cats?.category || null,
        subcategory_name: cats?.subcategory || null,
        matched_by: r.matched_by ?? null,
      };
    }
  );
}

/**
 * Uses the AI model to rank bookmarks by semantic relevance to a query.
 * Includes category context for topical disambiguation.
 *
 * Returns `relevantCount` — how many candidates cleared the 0.5 bar *before*
 * `limit` truncated the list. Callers need the two numbers separated to tell
 * "the model found only this much" from "there's more, we just capped it".
 */
async function rankWithLLM(
  query: string,
  candidates: Candidate[],
  limit: number
): Promise<{ results: SearchResult[]; relevantCount: number }> {
  // Build candidate list with category context
  const candidateList = candidates
    .map((c, i) => {
      const catLabel = c.category_name
        ? c.subcategory_name
          ? `${c.category_name} > ${c.subcategory_name}`
          : c.category_name
        : 'Uncategorized';
      return `[${i}] @${c.author_username} | ${catLabel}: ${truncateContent(c.content)}`;
    })
    .join('\n');

  const prompt = `You are a precision search engine. Given a user's search query, rank these bookmarks by SEMANTIC relevance — not just keyword overlap.

Query: "${query}"

RULES:
- Score based on how well the bookmark's MEANING matches the query intent
- A bookmark mentioning a keyword in an unrelated context is NOT relevant (e.g., "memory" in finance vs. "memory" in AI)
- Consider the category as a relevance signal — a bookmark categorized under a related topic is more likely relevant
- Be strict: only score > 0.5 if the bookmark is genuinely about the query topic
- Score 0.9+ only for bookmarks that directly and deeply address the query

Bookmarks:
${candidateList}

Return the top ${limit} most relevant bookmarks as JSON:
{"results": [{"index": 0, "score": 0.95}, ...]}

Score from 0.0 (irrelevant) to 1.0 (perfect match). Only include bookmarks with score > 0.5.
Order by score descending.`;

  try {
    const response = await chat({
      operation: 'search.rank',
      messages: [{ role: 'user', content: prompt }],
      json: true,
      effort: 'low',
    });

    const content = response.choices[0].message.content || '{}';
    const parsed = JSON.parse(content);

    let results: Array<{ index: number; score: number }>;
    if (Array.isArray(parsed)) {
      results = parsed;
    } else if (parsed.results && Array.isArray(parsed.results)) {
      results = parsed.results;
    } else {
      const arrayValue = Object.values(parsed).find((v): v is typeof results => Array.isArray(v));
      results = arrayValue || [];
    }

    const relevant = results
      .filter((r) => r.index >= 0 && r.index < candidates.length && r.score > 0.5)
      .sort((a, b) => b.score - a.score);

    return {
      results: relevant.slice(0, limit).map((r) => ({
        id: candidates[r.index].id,
        content: candidates[r.index].content,
        author_username: candidates[r.index].author_username,
        tweet_url: candidates[r.index].tweet_url,
        similarity: r.score,
      })),
      relevantCount: relevant.length,
    };
  } catch (err) {
    console.error('[Search] Ranking error:', err);
    // Fallback: return FTS results unranked. `relevantCount` matches what we
    // return rather than the candidate count — with no ranking signal we can't
    // claim more relevant bookmarks exist, and overstating it would put a
    // "Continue analysis" button on a degraded result that can't deliver.
    const results = candidates.slice(0, limit).map((c) => ({
      id: c.id,
      content: c.content,
      author_username: c.author_username,
      tweet_url: c.tweet_url,
      similarity: 0.5,
    }));
    return { results, relevantCount: results.length };
  }
}
