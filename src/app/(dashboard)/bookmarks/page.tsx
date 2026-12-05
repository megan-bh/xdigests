import { Suspense } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowRight, ChevronRight } from 'lucide-react';
import { createClient } from '@/lib/supabase/server';
import { loadCategoryTree, loadEntities, loadTopicHints } from '@/lib/library-data';
import { SHELF_TITLES, type Shelf } from '@/lib/library-views';
import { buildStarters } from '@/lib/ask-starters';
import { dayKey, parseStoredQueue } from '@/lib/read-queue';
import { getTierLimits, isPro, PRO_TIERS, resolveTier, X_API_RECENT_LIMIT } from '@/lib/plans';
import { UpgradeCelebration } from '@/components/billing/upgrade-celebration';
import { LibrarySearch } from '@/components/library/library-search';
import { FirstRun } from '@/components/library/first-run';
import { AskNudge } from '@/components/library/ask-nudge';
import { ImportBanner } from '@/components/library/import-banner';
import { cookies } from 'next/headers';
import type { CategoryTree } from '@/types';

/**
 * Library — `/bookmarks` (kept: it's the post-checkout return URL and the
 * published extension links here). Topics are the home screen; one search box
 * searches everything; today's Read and one nudge toward Ask sit above.
 */
export default async function LibraryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const q = typeof params.q === 'string' ? params.q : '';

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');

  const count = () => supabase.from('bookmarks').select('*', { count: 'exact', head: true }).eq('user_id', user.id);
  const [treeResult, total, starred, unsorted, archived, unread, uncategorized, conversations, profileRes] =
    await Promise.all([
      loadCategoryTree().then(
        (tree) => ({ ok: true as const, tree }),
        () => ({ ok: false as const, tree: [] as CategoryTree[] })
      ),
      count().eq('is_archived', false),
      count().eq('is_archived', false).eq('is_starred', true),
      count().eq('is_archived', false).is('user_category_id', null),
      count().eq('is_archived', true),
      count().eq('is_archived', false).eq('is_read', false),
      count().is('category', null),
      supabase.from('studio_conversations').select('*', { count: 'exact', head: true }).eq('user_id', user.id),
      supabase.from('profiles').select('last_sync_at, read_queue').eq('id', user.id).maybeSingle(),
    ]);

  const tree = treeResult.tree;
  const totalCount = total.count ?? 0;
  const archivedCount = archived.count ?? 0;
  const libraryIsEmpty = totalCount === 0 && archivedCount === 0;
  const topics = [...tree].sort((a, b) => b.bookmark_count - a.bookmark_count || a.name.localeCompare(b.name));
  const filledTopics = topics.filter((t) => t.bookmark_count > 0);
  const stillGrouping = filledTopics.length === 0 && (uncategorized.count ?? 0) > 0;

  const header = (
    <header>
      <h1 className="text-[28px] font-semibold leading-tight tracking-tight">Library</h1>
      {!libraryIsEmpty && (
        <p className="mt-1 text-[15px] text-muted-foreground">
          {totalCount.toLocaleString()} {totalCount === 1 ? 'bookmark' : 'bookmarks'}
          {filledTopics.length > 0 && ` in ${filledTopics.length} ${filledTopics.length === 1 ? 'topic' : 'topics'}`}
        </p>
      )}
    </header>
  );

  if (libraryIsEmpty || stillGrouping) {
    return (
      <div className="mx-auto max-w-2xl px-4 pt-8 md:px-6 md:pt-12">
        <Suspense fallback={null}>
          <UpgradeCelebration />
        </Suspense>
        {header}
        <FirstRun initialTotal={totalCount} initialUncategorized={uncategorized.count ?? 0} />
      </div>
    );
  }

  const topicNames: Record<string, string> = {};
  for (const t of tree) {
    topicNames[t.id] = t.name;
    for (const c of t.children) topicNames[c.id] = c.name;
  }

  const [hints, entities] = await Promise.all([
    loadTopicHints(tree).catch(() => ({}) as Record<string, string>),
    (conversations.count ?? 0) === 0 ? loadEntities() : Promise.resolve([]),
  ]);
  const nudgeQuestion =
    (conversations.count ?? 0) === 0 && filledTopics.length > 0
      ? buildStarters(filledTopics.map((t) => ({ name: t.name, count: t.bookmark_count })), entities, 1)[0]
      : null;

  const readLeft = await todaysReadLeft(supabase, user.id, profileRes.data?.read_queue, unread.count ?? 0);

  const shelves: Array<{ slug: Shelf; count: number }> = [
    { slug: 'all' as const, count: totalCount },
    { slug: 'starred' as const, count: starred.count ?? 0 },
    { slug: 'unsorted' as const, count: unsorted.count ?? 0 },
    { slug: 'archived' as const, count: archivedCount },
  ].filter((s) => s.slug === 'all' || s.count > 0);

  return (
    <div className="mx-auto max-w-2xl px-4 pt-8 md:px-6 md:pt-12">
      <Suspense fallback={null}>
        <UpgradeCelebration />
      </Suspense>
      {header}

      <div className="mt-6">
        <LibrarySearch initialQuery={q} topicNames={topicNames}>
          {readLeft && (
            <Link
              href="/read"
              className="group mt-6 flex items-center gap-4 rounded-xl border border-border bg-card p-4 transition-colors hover:border-foreground/20"
            >
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-medium">{readLeft.title}</p>
                <p className="mt-0.5 text-sm text-muted-foreground">{readLeft.detail}</p>
              </div>
              <span className="flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-brand px-4 text-sm font-medium text-brand-foreground">
                Read
                <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
              </span>
            </Link>
          )}

          {nudgeQuestion && <AskNudge question={nudgeQuestion} />}

          <Suspense fallback={null}>
            <ImportPrompt />
          </Suspense>

          {!treeResult.ok ? (
            <div className="mt-10 rounded-xl border border-border p-5" role="alert">
              <p className="font-medium">Your topics didn’t load.</p>
              <p className="mt-1 text-sm text-muted-foreground">Your bookmarks are safe. Reload to try again, or browse everything below.</p>
            </div>
          ) : filledTopics.length > 0 ? (
            <section className="mt-10" aria-labelledby="topics-heading">
              <h2 id="topics-heading" className="text-sm font-medium text-muted-foreground">
                Topics
              </h2>
              <ul className="mt-1 md:grid md:grid-cols-2 md:gap-x-8">
                {topics.map((t) => (
                  <li key={t.id} className="border-b border-border/70">
                    <Link href={`/bookmarks/${t.id}`} className="group flex min-h-[4.5rem] items-center gap-3 py-3.5">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-base font-semibold tracking-tight">{t.name}</p>
                        {hints[t.id] && <p className="mt-0.5 line-clamp-1 text-sm text-muted-foreground">{hints[t.id]}</p>}
                      </div>
                      <span className="text-sm tabular-nums text-muted-foreground">{t.bookmark_count.toLocaleString()}</span>
                      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <div className="mt-10">
              <p className="font-medium">No topics yet</p>
              <p className="mt-1 text-sm text-muted-foreground">Your bookmarks are all here — topics appear once they’ve been sorted.</p>
            </div>
          )}

          <section className="mt-10" aria-labelledby="shelves-heading">
            <h2 id="shelves-heading" className="sr-only">
              Other lists
            </h2>
            <ul className="flex flex-wrap gap-2">
              {shelves.map((s) => (
                <li key={s.slug}>
                  <Link
                    href={`/bookmarks/${s.slug}`}
                    className="inline-flex h-11 items-center gap-2 rounded-full border border-border px-4 text-sm transition-colors hover:bg-accent"
                  >
                    {SHELF_TITLES[s.slug]}
                    <span className="tabular-nums text-muted-foreground">{s.count.toLocaleString()}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        </LibrarySearch>
      </div>
    </div>
  );
}

/** What the Read prompt says, or null when there's nothing left for today. */
async function todaysReadLeft(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  storedQueue: unknown,
  unread: number
): Promise<{ title: string; detail: string } | null> {
  if (unread === 0) return null;
  const ready = {
    title: unread < 5 ? 'Today’s reading is ready' : 'Today’s five are ready',
    detail: 'A few things you saved and never opened, picked for today.',
  };
  const store = await cookies();
  const today = dayKey(new Date(), store.get('xd_tz')?.value);
  const queue = parseStoredQueue(storedQueue);
  if (!queue || queue.day !== today || queue.ids.length === 0) return ready;
  const later = new Set(queue.later);
  const open = queue.ids.filter((id) => !later.has(id));
  if (open.length === 0) return null;
  const { count } = await supabase
    .from('bookmarks')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('is_read', false)
    .eq('is_archived', false)
    .in('id', open);
  const left = count ?? 0;
  if (left === 0) return null;
  // Nothing read or skipped yet: still "ready", not "5 left from today's five".
  if (left === queue.ids.length) return ready;
  return {
    title: `${left} left from today’s ${queue.ids.length <= 5 ? 'five' : 'list'}`,
    detail: 'Pick up where you stopped.',
  };
}

/**
 * The import prompt is never speculative — each variant requires proof that
 * the person has bookmarks we didn't import:
 *
 * - With the extension (Pro): `api_depth_limit_hit`, set when a backfill
 *   exhausted X's pagination at the ~800 ceiling.
 * - Without it: their import stopped at their own plan's `libraryLimit`.
 *
 * Frequency differs by plan, deliberately: sitting at your ceiling is a
 * permanent state, so for anyone paying it is a one-time notice (dismissal
 * stored on the profile as the variant); Free keeps the standing upsell.
 * Every plan name and number comes from src/lib/plans.ts.
 */
async function ImportPrompt() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const [{ data: profile }, { data: subscription }] = await Promise.all([
    supabase
      .from('profiles')
      .select('api_depth_limit_hit, bookmarks_count, last_sync_at, import_notice_dismissed')
      .eq('id', user.id)
      .maybeSingle(),
    supabase.from('subscriptions').select('plan_tier, status').eq('user_id', user.id).maybeSingle(),
  ]);
  if (!profile) return null;

  const tier = resolveTier(subscription);
  const limits = getTierLimits(tier);
  const pro = isPro(tier);
  const reachedPlanCap = !pro && !!profile.last_sync_at && (profile.bookmarks_count ?? 0) >= limits.libraryLimit;
  if (pro ? !profile.api_depth_limit_hit : !reachedPlanCap) return null;

  const variant = pro ? 'deep_import' : 'plan_cap';
  if (pro && profile.import_notice_dismissed === variant) return null;

  const upgrade = getTierLimits(PRO_TIERS.month);
  return (
    <ImportBanner
      canDeepImport={pro}
      planName={limits.name}
      planLibraryLimit={limits.libraryLimit}
      upgradeName={upgrade.name}
      upgradeLibraryLimit={upgrade.libraryLimit}
      xApiLimit={X_API_RECENT_LIMIT}
      persistDismissal={pro}
    />
  );
}
