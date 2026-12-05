import Link from 'next/link';
import { ChevronLeft } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ShelfCounts } from '@/lib/library-data';
import { SHELF_TITLES, type Shelf } from '@/lib/library-views';
import type { CategoryTree } from '@/types';

function Row({
  href,
  label,
  count,
  active,
  nested = false,
}: {
  href: string;
  label: string;
  count?: number;
  active: boolean;
  nested?: boolean;
}) {
  return (
    <li>
      <Link
        href={href}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'flex min-h-9 items-center justify-between gap-3 rounded-lg py-1.5 pr-2.5 text-sm leading-snug transition-colors',
          nested ? 'pl-6' : 'pl-2.5',
          active
            ? 'bg-accent font-medium text-foreground'
            : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
        )}
      >
        <span className="min-w-0 truncate">{label}</span>
        {count !== undefined && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{count.toLocaleString()}</span>}
      </Link>
    </li>
  );
}

const SHELF_ORDER: Shelf[] = ['all', 'starred', 'unsorted', 'archived'];

/**
 * The Library's side list on wide screens: every list and topic one click
 * away while you read, so moving between topics doesn't mean going back to
 * the Library first. Hidden below `lg`, where the back link does that job.
 *
 * `active` is the current page's slug (a shelf name or a topic id);
 * `activeRoot` is the root topic to open (the topic itself, or its parent).
 */
export function LibrarySidebar({
  tree,
  counts,
  active,
  activeRoot,
}: {
  tree: CategoryTree[];
  counts: ShelfCounts;
  active: string;
  activeRoot: string | null;
}) {
  const topics = tree
    .filter((t) => t.bookmark_count > 0 || t.id === activeRoot)
    .sort((a, b) => b.bookmark_count - a.bookmark_count || a.name.localeCompare(b.name));
  const shelves = SHELF_ORDER.filter((s) => s === 'all' || counts[s] > 0 || s === active);

  return (
    <aside className="hidden w-56 shrink-0 lg:block">
      <nav
        aria-label="Library"
        className="sticky top-[5.5rem] -ml-2.5 max-h-[calc(100dvh-7rem)] overflow-y-auto pb-6 [scrollbar-width:thin]"
      >
        <Link
          href="/bookmarks"
          className="flex min-h-9 items-center gap-1 rounded-lg py-1.5 pl-1 pr-2.5 text-sm text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          <ChevronLeft className="h-4 w-4" />
          Library
        </Link>

        <p className="mt-5 px-2.5 text-xs font-medium text-muted-foreground/80">Lists</p>
        <ul className="mt-1.5 space-y-0.5">
          {shelves.map((s) => (
            <Row key={s} href={`/bookmarks/${s}`} label={SHELF_TITLES[s]} count={counts[s]} active={active === s} />
          ))}
        </ul>

        {topics.length > 0 && (
          <>
            <p className="mt-5 px-2.5 text-xs font-medium text-muted-foreground/80">Topics</p>
            <ul className="mt-1.5 space-y-0.5">
              {topics.map((t) => {
                const children = t.id === activeRoot ? t.children.filter((c) => c.bookmark_count > 0 || c.id === active) : [];
                return (
                  <li key={t.id}>
                    <ul className="space-y-0.5">
                      <Row href={`/bookmarks/${t.id}`} label={t.name} count={t.bookmark_count} active={active === t.id} />
                      {(children.length > 1 || children.some((c) => c.id === active)) &&
                        children.map((c) => (
                          <Row
                            key={c.id}
                            href={`/bookmarks/${c.id}`}
                            label={c.name}
                            count={c.bookmark_count}
                            active={active === c.id}
                            nested
                          />
                        ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </nav>
    </aside>
  );
}
