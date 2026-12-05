import { NextRequest, NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { currentPeriodKey } from '@/lib/usage-period';
import { getTierLimits, isPro, resolveTier } from '@/lib/plans';
import { semanticSearchWithCount } from '@/lib/ai/search';
import { generateStudioAnswer, streamStudioAnswer, extractSearchTerms, type AnswerDepth } from '@/lib/ai/studio';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { logError } from '@/lib/error-logger';
import { recordRouteLatency } from '@/lib/metrics';

interface StudioAskRequest {
  question: string;
  conversationId?: string;
  conversationHistory?: { role: 'user' | 'assistant'; content: string }[];
  /** IDs of bookmarks already analyzed — excluded from search for "Continue analysis" */
  excludeBookmarkIds?: string[];
  /** The original question being continued (for continuation prompt) */
  continuationOf?: string;
  /** Answer length: 'brief' (default) or 'deep'. */
  depth?: AnswerDepth;
  /**
   * Stream the answer as NDJSON (`application/x-ndjson`): `{type:'delta',text}`
   * lines while the model writes, then one `{type:'done', answer, citations,
   * coverage, conversationId}` — or `{type:'error', error}`. Validation, quota
   * and rate-limit refusals still answer with a plain JSON error status.
   */
  stream?: boolean;
}

/**
 * POST /api/studio/ask
 * Retrieves relevant bookmarks via semantic search, then generates
 * a conversational answer with citations using the AI model
 * (src/lib/ai/client.ts).
 * Persists the Q&A exchange to studio_conversations.
 */
export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  const response = await handleAsk(request);
  recordRouteLatency('/api/studio/ask', 'POST', response.status, Date.now() - startedAt);
  return response;
}

async function handleAsk(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Please log in to use Studio.' }, { status: 401 });
  }

  const rateLimit = await checkRateLimit(`studio:${user.id}`, RATE_LIMITS.studio);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'You\'ve asked too many questions. Please wait a few minutes.' },
      { status: 429 }
    );
  }

  const body = (await request.json().catch(() => null)) as StudioAskRequest | null;
  if (!body?.question || body.question.trim().length < 2) {
    return NextResponse.json(
      { error: 'Please enter a question with at least 2 characters.' },
      { status: 400 }
    );
  }

  // Bound input size. The quota meters question *count*, not tokens, so without
  // a size cap one quota unit could carry megabytes of model input. The history
  // is client-supplied (not read from the DB), so it must be bounded too.
  const MAX_QUESTION = 4000;
  const MAX_HISTORY_CONTENT = 8000;
  const MAX_EXCLUDE_IDS = 1000;
  if (body.question.length > MAX_QUESTION) {
    return NextResponse.json(
      { error: `Question is too long (max ${MAX_QUESTION} characters).` },
      { status: 400 }
    );
  }

  const question = body.question.trim();
  const conversationId = body.conversationId || null;
  const conversationHistory = Array.isArray(body.conversationHistory)
    ? body.conversationHistory
        .slice(-10)
        .filter((m) => m && typeof m.content === 'string')
        .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_HISTORY_CONTENT) }))
    : undefined;
  const excludeIds = Array.isArray(body.excludeBookmarkIds) && body.excludeBookmarkIds.length > 0
    ? new Set(body.excludeBookmarkIds.slice(0, MAX_EXCLUDE_IDS))
    : undefined;
  const isContinuation = !!body.continuationOf && !!excludeIds;
  const depth: AnswerDepth = body.depth === 'deep' ? 'deep' : 'brief';

  // Monthly question quota — the LLM cost guard, checked before any model
  // spend. try_consume_studio_question is atomic (increments only while under
  // the limit), so concurrent asks can't slip past the boundary and a refusal
  // burns nothing.
  const admin = createAdminClient();
  const { data: subscription } = await admin
    .from('subscriptions')
    .select('plan_tier, status')
    .eq('user_id', user.id)
    .maybeSingle();
  const tier = resolveTier(subscription);
  const questionLimit = getTierLimits(tier).studioMonthlyQuestions;

  const { data: allowed, error: quotaError } = await admin.rpc('try_consume_studio_question', {
    p_user_id: user.id,
    p_period_start: currentPeriodKey(),
    p_limit: questionLimit,
  });

  // Fail open on infrastructure errors: a broken quota counter should degrade
  // to "unmetered" for a while, not take Studio down.
  if (!quotaError && allowed === false) {
    return NextResponse.json(
      {
        error: isPro(tier)
          ? `You've used this month's ${questionLimit} questions. They reset on the 1st.`
          : `You've used this month's ${questionLimit} questions. They reset on the 1st — or upgrade to Pro for ${getTierLimits('pro_monthly').studioMonthlyQuestions} a month.`,
        code: 'studio_quota',
        upgrade: !isPro(tier),
      },
      { status: 429 }
    );
  }
  if (quotaError) {
    console.error('[Studio] Quota check failed (failing open):', quotaError.message);
  }

  try {
    // Step 1: Extract topic keywords from natural language question
    const searchQuery = extractSearchTerms(question);

    // Step 2: Retrieve relevant bookmarks via semantic search
    // Pass excludeIds so continuation skips already-analyzed bookmarks
    const { results: searchResults, relevantCount } = await semanticSearchWithCount(
      user.id, searchQuery, 50, excludeIds
    );

    // Coverage is cumulative across continuations: this pass only searched what
    // wasn't already analyzed, so the earlier passes' totals have to be carried
    // forward or the progress bar walks backwards on every "Continue analysis".
    const priorIds = excludeIds ? Array.from(excludeIds) : [];
    const totalFound = priorIds.length + relevantCount;

    if (searchResults.length === 0) {
      const noResultAnswer = isContinuation
        ? 'No additional relevant bookmarks found beyond what was already analyzed.'
        : 'I couldn\'t find any bookmarks relevant to your question. Try rephrasing, or ask about a topic you\'ve bookmarked.';

      const savedConversationId = await saveToConversation(
        supabase, user.id, conversationId, question,
        { role: 'user', content: question },
        { role: 'assistant', content: noResultAnswer, citations: [], coverage: null }
      );

      return NextResponse.json({
        answer: noResultAnswer,
        citations: [],
        tokensUsed: 0,
        conversationId: savedConversationId,
        coverage: {
          analyzedCount: priorIds.length,
          totalFound,
          analyzedBookmarkIds: priorIds,
        },
      });
    }

    // Step 3: Fetch full bookmark data
    const { data: bookmarks } = await supabase
      .from('bookmarks')
      .select('id, tweet_id, content, author_username, tweet_url')
      .in('id', searchResults.map((r) => r.id));

    if (!bookmarks || bookmarks.length === 0) {
      const noResultAnswer = 'I couldn\'t find any bookmarks relevant to your question. Try rephrasing, or ask about a topic you\'ve bookmarked.';

      const savedConversationId = await saveToConversation(
        supabase, user.id, conversationId, question,
        { role: 'user', content: question },
        { role: 'assistant', content: noResultAnswer, citations: [], coverage: null }
      );

      return NextResponse.json({
        answer: noResultAnswer,
        citations: [],
        tokensUsed: 0,
        conversationId: savedConversationId,
        coverage: {
          analyzedCount: priorIds.length,
          totalFound,
          analyzedBookmarkIds: priorIds,
        },
      });
    }

    // Preserve search ranking order
    const bookmarkMap = new Map(bookmarks.map((b) => [b.id, b]));
    const orderedBookmarks = searchResults
      .map((r) => bookmarkMap.get(r.id))
      .filter((b): b is NonNullable<typeof b> => b != null);

    // Step 4: Generate answer with citations
    // For continuations, use a modified prompt that focuses on NEW insights
    const previousSummary = isContinuation && conversationHistory
      ? conversationHistory
          .filter((m) => m.role === 'assistant')
          .map((m) => m.content)
          .slice(-1)[0] || undefined
      : undefined;

    if (body.stream === true) {
      return streamAnswer({
        supabase,
        userId: user.id,
        conversationId,
        question,
        bookmarks: orderedBookmarks,
        conversationHistory,
        previousSummary,
        depth,
        priorIds,
        totalFound,
      });
    }

    const result = await generateStudioAnswer(
      question,
      orderedBookmarks,
      conversationHistory,
      previousSummary,
      depth
    );

    // Build coverage metadata. `analyzedCount < totalFound` is what puts the
    // "Continue analysis" button on screen, so it must mean "relevant bookmarks
    // exist that the model has not seen yet" — `limit` truncated the results,
    // or the answer's content budget dropped some of them. Count only what the
    // context packer actually showed the model (`result.analyzedBookmarkIds`),
    // never `orderedBookmarks`: excluding a budget-dropped bookmark from the
    // continuation would hide it from every later pass without it ever having
    // been read.
    const analyzedBookmarkIds = result.analyzedBookmarkIds;
    const allAnalyzedIds = [...priorIds, ...analyzedBookmarkIds];

    const coverage = {
      analyzedCount: allAnalyzedIds.length,
      totalFound: Math.max(totalFound, allAnalyzedIds.length),
      analyzedBookmarkIds: allAnalyzedIds,
    };

    // Step 5: Persist to conversation
    const savedConversationId = await saveToConversation(
      supabase, user.id, conversationId, question,
      { role: 'user', content: question },
      { role: 'assistant', content: result.answer, citations: result.citations, coverage }
    );

    return NextResponse.json({
      answer: result.answer,
      citations: result.citations,
      tokensUsed: result.tokensUsed,
      conversationId: savedConversationId,
      coverage,
    });
  } catch (err) {
    console.error('Studio ask error:', err);
    void logError('studio', err instanceof Error ? err.message : 'Studio ask failed', {
      userId: user.id,
      metadata: { question, stack: err instanceof Error ? err.stack : undefined },
    });

    const errorMessage = err instanceof Error ? err.message.toLowerCase() : '';
    if (errorMessage.includes('api key') || errorMessage.includes('ai_api_key')) {
      return NextResponse.json(
        { error: 'Unable to connect to the AI service. Please check the API key configuration.' },
        { status: 500 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to generate an answer. Please try again.' },
      { status: 500 }
    );
  }
}

/**
 * Streams the answer as NDJSON. Coverage and persistence happen after the
 * last delta, exactly as the JSON path does them, so a streamed exchange is
 * saved and reported identically.
 */
function streamAnswer(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any;
  userId: string;
  conversationId: string | null;
  question: string;
  bookmarks: { id: string; tweet_id: string; content: string; author_username: string; tweet_url: string }[];
  conversationHistory?: { role: 'user' | 'assistant'; content: string }[];
  previousSummary?: string;
  depth: AnswerDepth;
  priorIds: string[];
  totalFound: number;
}): NextResponse {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Record<string, unknown>) =>
        controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
      try {
        const gen = streamStudioAnswer(
          args.question,
          args.bookmarks,
          args.conversationHistory,
          args.previousSummary,
          args.depth,
          args.userId
        );
        let step = await gen.next();
        while (!step.done) {
          send({ type: 'delta', text: step.value });
          step = await gen.next();
        }
        const result = step.value;
        const allAnalyzedIds = [...args.priorIds, ...result.analyzedBookmarkIds];
        const coverage = {
          analyzedCount: allAnalyzedIds.length,
          totalFound: Math.max(args.totalFound, allAnalyzedIds.length),
          analyzedBookmarkIds: allAnalyzedIds,
        };
        const savedConversationId = await saveToConversation(
          args.supabase, args.userId, args.conversationId, args.question,
          { role: 'user', content: args.question },
          { role: 'assistant', content: result.answer, citations: result.citations, coverage }
        );
        send({
          type: 'done',
          answer: result.answer,
          citations: result.citations,
          coverage,
          conversationId: savedConversationId,
        });
      } catch (err) {
        console.error('Studio stream error:', err);
        void logError('studio', err instanceof Error ? err.message : 'Studio stream failed', {
          userId: args.userId,
          metadata: { question: args.question, stack: err instanceof Error ? err.stack : undefined },
        });
        send({ type: 'error', error: 'The answer stopped partway. Please try again.' });
      } finally {
        controller.close();
      }
    },
  });
  return new NextResponse(body, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

/**
 * Saves a Q&A pair to a conversation. Creates a new conversation if
 * conversationId is null, otherwise appends to the existing one.
 */
async function saveToConversation(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  conversationId: string | null,
  question: string,
  userMsg: { role: string; content: string },
  assistantMsg: { role: string; content: string; citations: unknown[]; coverage: unknown }
): Promise<string> {
  const now = new Date().toISOString();
  const userEntry = { ...userMsg, id: crypto.randomUUID(), createdAt: now };
  const assistantEntry = { ...assistantMsg, id: crypto.randomUUID(), createdAt: now };

  try {
    if (conversationId) {
      // Append to existing conversation
      const { data: existing } = await supabase
        .from('studio_conversations')
        .select('messages')
        .eq('id', conversationId)
        .eq('user_id', userId)
        .single();

      if (existing) {
        const messages = [...(existing.messages || []), userEntry, assistantEntry];
        await supabase
          .from('studio_conversations')
          .update({ messages, updated_at: now })
          .eq('id', conversationId)
          .eq('user_id', userId);
        // updated_at moved — the conversations list sidebar reorders by it, so
        // the cached list is now stale.
        invalidateStudioConversations(userId);
        return conversationId;
      }
    }

    // Create new conversation — title from first question (truncated)
    const title = question.length > 80 ? question.slice(0, 77) + '...' : question;
    const { data: created } = await supabase
      .from('studio_conversations')
      .insert({
        user_id: userId,
        title,
        messages: [userEntry, assistantEntry],
        updated_at: now,
      })
      .select('id')
      .single();

    invalidateStudioConversations(userId);
    return created?.id || conversationId || '';
  } catch (err) {
    // Don't fail the whole request if persistence fails — the user already has their answer
    console.error('Failed to save conversation:', err);
    return conversationId || '';
  }
}

function invalidateStudioConversations(userId: string): void {
  try {
    revalidateTag(`studio-conversations:${userId}`, 'max');
  } catch (err) {
    console.warn('[Studio/Ask] revalidateTag failed (non-fatal):', err);
  }
}
