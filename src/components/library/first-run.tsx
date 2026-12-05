'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Loader2 } from 'lucide-react';
import { SYNC_SETTLED_EVENT, SYNC_STARTED_EVENT } from '@/components/sync/sync-button';
import { cn } from '@/lib/utils';

const POLL_MS = 2500;
/** How long to wait for the automatic first import before offering a button. */
const NUDGE_AFTER_MS = 8000;

export type FirstRunPhase = 'waiting' | 'importing' | 'grouping' | 'done' | 'nothing' | 'idle';

export interface FirstRunSnapshot {
  total: number;
  uncategorized: number;
  syncActive: boolean;
  syncSettled: boolean;
  waitedLong: boolean;
}

/**
 * Pure: what the first-run screen shows.
 *
 *   no bookmarks, sync running              → importing (connecting)
 *   no bookmarks, sync settled              → nothing   (offer to retry)
 *   no bookmarks, no sync yet, waited long  → idle      (offer the button)
 *   no bookmarks, no sync yet               → waiting
 *   bookmarks, sync running, none grouped   → importing (count so far)
 *   bookmarks, some still ungrouped         → grouping  (progress)
 *   bookmarks, all grouped, sync over       → done      (refresh into the Library)
 */
export function firstRunPhase(s: FirstRunSnapshot): FirstRunPhase {
  if (s.total === 0) {
    if (s.syncActive) return 'importing';
    if (s.syncSettled) return 'nothing';
    return s.waitedLong ? 'idle' : 'waiting';
  }
  if (s.uncategorized > 0) return s.syncActive && s.uncategorized === s.total ? 'importing' : 'grouping';
  return s.syncActive ? 'grouping' : 'done';
}

function Step({ state, title, detail }: { state: 'todo' | 'active' | 'done'; title: string; detail?: string }) {
  return (
    <li className="flex gap-3.5">
      <span
        className={cn(
          'mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border',
          state === 'done' && 'border-transparent bg-brand text-brand-foreground',
          state === 'active' && 'border-brand/40 text-brand',
          state === 'todo' && 'border-border text-muted-foreground'
        )}
      >
        {state === 'done' ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : state === 'active' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
      </span>
      <div className="min-w-0">
        <p className={cn('font-medium', state === 'todo' && 'text-muted-foreground')}>{title}</p>
        {detail && <p className="mt-0.5 text-sm text-muted-foreground">{detail}</p>}
      </div>
    </li>
  );
}

/**
 * A brand-new library filling up: the first import from X, then AI grouping
 * into topics, watched live. When both finish it refreshes into the Library.
 * The import itself is started by SyncButton (the OAuth callback lands here
 * with ?auto_sync=true); this screen listens to its events and polls the
 * backlog endpoint for counts.
 */
export function FirstRun({ initialTotal, initialUncategorized }: { initialTotal: number; initialUncategorized: number }) {
  const router = useRouter();
  const [total, setTotal] = useState(initialTotal);
  const [uncategorized, setUncategorized] = useState(initialUncategorized);
  const [syncActive, setSyncActive] = useState(false);
  const [syncSettled, setSyncSettled] = useState(false);
  const [waitedLong, setWaitedLong] = useState(false);
  const refreshed = useRef(false);

  useEffect(() => {
    const started = () => {
      setSyncActive(true);
      setSyncSettled(false);
    };
    const settled = () => {
      setSyncActive(false);
      setSyncSettled(true);
    };
    window.addEventListener(SYNC_STARTED_EVENT, started);
    window.addEventListener(SYNC_SETTLED_EVENT, settled);
    const nudge = setTimeout(() => setWaitedLong(true), NUDGE_AFTER_MS);
    return () => {
      window.removeEventListener(SYNC_STARTED_EVENT, started);
      window.removeEventListener(SYNC_SETTLED_EVENT, settled);
      clearTimeout(nudge);
    };
  }, []);

  const phase = firstRunPhase({ total, uncategorized, syncActive, syncSettled, waitedLong });

  useEffect(() => {
    if (phase === 'done' || phase === 'nothing' || phase === 'idle') return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const res = await fetch('/api/sync/categorize', { cache: 'no-store' });
        if (res.ok && alive) {
          const data = (await res.json()) as { total?: number; uncategorized?: number };
          setTotal(data.total ?? 0);
          setUncategorized(data.uncategorized ?? 0);
        }
      } catch {
        // Transient; keep polling.
      }
      if (alive) timer = setTimeout(poll, POLL_MS);
    };
    timer = setTimeout(poll, POLL_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [phase]);

  useEffect(() => {
    if (phase !== 'done' || refreshed.current) return;
    refreshed.current = true;
    router.refresh();
  }, [phase, router]);

  const grouped = Math.max(0, total - uncategorized);
  const pct = total > 0 ? Math.round((grouped / total) * 100) : 0;

  if (phase === 'nothing' || phase === 'idle') {
    return (
      <section className="py-14">
        <h2 className="text-2xl font-semibold tracking-tight">
          {phase === 'nothing' ? 'Nothing came in yet' : 'Bring in your bookmarks'}
        </h2>
        <p className="mt-2 max-w-sm text-[15px] leading-relaxed text-muted-foreground">
          {phase === 'nothing'
            ? 'The import finished without any bookmarks. If you have bookmarks on X, try again — a message above the sync button says what went wrong.'
            : 'xDigests reads the bookmarks you’ve saved on X, sorts them into topics, and picks a few to read each day.'}
        </p>
        {/* A plain link on purpose: the full page load is what starts the import. */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a
          href="/bookmarks?auto_sync=true"
          className="mt-6 inline-flex h-12 items-center rounded-full bg-foreground px-6 text-[15px] font-medium text-background"
        >
          {phase === 'nothing' ? 'Try again' : 'Import my bookmarks'}
        </a>
      </section>
    );
  }

  return (
    <section className="py-10" aria-live="polite">
      <h2 className="text-2xl font-semibold tracking-tight">Setting up your library</h2>
      <p className="mt-2 max-w-sm text-[15px] leading-relaxed text-muted-foreground">
        This takes a minute or two. You can leave this page — it keeps going.
      </p>
      <ol className="mt-8 space-y-6">
        <Step
          state={total > 0 && phase !== 'importing' && phase !== 'waiting' ? 'done' : 'active'}
          title="Bringing in your bookmarks from X"
          detail={total > 0 ? `${total.toLocaleString()} so far` : 'Connecting to X…'}
        />
        <Step
          state={phase === 'grouping' ? 'active' : phase === 'done' ? 'done' : 'todo'}
          title="Sorting them into topics"
          detail={phase === 'grouping' || phase === 'done' ? `${grouped.toLocaleString()} of ${total.toLocaleString()}` : undefined}
        />
      </ol>
      {(phase === 'grouping' || phase === 'done') && (
        <div className="mt-6 h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-brand transition-[width] duration-700" style={{ width: `${Math.max(4, pct)}%` }} />
        </div>
      )}
    </section>
  );
}
