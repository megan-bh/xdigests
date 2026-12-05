import { NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';

/**
 * POST /api/notices/import  { variant: 'plan_cap' | 'deep_import' }
 *
 * Records that the viewer closed the import banner, so it stays closed on
 * every device instead of only in the browser that closed it.
 *
 * The write goes through the service-role client because migration
 * `20260802000000_lock_profile_writes.sql` deliberately left users with no
 * UPDATE policy on `profiles` — a column-unrestricted policy is what let a
 * client PATCH `bookmarks_count` / `last_sync_at` and walk past every sync
 * limit. The update below is pinned to the authenticated user's own row and
 * touches nothing but this one column.
 */
const VARIANTS = ['plan_cap', 'deep_import'] as const;

export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const variant = (body as { variant?: unknown } | null)?.variant;
  if (typeof variant !== 'string' || !VARIANTS.includes(variant as (typeof VARIANTS)[number])) {
    return NextResponse.json({ error: 'Invalid variant.' }, { status: 400 });
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from('profiles')
    .update({ import_notice_dismissed: variant })
    .eq('id', user.id);

  if (error) {
    return NextResponse.json({ error: 'Could not save dismissal.' }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
