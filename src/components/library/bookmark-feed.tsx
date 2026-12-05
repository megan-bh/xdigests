'use client';

import { useState } from 'react';
import { LayoutGrid, Loader2, Rows3 } from 'lucide-react';
import { toast } from 'sonner';
import { loadLibraryPage } from '@/lib/actions/bookmarks';
import { belongsIn, PAGE_SIZE, type LibraryView } from '@/lib/library-views';
import type { Bookmark } from '@/types';
import { cn } from '@/lib/utils';
import { VIEW_COOKIE } from '@/lib/library-layout';
import { BookmarkCard, type FeedLayout } from './bookmark-card';
import { applyPatch, patchBookmark, type BookmarkPatch } from './bookmark-actions';

type FeedView = LibraryView | { kind: 'search' };

const REMOVED_COPY: Record<string, string> = {
  is_archived: 'Archived',
  is_starred: 'Unstarred',
  user_category_id: 'Moved',
  restore: 'Put back in Library',
};

function rememberLayout(layout: FeedLayout) {
  try {
    document.cookie = `${VIEW_COOKIE}=${layout}; path=/; max-age=31536000; samesite=lax`;
  } catch {
    // Not remembered; the choice still holds for this page.
  }
}

const LAYOUTS: Array<{ value: FeedLayout; label: string; icon: typeof LayoutGrid }> = [
  { value: 'grid', label: 'Cards', icon: LayoutGrid },
  { value: 'list', label: 'List', icon: Rows3 },
];

/**
 * A Library list with optimistic actions. A change that takes a bookmark out
 * of this list (archive here, unstar in Starred, move out of a topic) removes
 * it at once with an Undo; anything else updates it in place. A failed PATCH
 * puts everything back as it was.
 */
export function BookmarkFeed({
  initial,
  total,
  view,
  slug,
  topicNames,
  initialLayout = 'grid',
  summary,
}: {
  initial: Bookmark[];
  total: number;
  view: FeedView;
  /** `/bookmarks/[slug]` value for "Show more"; omitted for search results. */
  slug?: string;
  /** Topic id → name, for the topic label on mixed lists. */
  topicNames?: Record<string, string>;
  /** The reader's remembered choice (the `xd_view` cookie), read by the page. */
  initialLayout?: FeedLayout;
  /** Shown left of the Cards / List switch, e.g. "42 bookmarks". Adds the switch. */
  summary?: React.ReactNode;
}) {
  const [rows, setRows] = useState(initial);
  const [seen, setSeen] = useState(initial);
  const [page, setPage] = useState(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [names, setNames] = useState<Record<string, string>>(topicNames ?? {});
  const [layout, setLayout] = useState<FeedLayout>(initialLayout);

  // A fresh server render (router.refresh after categorization) re-seeds the list.
  if (seen !== initial) {
    setSeen(initial);
    setRows(initial);
    setPage(1);
  }

  const showTopic = view.kind !== 'topic';
  const hasMore = !!slug && rows.length < total && page * PAGE_SIZE < total;

  async function change(id: string, patch: BookmarkPatch, topicName?: string | null): Promise<boolean> {
    const index = rows.findIndex((b) => b.id === id);
    if (index < 0) return false;
    const before = rows[index];
    const after = applyPatch(before, patch);
    if (topicName && after.user_category_id) setNames((n) => ({ ...n, [after.user_category_id!]: topicName }));

    const stays = belongsIn(view, after);
    setRows((list) => (stays ? list.map((b) => (b.id === id ? after : b)) : list.filter((b) => b.id !== id)));

    const restore = () =>
      setRows((list) => {
        if (stays) return list.map((b) => (b.id === id ? before : b));
        const next = list.filter((b) => b.id !== id);
        next.splice(Math.min(index, next.length), 0, before);
        return next;
      });

    const ok = await patchBookmark(id, patch);
    if (!ok) {
      restore();
      toast.error('That didn’t save. Try again.');
      return false;
    }

    if (!stays) {
      const key = patch.is_archived === false ? 'restore' : Object.keys(patch)[0];
      const undo: BookmarkPatch =
        'user_category_id' in patch
          ? { user_category_id: before.user_category_id }
          : (Object.fromEntries(Object.keys(patch).map((k) => [k, before[k as keyof BookmarkPatch]])) as BookmarkPatch);
      toast(topicName && 'user_category_id' in patch ? `Moved to ${topicName}` : REMOVED_COPY[key] ?? 'Done', {
        action: {
          label: 'Undo',
          onClick: async () => {
            restore();
            if (!(await patchBookmark(id, undo))) toast.error('Couldn’t undo that.');
          },
        },
      });
    } else if ('user_category_id' in patch) {
      toast(topicName ? `Moved to ${topicName}` : 'Taken out of its topic');
    }
    return true;
  }

  async function showMore() {
    if (!slug || loadingMore) return;
    setLoadingMore(true);
    const result = await loadLibraryPage(slug, page + 1);
    setLoadingMore(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setPage((p) => p + 1);
    setRows((list) => {
      const have = new Set(list.map((b) => b.id));
      return [...list, ...result.rows.filter((b) => !have.has(b.id))];
    });
  }

  const card = (b: Bookmark) => (
    <BookmarkCard
      bookmark={b}
      layout={layout}
      topicName={showTopic && b.user_category_id ? names[b.user_category_id] ?? null : null}
      onChange={(patch, topicName) => change(b.id, patch, topicName)}
    />
  );

  return (
    <div>
      {summary !== undefined && (
        <div className="mb-3 flex min-h-9 items-center justify-between gap-3">
          <p className="text-[15px] text-muted-foreground">{summary}</p>
          <div role="group" aria-label="Layout" className="hidden rounded-lg border border-border bg-card p-0.5 md:flex">
            {LAYOUTS.map(({ value, label, icon: Icon }) => (
              <button
                key={value}
                type="button"
                aria-pressed={layout === value}
                onClick={() => {
                  setLayout(value);
                  rememberLayout(value);
                }}
                className={cn(
                  'flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm transition-colors',
                  layout === value ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <Icon className="h-4 w-4" />
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
      {layout === 'grid' ? (
        // Two columns of cards, each card as tall as its content. Cards are
        // dealt left, right, left, right so reading across goes newest first.
        // Below md the two column wrappers dissolve (`contents`) and `order`
        // puts the cards back in one sequence, with no JavaScript involved.
        <div className="flex flex-col gap-3 md:grid md:grid-cols-2 md:items-start md:gap-4">
          {[0, 1].map((column) => (
            <div key={column} className="contents md:flex md:min-w-0 md:flex-col md:gap-4">
              {rows.map((b, i) =>
                i % 2 === column ? (
                  <div key={b.id} className="min-w-0" style={{ order: i }}>
                    {card(b)}
                  </div>
                ) : null
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="max-w-2xl">{rows.map((b) => <div key={b.id}>{card(b)}</div>)}</div>
      )}
      {hasMore && (
        <div className="pt-6 text-center">
          <button
            type="button"
            onClick={() => void showMore()}
            disabled={loadingMore}
            className="inline-flex h-11 items-center gap-2 rounded-full border border-border px-5 text-sm font-medium transition-colors hover:bg-accent disabled:opacity-60"
          >
            {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
            Show more
          </button>
        </div>
      )}
    </div>
  );
}
