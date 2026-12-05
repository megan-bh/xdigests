import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { MAX_EMBEDDING_ATTEMPTS } from '@/lib/ai/embeddings';
import { aiRowBudget } from '@/lib/jobs/ai-allowance';

/**
 * POST /api/backfill
 *
 * Fills in embeddings and entities for bookmarks imported before those features
 * existed.
 *
 * Both passes are incremental and idempotent — they select only rows that still
 * need work, via partial indexes — so this is safe to call repeatedly, and a
 * large library is drained across several calls rather than one long request.
 *
 * Ongoing imports need none of this: the sync engine and extension ingest run
 * both passes automatically. This exists purely for the back catalogue.
 */

export const maxDuration = 300;

/** Bounded per call so one request cannot outrun maxDuration. */
const EMBED_BATCH = 500;
const ENTITY_BATCH = 200;

export async function POST() {
  const supabase = await createClient();

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Each call costs real LLM spend, so it is rate limited like other AI routes.
  const rateCheck = await checkRateLimit(`backfill:${user.id}`, RATE_LIMITS.analyze);
  if (!rateCheck.allowed) {
    return NextResponse.json(
      { error: 'Backfill is rate limited. Try again shortly.' },
      { status: 429, headers: { 'Retry-After': String(Math.max(1, Math.ceil((rateCheck.resetAt - Date.now()) / 1000))) } }
    );
  }

  const [{ embedPendingBookmarks }, { extractEntitiesForExisting }] = await Promise.all([
    import('@/lib/ai/embeddings'),
    import('@/lib/ai/categorize'),
  ]);

  // Independently caught: one failing pass must not discard the other's work.
  // Each pass covers no more rows than the plan's AI allowance leaves
  // (src/lib/jobs/ai-allowance.ts) — Infinity for any library that fits its plan.
  let embedded = 0;
  let embedFailed = 0;
  try {
    const budget = await aiRowBudget(user.id, 'embed');
    if (budget > 0) {
      const result = await embedPendingBookmarks(user.id, Math.min(EMBED_BATCH, budget));
      embedded = result.embedded;
      embedFailed = result.failed;
    }
  } catch (err) {
    console.error('[Backfill] Embedding pass failed:', err);
  }

  let entitiesProcessed = 0;
  let entitiesLinked = 0;
  try {
    const budget = await aiRowBudget(user.id, 'entities');
    if (budget > 0) {
      const result = await extractEntitiesForExisting(user.id, Math.min(ENTITY_BATCH, budget));
      entitiesProcessed = result.processed;
      entitiesLinked = result.entitiesLinked;
    }
  } catch (err) {
    console.error('[Backfill] Entity pass failed:', err);
  }

  // Tell the client whether another call would find more work.
  const [{ count: remainingEmbeddings }, { count: remainingEntities }] = await Promise.all([
    supabase
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .is('embedding', null)
      // Rows retired after MAX_EMBEDDING_ATTEMPTS row-specific rejections are
      // never selected again; counting them would promise work that won't come.
      .lt('embedding_attempts', MAX_EMBEDDING_ATTEMPTS),
    supabase
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .is('entities_extracted_at', null),
  ]);

  return NextResponse.json({
    embedded,
    embed_failed: embedFailed,
    entities_processed: entitiesProcessed,
    entities_linked: entitiesLinked,
    remaining_embeddings: remainingEmbeddings ?? 0,
    remaining_entities: remainingEntities ?? 0,
    complete: (remainingEmbeddings ?? 0) === 0 && (remainingEntities ?? 0) === 0,
  });
}
