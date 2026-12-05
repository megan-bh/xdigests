import { NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { enqueueCategorize, runCategorizationNow, shouldSweep, STALL_BACKOFF_MS } from '@/lib/jobs/queue';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

/**
 * POST awaits categorization to completion so it can refresh the UI, and a
 * large library takes minutes. Without this the route inherits the platform
 * default and 504s under load, reporting failure for work that actually
 * succeeded.
 */
export const maxDuration = 300;

/**
 * POST /api/sync/categorize
 *
 * Trigger AI categorization for uncategorized bookmarks (web app UI).
 */
export async function POST() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Rate limit: classification is a full LLM pass over the backlog. Without
    // this, the endpoint was an unmetered spend faucet (and calling the engine
    // directly bypassed the concurrency guard, so N calls stacked N runs).
    const rateLimit = await checkRateLimit(`categorize:${user.id}`, RATE_LIMITS.analyze);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Please wait before running categorization again.', code: 'rate_limited' },
        { status: 429 }
      );
    }

    // Run to completion (de-duped against any kick already in flight), so we
    // can invalidate the sidebar cache from THIS request context — the
    // fire-and-forget kick runs detached, where revalidateTag is a no-op, which
    // is why categories never appeared until a 10-minute cache TTL expired.
    // A failed run rejects (it used to resolve as {processed: 0}), landing in
    // the 500 below, so the button says "will retry later", not "caught up".
    const result = await runCategorizationNow(user.id);

    if (result.processed > 0) {
      try {
        // One tag refreshes all four sidebar loaders + the bookmark-months facet.
        revalidateTag(`user-data:${user.id}`, 'max');
        revalidateTag(`categories:${user.id}`, 'max');
      } catch (err) {
        console.warn('[Categorize] revalidateTag failed (non-fatal):', err);
      }
    }

    return NextResponse.json({
      success: true,
      categorized: result.processed,
      errors: result.errors,
    });

  } catch (err) {
    console.error('Categorization error:', err);
    return NextResponse.json(
      { error: 'Categorization failed', details: (err as Error).message },
      { status: 500 }
    );
  }
}

/**
 * GET /api/sync/categorize
 *
 * Categorization backlog, for the header progress pill. Two cheap head
 * counts — safe to poll.
 */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [{ count: total }, { count: uncategorized }] = await Promise.all([
    supabase
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', user.id),
    supabase
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .is('category', null),
  ]);

  // Self-healing: a backlog with no run in flight means a previous run died
  // (usually a deploy killing the container mid-classification). The pill
  // polls this endpoint while a backlog exists, so kicking here resumes the
  // work automatically. Gated like the scheduler's sweep: never while a run is
  // in flight, and not again within the backoff window after a run that made
  // no progress — otherwise a row that never categorizes would buy a fresh LLM
  // pass on every poll.
  if ((uncategorized ?? 0) > 0 && shouldSweep('categorize', user.id, STALL_BACKOFF_MS)) {
    enqueueCategorize(user.id);
  }

  return NextResponse.json({
    total: total ?? 0,
    uncategorized: uncategorized ?? 0,
  });
}
