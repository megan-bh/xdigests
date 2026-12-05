import { NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { resolveTier, isPro, getTierLimits } from '@/lib/plans';
import { currentPeriodKey } from '@/lib/usage-period';
import type { PlanTier } from '@/lib/plans';

/**
 * GET /api/sync/usage
 *
 * Plan and fair-use view of the current calendar month for the authenticated
 * user. No plan has a monthly new-bookmark quota — sync is bounded by the
 * library limit, the cooldown and the invisible fair-use ceiling — so this
 * returns raw counters rather than a percentage against a limit. The
 * extension connect page calls it as an auth check.
 */
export async function GET() {
  const supabase = await createClient();

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const adminSupabase = createAdminClient();

  // Plan tier — resolveTier maps every legacy paid row (incl. premium_*) onto Pro
  const { data: subscription } = await adminSupabase
    .from('subscriptions')
    .select('plan_tier, status')
    .eq('user_id', user.id)
    .single();

  const tier: PlanTier = resolveTier(subscription);
  const limits = getTierLimits(tier);

  // Last sync time
  const { data: profile } = await adminSupabase
    .from('profiles')
    .select('last_sync_at')
    .eq('id', user.id)
    .single();

  const periodKey = currentPeriodKey();

  const { data: usage } = await adminSupabase
    .from('sync_usage')
    .select('bookmarks_synced, posts_read')
    .eq('user_id', user.id)
    .eq('period_start', periodKey)
    .maybeSingle();

  return NextResponse.json({
    tier,
    is_pro: isPro(tier),
    library_limit: limits.libraryLimit,
    posts_read: usage?.posts_read ?? 0,
    bookmarks_synced: usage?.bookmarks_synced ?? 0,
    period_start: periodKey,
    last_sync_at: profile?.last_sync_at ?? null,
  });
}
