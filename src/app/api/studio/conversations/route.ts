import { NextResponse } from 'next/server';
import { unstable_cache } from 'next/cache';
import { createAdminClient, createClient } from '@/lib/supabase/server';

/**
 * Conversation list rows (no messages) — short TTL because a new question in
 * Studio bumps `updated_at`, and users watch the sidebar reorder as they use
 * the app. `revalidateTag('studio-conversations:${userId}')` is fired from the
 * ask + delete paths, so the TTL is only a safety net.
 */
const CONVERSATIONS_LIST_TTL_SECONDS = 300;

async function loadConversationsUncached(userId: string) {
  // Runs inside unstable_cache: the cookie-bound createClient() is forbidden
  // there (dynamic API in cache scope). Admin client is safe — auth happened
  // in the route handler outside the cache, and the query is user-scoped.
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from('studio_conversations')
    .select('id, title, created_at, updated_at')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(50);

  if (error) {
    console.error('Failed to fetch conversations:', error);
    return null;
  }

  return data ?? [];
}

/**
 * GET /api/studio/conversations
 * Returns the user's conversation list (id, title, updated_at). No messages.
 */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const userId = user.id;
  const cached = unstable_cache(
    () => loadConversationsUncached(userId),
    [`studio:conversations:${userId}`],
    {
      tags: [`studio-conversations:${userId}`, `user-data:${userId}`],
      revalidate: CONVERSATIONS_LIST_TTL_SECONDS,
    }
  );

  const data = await cached();
  if (data === null) {
    return NextResponse.json({ error: 'Failed to load conversations' }, { status: 500 });
  }

  return NextResponse.json({ conversations: data });
}
