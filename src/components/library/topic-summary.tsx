'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { BriefContent, CategoryBrief } from '@/types';

/** Topics smaller than this get no summary: there's nothing to synthesize. */
export const MIN_SUMMARY_POSTS = 3;

type State =
  | { kind: 'ready'; brief: CategoryBrief; stale: boolean }
  | { kind: 'none' }
  | { kind: 'generating' }
  | { kind: 'failed'; message: string };

function timeAgo(iso: string): string {
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months === 1 ? 'a month ago' : `${months} months ago`;
}

/**
 * "What's in here" — a short AI summary at the top of a topic: the core
 * insight and the three strongest ideas, generated from the topic's newest
 * posts (the existing brief, POST /api/categories/[id]/brief). Generated on
 * the first visit, cached after; refreshable when new posts arrive.
 */
export function TopicSummary({
  categoryId,
  initialBrief,
  initialStale,
  windowSize,
}: {
  categoryId: string;
  initialBrief: CategoryBrief | null;
  initialStale: boolean;
  /** How many posts a summary reads (the newest, capped). */
  windowSize: number;
}) {
  const [state, setState] = useState<State>(
    initialBrief ? { kind: 'ready', brief: initialBrief, stale: initialStale } : { kind: 'none' }
  );
  const started = useRef(false);

  async function generate() {
    setState({ kind: 'generating' });
    try {
      const res = await fetch(`/api/categories/${categoryId}/brief`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.brief) {
        setState({
          kind: 'failed',
          message:
            res.status === 429
              ? 'Summaries are busy right now — try again in a few minutes.'
              : 'Couldn’t summarize this topic right now.',
        });
        return;
      }
      setState({ kind: 'ready', brief: data.brief, stale: false });
    } catch {
      setState({ kind: 'failed', message: 'Couldn’t summarize this topic right now.' });
    }
  }

  // First visit: summarize without being asked. Once per mount (StrictMode
  // mounts effects twice in dev; the ref keeps it to one request).
  useEffect(() => {
    if (initialBrief || windowSize < MIN_SUMMARY_POSTS || started.current) return;
    started.current = true;
    void generate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (windowSize < MIN_SUMMARY_POSTS && state.kind === 'none') return null;

  return (
    <section aria-labelledby="summary-heading" className="mt-6 rounded-2xl border border-border bg-card p-5 md:p-6">
      <h2 id="summary-heading" className="text-[13px] font-medium text-brand">
        What’s in here
      </h2>

      {state.kind === 'generating' && (
        <div aria-live="polite" className="mt-3">
          <p className="text-sm text-muted-foreground">Reading {windowSize} posts…</p>
          <div className="mt-4 space-y-2.5" aria-hidden>
            {[96, 88, 92, 60].map((w, i) => (
              <div key={i} className="h-3.5 animate-pulse rounded bg-muted" style={{ width: `${w}%` }} />
            ))}
          </div>
        </div>
      )}

      {state.kind === 'failed' && (
        <div className="mt-2" role="alert">
          <p className="text-[15px]">{state.message}</p>
          <button type="button" onClick={() => void generate()} className="mt-2 h-11 text-sm font-medium text-brand">
            Try again
          </button>
        </div>
      )}

      {state.kind === 'none' && (
        <button type="button" onClick={() => void generate()} className="mt-2 h-11 text-sm font-medium text-brand">
          Summarize this topic
        </button>
      )}

      {state.kind === 'ready' && <Summary brief={state.brief} stale={state.stale} onRefresh={() => void generate()} />}
    </section>
  );
}

function Summary({ brief, stale, onRefresh }: { brief: CategoryBrief; stale: boolean; onRefresh: () => void }) {
  const [open, setOpen] = useState(false);
  const c = brief.content as BriefContent & { tldr?: string };
  const core = c.synthesis || c.tldr || '';
  const ideas = (c.keyIdeas ?? []).slice(0, 3);
  // Short by default — the bookmarks are the page; the summary is the way in.
  const long = core.length > 280 || ideas.length > 0;
  return (
    <>
      <p className={cn('mt-2 max-w-[72ch] text-[16px] leading-relaxed text-foreground', !open && long && 'line-clamp-4')}>{core}</p>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="mt-1 h-11 text-sm font-medium text-brand"
        >
          {open ? 'Show less' : 'Read the whole summary'}
        </button>
      )}
      {open && ideas.length > 0 && (
        <ul className="mt-4 max-w-[72ch] space-y-2.5">
          {ideas.map((idea, i) => (
            <li key={i} className="flex gap-3 text-[15px] leading-snug">
              <span className="mt-[0.55em] size-1.5 shrink-0 rounded-full bg-brand" aria-hidden />
              <span>{idea.claim}</span>
            </li>
          ))}
        </ul>
      )}
      {/* The toggle and Refresh are 44px tap targets; their padding is the gap,
          so don't add a margin on top of it, and let the last row bleed into the card's padding. */}
      <div
        className={cn(
          '-mb-2.5 flex flex-wrap items-center gap-x-3 text-[13px] text-muted-foreground',
          long && !(open && ideas.length > 0) ? 'mt-0' : 'mt-2'
        )}
      >
        <span>
          From {brief.bookmark_count_at_generation} posts · {timeAgo(brief.generated_at)}
        </span>
        <button
          type="button"
          onClick={onRefresh}
          className={cn(
            'inline-flex h-11 items-center gap-1.5 font-medium',
            stale ? 'text-brand' : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {stale ? 'New posts — refresh' : 'Refresh'}
        </button>
      </div>
    </>
  );
}
