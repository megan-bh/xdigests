import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { getUserId, loadCategoryTree, loadEntities } from '@/lib/library-data';
import { buildStarters } from '@/lib/ask-starters';
import { AskChat } from '@/components/ask/ask-chat';

export const metadata = { title: 'Ask · xDigests' };

/**
 * Ask — talk to your bookmarks. `?q=` asks a question on arrival (the
 * Library's nudge links here with one); `?c=` reopens a past conversation.
 */
export default async function AskPage({ searchParams }: { searchParams: Promise<{ q?: string; c?: string }> }) {
  const userId = await getUserId();
  if (!userId) redirect('/login');
  const { q, c } = await searchParams;

  const supabase = await createClient();
  const [tree, entities, totalRes] = await Promise.all([
    loadCategoryTree().catch(() => []),
    loadEntities().catch(() => []),
    supabase.from('bookmarks').select('*', { count: 'exact', head: true }).eq('user_id', userId),
  ]);

  const starters = buildStarters(
    tree.map((t) => ({ name: t.name, count: t.bookmark_count })),
    entities
  );

  return (
    <AskChat
      starters={starters}
      libraryTotal={totalRes.count ?? 0}
      initialQuestion={typeof q === 'string' ? q.slice(0, 4000) : undefined}
      initialConversationId={typeof c === 'string' && /^[0-9a-f-]{36}$/i.test(c) ? c : undefined}
    />
  );
}
