import Link from 'next/link';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { ChevronLeft } from 'lucide-react';
import { createClient } from '@/lib/supabase/server';
import { loadCategoryTree, loadShelfCounts, type ShelfCounts } from '@/lib/library-data';
import { parseLayout, VIEW_COOKIE } from '@/lib/library-layout';
import { loadTopicSummary } from '@/lib/brief-staleness';
import { fetchViewPage, isShelf, isTopicId, SHELF_TITLES, type LibraryView, type Shelf } from '@/lib/library-views';
import { BookmarkFeed } from '@/components/library/bookmark-feed';
import { TopicSummary } from '@/components/library/topic-summary';
import { TopicMenu } from '@/components/library/topic-menu';
import { LibrarySidebar } from '@/components/library/library-sidebar';
import { cn } from '@/lib/utils';
import type { CategoryTree } from '@/types';

const EMPTY_COPY: Record<Shelf | 'topic', { title: string; body: string }> = {
  topic: { title: 'Nothing here right now', body: 'Bookmarks you move into this topic will show up here.' },
  all: { title: 'Nothing here yet', body: 'Your saved posts will show up here once they’re imported.' },
  starred: { title: 'Nothing starred yet', body: 'Tap the star on any bookmark to keep it here.' },
  unsorted: { title: 'Everything is in a topic', body: 'Nothing is waiting to be sorted.' },
  archived: { title: 'Nothing archived', body: 'Archive a bookmark to tuck it away without deleting it.' },
};

/**
 * A topic (or subtopic) by id, or one of the built-in shelves: All, Starred,
 * Not in a topic, Archived. Real topics open with a short AI summary.
 */
export default async function TopicPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!isShelf(slug) && !isTopicId(slug)) notFound();

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');

  const tree: CategoryTree[] = await loadCategoryTree().catch(() => []);
  const topicNames: Record<string, string> = {};
  for (const t of tree) {
    topicNames[t.id] = t.name;
    for (const c of t.children) topicNames[c.id] = c.name;
  }

  let view: LibraryView;
  let title: string;
  let parent: CategoryTree | null = null;
  let subtopics: CategoryTree[] = [];
  if (isShelf(slug)) {
    view = { kind: slug };
    title = SHELF_TITLES[slug];
  } else {
    const { data: topic } = await supabase
      .from('categories')
      .select('id, name, parent_id')
      .eq('id', slug)
      .eq('user_id', user.id)
      .maybeSingle();
    if (!topic) notFound();
    view = { kind: 'topic', id: topic.id, parentId: topic.parent_id };
    title = topic.name;
    parent = topic.parent_id ? tree.find((t) => t.id === topic.parent_id) ?? null : null;
    const root = parent ?? tree.find((t) => t.id === topic.id);
    subtopics = (root?.children ?? []).filter((c) => c.bookmark_count > 0);
  }

  const isRootTopic = view.kind === 'topic' && !view.parentId;
  const [pageResult, summary, shelfCounts, cookieStore] = await Promise.all([
    fetchViewPage(supabase, user.id, view, 1).then(
      (r) => ({ ok: true as const, ...r }),
      () => ({ ok: false as const, rows: [], total: 0 })
    ),
    isRootTopic ? loadTopicSummary(supabase, user.id, slug) : Promise.resolve(null),
    loadShelfCounts().catch((): ShelfCounts => ({ all: 0, starred: 0, unsorted: 0, archived: 0 })),
    cookies(),
  ]);
  const layout = parseLayout(cookieStore.get(VIEW_COOKIE)?.value);

  const backHref = parent ? `/bookmarks/${parent.id}` : '/bookmarks';
  const backLabel = parent ? parent.name : 'Library';
  const rootId = parent?.id ?? (view.kind === 'topic' ? view.id : null);
  const empty = EMPTY_COPY[view.kind];

  return (
    <div className="mx-auto max-w-6xl px-4 pt-3 md:px-6 md:pt-8 lg:flex lg:gap-10 lg:pt-10">
      <LibrarySidebar tree={tree} counts={shelfCounts} active={slug} activeRoot={rootId} />

      <div className="min-w-0 flex-1">
      {/* Below lg there is no side list, so this is the way back. */}
      <div className="-ml-3 lg:hidden">
        <Link href={backHref} className="inline-flex h-11 items-center gap-0.5 rounded-full pl-1.5 pr-3 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-5 w-5" />
          {backLabel}
        </Link>
      </div>

      <header className="mt-2 flex items-start justify-between gap-3 lg:mt-0">
        <h1 className="text-[28px] font-semibold leading-tight tracking-tight text-balance">{title}</h1>
        {view.kind === 'topic' && (
          <div className="-mr-2 -mt-1 shrink-0">
            <TopicMenu id={view.id} name={title} isSubtopic={!!view.parentId} />
          </div>
        )}
      </header>

      {rootId && subtopics.length > 1 && (
        <nav aria-label="Subtopics" className="-mx-4 mt-5 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:px-0">
          <ul className="flex w-max gap-2 md:w-auto md:flex-wrap">
            <li>
              <Link
                href={`/bookmarks/${rootId}`}
                aria-current={!parent ? 'page' : undefined}
                className={cn(
                  'inline-flex h-11 items-center rounded-full border px-4 md:h-10 text-sm whitespace-nowrap transition-colors',
                  !parent ? 'border-foreground bg-foreground text-background' : 'border-border hover:bg-accent'
                )}
              >
                All
              </Link>
            </li>
            {subtopics.map((s) => {
              const active = view.kind === 'topic' && view.id === s.id;
              return (
                <li key={s.id}>
                  <Link
                    href={`/bookmarks/${s.id}`}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'inline-flex h-11 items-center gap-1.5 rounded-full border px-4 md:h-10 text-sm whitespace-nowrap transition-colors',
                      active ? 'border-foreground bg-foreground text-background' : 'border-border hover:bg-accent'
                    )}
                  >
                    {s.name}
                    <span className={cn('tabular-nums', active ? 'text-background/70' : 'text-muted-foreground')}>{s.bookmark_count}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      )}

      {isRootTopic && summary && (
        <TopicSummary
          key={slug}
          categoryId={slug}
          initialBrief={summary.brief}
          initialStale={summary.stale}
          windowSize={summary.windowSize}
        />
      )}

      <div className="mt-5">
        {!pageResult.ok ? (
          <div className="py-12" role="alert">
            <p className="font-medium">These bookmarks didn’t load.</p>
            <p className="mt-1 text-sm text-muted-foreground">Nothing is lost. Reload the page to try again.</p>
          </div>
        ) : pageResult.rows.length === 0 ? (
          <div className="py-12">
            <p className="font-medium">{empty.title}</p>
            <p className="mt-1 text-sm text-muted-foreground">{empty.body}</p>
          </div>
        ) : (
          <BookmarkFeed
            key={slug}
            initial={pageResult.rows}
            total={pageResult.total}
            view={view}
            slug={slug}
            topicNames={topicNames}
            initialLayout={layout}
            summary={`${pageResult.total.toLocaleString()} ${pageResult.total === 1 ? 'bookmark' : 'bookmarks'}`}
          />
        )}
      </div>
      </div>
    </div>
  );
}
