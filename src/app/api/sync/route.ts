import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { runBookmarkSync } from '@/lib/x-api/sync';
import { recordRouteLatency } from '@/lib/metrics';
import { trackGrowthEvent } from '@/lib/growth-events';

/**
 * Must exceed the engine's DEFAULT_TIME_BUDGET_MS (45s). Without this the
 * platform default (15s) kills the function mid-pagination: the catch block
 * never runs, so nothing is written, no resume token is stored, and the posts
 * already read are never billed — while the sync_jobs row is left `running`.
 * The user would re-read and re-pay for the same pages on every attempt.
 */
export const maxDuration = 60;

/**
 * POST /api/sync
 * Syncs the signed-in user's bookmarks from the X API.
 *
 * All sync behaviour lives in `runBookmarkSync`. This route only
 * authenticates and translates the result into HTTP.
 */
export async function POST(request: Request) {
  const startedAt = Date.now();
  const supabase = await createClient();

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    const res = NextResponse.json(
      { error: 'Please log in to sync bookmarks.', code: 'unauthorized' },
      { status: 401 }
    );
    recordRouteLatency('/api/sync', 'POST', 401, Date.now() - startedAt);
    return res;
  }

  const result = await runBookmarkSync({ userId: user.id });

  if (!result.ok) {
    const res = NextResponse.json(
      {
        error: result.error,
        code: result.code,
        ...(result.retryAfter !== undefined && { retry_after: result.retryAfter }),
        ...(result.upgrade && { upgrade: true }),
      },
      { status: result.status }
    );
    recordRouteLatency('/api/sync', 'POST', result.status, Date.now() - startedAt);
    return res;
  }

  if (result.isFirstSync && result.bookmarksSynced > 0) {
    await trackGrowthEvent('bookmark_import_completed', {
      request,
      userId: user.id,
      metadata: { bookmarks_synced: result.bookmarksSynced, depth_limit_hit: result.depthLimitHit },
    });
  }

  const res = NextResponse.json({
    success: true,
    job_id: result.jobId,
    bookmarks_synced: result.bookmarksSynced,
    bookmarks_fetched: result.bookmarksFetched,
    total_bookmarks: result.totalBookmarks,
    posts_read: result.postsRead,
    is_first_sync: result.isFirstSync,
    pages_fetched: result.pagesFetched,
    early_stop: result.earlyStop,
    probe_skip: result.probeSkip,
    resumable: result.resumable,
    depth_limit_hit: result.depthLimitHit,
    categorized: result.categorized,
    categorize_errors: result.categorizeErrors,
    embedded: result.embedded,
  });
  recordRouteLatency('/api/sync', 'POST', 200, Date.now() - startedAt);
  return res;
}

/**
 * GET /api/sync
 * Returns the status of the current sync.
 *
 * `sync_jobs` is now active-only (rows are deleted on terminal state), so
 * this returns the running row if one exists, otherwise a synthesized
 * completed record from `profiles.last_sync_at`. The row shape is preserved
 * for any consumer that still reads it — the "last completed" signal now
 * lives on profiles, not on a diary of past runs.
 */
export async function GET() {
  const supabase = await createClient();

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: runningJob } = await supabase
    .from('sync_jobs')
    .select('*')
    .eq('user_id', user.id)
    .eq('status', 'running')
    .limit(1)
    .maybeSingle();

  if (runningJob) {
    return NextResponse.json({ sync_job: runningJob });
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('last_sync_at')
    .eq('id', user.id)
    .maybeSingle();

  const syncJob = profile?.last_sync_at
    ? {
        id: null,
        user_id: user.id,
        status: 'completed' as const,
        job_type: 'bookmarks_sync' as const,
        started_at: profile.last_sync_at,
        completed_at: profile.last_sync_at,
      }
    : null;

  return NextResponse.json({ sync_job: syncJob });
}
