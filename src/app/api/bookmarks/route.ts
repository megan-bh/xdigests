import { NextResponse } from 'next/server';
import { createAdminClient, createClient } from '@/lib/supabase/server';

/**
 * DELETE /api/bookmarks
 * Deletes all bookmarks for the authenticated user.
 */
export async function DELETE() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { error } = await supabase
    .from('bookmarks')
    .delete()
    .eq('user_id', user.id);

  if (error) {
    console.error('Failed to delete bookmarks:', error);
    return NextResponse.json({ error: 'Failed to delete bookmarks' }, { status: 500 });
  }

  // Reset bookmark count on profile via the admin client. profiles has no
  // user-writable UPDATE policy (see 20260802000000_lock_profile_writes.sql):
  // bookmarks_count / last_sync_at gate every plan limit and X-API spend
  // decision in sync.ts, so letting a user PATCH their own row let a free
  // account null last_sync_at to masquerade as a first-time backfill and skip
  // the cooldown, daily cap, monthly cap, and library ceiling.
  //
  // The next sync re-imports from the top: backfill_complete = false makes it
  // a `restart` backfill (src/lib/x-api/sync-phase.ts). last_sync_at is kept
  // on purpose — it is when we last read from X, not library data — so a Free
  // account's re-import still waits out the plan's cooldown (sync.ts) instead
  // of looping wipe → import to burn billed X reads. Clearing it used to make
  // every wipe look like a brand-new account's first import.
  // A leftover resume token (< 1h old) made the re-import start mid-library;
  // a leftover cursor stopped the CLI at bookmarks that no longer exist; a
  // leftover api_depth_limit_hit kept the Deep Import banner on an empty page.
  // Today's Read queue holds ids of the rows just deleted: left in place, a
  // same-day re-import would show "You've read everything you saved" (the old
  // ids hydrate to nothing) until midnight.
  await createAdminClient()
    .from('profiles')
    .update({
      bookmarks_count: 0,
      last_sync_cursor: null,
      sync_resume_token: null,
      sync_resume_token_at: null,
      backfill_complete: false,
      api_depth_limit_hit: false,
      read_queue: null,
    })
    .eq('id', user.id);

  return NextResponse.json({ success: true });
}
