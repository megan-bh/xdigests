'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, Search, X } from 'lucide-react';
import type { Bookmark } from '@/types';
import type { LibraryLayout } from '@/lib/library-layout';
import { BookmarkFeed } from './bookmark-feed';

/**
 * One explicit state. `query` on each state is the query that was *searched*,
 * not the live input, so results are never relabelled as the user keeps typing.
 */
export type SearchState =
  | { kind: 'idle' }
  | { kind: 'searching'; query: string }
  | { kind: 'results'; query: string; results: Bookmark[] }
  | { kind: 'failed'; query: string; message: string };

function syncUrl(q: string) {
  const url = new URL(window.location.href);
  if (q) url.searchParams.set('q', q);
  else url.searchParams.delete('q');
  window.history.replaceState(window.history.state, '', url.pathname + url.search);
}

async function readError(res: Response): Promise<string> {
  try {
    const data = await res.json();
    if (typeof data?.error === 'string') return data.error;
  } catch {
    // An HTML error page, not JSON.
  }
  return res.status === 429 ? 'Too many searches — wait a moment.' : 'Search didn’t go through.';
}

/**
 * The Library's one search box. It searches everything (the hybrid
 * full-text + semantic search behind /api/search) and, while a search is
 * open, its results replace the topic list passed as `children`.
 */
export function LibrarySearch({
  initialQuery = '',
  topicNames,
  heading,
  layout = 'grid',
  children,
}: {
  initialQuery?: string;
  topicNames: Record<string, string>;
  /** The page title block; on wide screens it sits beside the search box. */
  heading?: React.ReactNode;
  /** The reader's remembered layout for lists of bookmarks. */
  layout?: LibraryLayout;
  children: React.ReactNode;
}) {
  const [input, setInput] = useState(initialQuery);
  const [state, setState] = useState<SearchState>({ kind: 'idle' });
  // Only the newest request may land: bumped by every search and every clear.
  const seq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  async function run(raw: string) {
    const q = raw.trim();
    if (q.length < 2) return;
    const mine = ++seq.current;
    setState({ kind: 'searching', query: q });
    syncUrl(q);
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&mode=semantic&limit=30`);
      if (mine !== seq.current) return;
      if (!res.ok) {
        const message = await readError(res);
        if (mine === seq.current) setState({ kind: 'failed', query: q, message });
        return;
      }
      const data = await res.json();
      if (mine !== seq.current) return;
      setState({ kind: 'results', query: q, results: (data.results ?? []) as Bookmark[] });
    } catch {
      if (mine === seq.current) setState({ kind: 'failed', query: q, message: 'Search didn’t go through.' });
    }
  }

  function clear() {
    seq.current++;
    setInput('');
    setState({ kind: 'idle' });
    syncUrl('');
  }

  useEffect(() => {
    if (initialQuery) void run(initialQuery);
    // Runs once: a /bookmarks?q= link (or a redirected /search?q=) opens with its search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const form = (
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          void run(input);
        }}
        className={heading ? 'relative w-full md:max-w-md' : 'relative w-full'}
      >
        <Search className="pointer-events-none absolute left-4 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          type="search"
          enterKeyHint="search"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && clear()}
          placeholder="Search everything you’ve saved"
          aria-label="Search your bookmarks"
          data-library-search
          className="h-12 w-full rounded-xl border border-border bg-card pl-11 pr-12 text-base outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/80 focus:border-foreground/25 focus:ring-4 focus:ring-ring/10 [&::-webkit-search-cancel-button]:hidden"
        />
        {(input || state.kind !== 'idle') && (
          <button
            type="button"
            onClick={clear}
            aria-label="Clear search"
            className="absolute right-0.5 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
          >
            <X className="h-[18px] w-[18px]" />
          </button>
        )}
      </form>
  );

  return (
    <div>
      {heading ? (
        <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between md:gap-8">
          {heading}
          {form}
        </div>
      ) : (
        form
      )}

      {state.kind === 'idle' && children}

      {state.kind === 'searching' && (
        <p className="flex items-center gap-2 py-10 text-sm text-muted-foreground" aria-live="polite">
          <Loader2 className="h-4 w-4 animate-spin" />
          Searching for “{state.query}”…
        </p>
      )}

      {state.kind === 'failed' && (
        <div className="py-10" role="alert">
          <p className="font-medium">{state.message}</p>
          <p className="mt-1 text-sm text-muted-foreground">Your search for “{state.query}” didn’t finish.</p>
          <button
            type="button"
            onClick={() => void run(state.query)}
            className="mt-4 inline-flex h-11 items-center rounded-full border border-border px-5 text-sm font-medium hover:bg-accent"
          >
            Try again
          </button>
        </div>
      )}

      {state.kind === 'results' && (
        <section aria-live="polite" className="mx-auto mt-6 max-w-4xl">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-sm text-muted-foreground">
              {state.results.length === 0
                ? 'No matches'
                : `${state.results.length} ${state.results.length === 1 ? 'match' : 'matches'} for “${state.query}”`}
            </h2>
            <button type="button" onClick={clear} className="h-11 text-sm font-medium text-brand">
              Back to topics
            </button>
          </div>
          {state.results.length === 0 ? (
            <div className="py-10">
              <p className="font-medium">Nothing you’ve saved matches “{state.query}”.</p>
              <p className="mt-1 text-sm text-muted-foreground">Try fewer words, or describe the idea instead of the exact phrase.</p>
            </div>
          ) : (
            <BookmarkFeed key={`${state.query}:${seq.current}`} initial={state.results} total={state.results.length} view={{ kind: 'search' }} topicNames={topicNames} initialLayout={layout} />
          )}
        </section>
      )}
    </div>
  );
}
