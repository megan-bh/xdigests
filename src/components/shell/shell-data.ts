import { redirect } from 'next/navigation';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import { getTierLimits, isPro, resolveTier } from '@/lib/plans';
import type { SyncButtonInitial } from '@/components/sync/sync-button';

export interface ShellUser {
  username: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface ShellData {
  user: ShellUser | null;
  syncInitial: SyncButtonInitial;
  categorizeInitial: number;
}

/**
 * Everything the signed-in shell needs, in one round of parallel reads:
 * the profile (account menu + "Synced Xm ago"), the plan (seeds the sync
 * button so a page load needs no `/api/sync/usage` fetch) and the
 * uncategorized backlog (CategorizeStatus skips polling entirely at zero).
 * Redirects to /login when signed out.
 */
export async function loadShellData(): Promise<ShellData> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');

  const admin = createAdminClient();
  const [{ data: profile }, { data: subscription }, { count: uncategorized }] = await Promise.all([
    supabase.from('profiles').select('x_username, x_name, x_avatar_url, last_sync_at').eq('id', user.id).single(),
    admin.from('subscriptions').select('plan_tier, status').eq('user_id', user.id).maybeSingle(),
    supabase
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .is('category', null),
  ]);

  const tier = resolveTier(subscription);
  return {
    user: profile
      ? { username: profile.x_username || '', name: profile.x_name, avatarUrl: profile.x_avatar_url }
      : null,
    syncInitial: {
      lastSyncAt: profile?.last_sync_at ?? null,
      libraryLimit: getTierLimits(tier).libraryLimit,
      isPremium: isPro(tier),
    },
    categorizeInitial: uncategorized ?? 0,
  };
}
