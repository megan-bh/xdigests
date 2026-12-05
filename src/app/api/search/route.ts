import { NextRequest, NextResponse } from 'next/server';
import { BOOKMARK_COLUMNS } from '@/lib/bookmark-columns';
import { createClient } from '@/lib/supabase/server';
import { semanticSearch } from '@/lib/ai/search';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { logError } from '@/lib/error-logger';
import { trackFirstGrowthEvent } from '@/lib/growth-events';

/**
 * GET /api/search
 * Search bookmarks using GPT-5.6 Luna semantic ranking or full-text search.
 *
 * Modes:
 * - "semantic" / "hybrid" (default): FTS candidates → GPT-5.6 Luna ranks by relevance
 * - "fulltext": Fast Postgres full-text search only (no AI, no API cost)
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const query = searchParams.get('q');
  const limit = parseInt(searchParams.get('limit') || '20', 10);
  const mode = searchParams.get('mode') || 'hybrid';

  if (!query || query.trim().length < 2) {
    return NextResponse.json({ error: 'Please enter at least 2 characters to search.', code: 'search_query_too_short' }, { status: 400 });
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Please log in to search.', code: 'unauthorized' }, { status: 401 });
  }

  // Rate limit search (hybrid search embeds the query and may call the AI re-ranker)
  const rateLimit = await checkRateLimit(`search:${user.id}`, RATE_LIMITS.search);
  if (!rateLimit.allowed) {
    return NextResponse.json({ error: 'Too many searches. Please wait.', code: 'rate_limited' }, { status: 429 });
  }

  try {
    const results: Array<{
      id: string;
      content: string;
      author_username: string;
      tweet_url: string;
      similarity?: number;
      rank?: number;
    }> = [];

    if (mode === 'fulltext') {
      // Fast full-text search only — no AI cost
      const { data: fulltextResults } = await supabase.rpc('search_bookmarks_fulltext', {
        query,
        match_user_id: user.id,
        match_count: limit,
      });

      if (fulltextResults) {
        results.push(...fulltextResults);
      }
    } else {
      // Semantic/hybrid: RRF-fused full-text + vector candidates → GPT-5.6 Luna re-rank.
      // Both modes share one path because the candidate pool is already hybrid.
      const semanticResults = await semanticSearch(user.id, query, limit);
      results.push(...semanticResults);
    }

    // Get full bookmark data for results
    if (results.length > 0) {
      const { data: bookmarks } = await supabase
        .from('bookmarks')
        .select(BOOKMARK_COLUMNS)
        .in('id', results.map((r) => r.id));

      if (bookmarks) {
        const bookmarkMap = new Map(bookmarks.map((b) => [b.id, b]));
        const orderedBookmarks = results
          .map((r) => ({
            ...bookmarkMap.get(r.id),
            similarity: r.similarity,
            rank: r.rank,
          }))
          .filter(Boolean);

        void trackFirstGrowthEvent('first_search_submitted', {
          request,
          userId: user.id,
          metadata: { mode, result_count: orderedBookmarks.length },
        });

        return NextResponse.json({
          query,
          results: orderedBookmarks,
          count: orderedBookmarks.length,
        });
      }
    }

    void trackFirstGrowthEvent('first_search_submitted', {
      request,
      userId: user.id,
      metadata: { mode, result_count: 0 },
    });

    return NextResponse.json({
      query,
      results: [],
      count: 0,
    });

  } catch (err) {
    console.error('Search error:', err);
    void logError('search', err instanceof Error ? err.message : 'Search failed', {
      userId: user.id,
      metadata: { query, mode, stack: err instanceof Error ? err.stack : undefined },
    });

    const errorMessage = err instanceof Error ? err.message.toLowerCase() : '';
    if (errorMessage.includes('openai') || errorMessage.includes('api key') || errorMessage.includes('luna')) {
      return NextResponse.json({
        error: 'Unable to perform semantic search. Please check the AI API key.',
        code: 'ai_error'
      }, { status: 500 });
    }

    return NextResponse.json({
      error: 'Search failed. Please try again.',
      code: 'search_failed'
    }, { status: 500 });
  }
}
