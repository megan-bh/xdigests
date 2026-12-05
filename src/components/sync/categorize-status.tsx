'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Orbit, Check } from 'lucide-react';
import { revalidateBookmarkData } from '@/lib/actions/bookmarks';
import { SYNC_STARTED_EVENT, SYNC_SETTLED_EVENT } from './sync-button';

/**
 * Header pill showing AI categorization progress.
 *
 * Categorization runs server-side after both import paths — inline after an
 * API sync, fire-and-forget after an extension ingest — so for a large import
 * it grinds for minutes with nothing visible in the UI. This polls the
 * backlog (two head counts, cheap) and shows "Categorizing · N left" with a
 * thin progress bar while work remains.
 *
 * Polling is *conditional*. The dashboard layout ships the current
 * uncategorized count as `initial`, so a user with an empty backlog and no
 * fresh sync has zero polling load — even across N open tabs. Polling starts
 * on two triggers only:
 *   1. `initial > 0` (a backlog exists — the deploy-mid-categorize self-heal
 *      path CLAUDE.md documents); or
 *   2. the SyncButton dispatches `SYNC_STARTED_EVENT` (the user just kicked
 *      off a run and is about to generate fresh work).
 * Once a run drains to 0, polling stops entirely rather than dropping to the
 * old idle cadence — it restarts only when a new sync fires the event.
 *
 * Progress needs a baseline: the backlog only ever counts down, so the first
 * non-zero reading of a burst is remembered as 100%-to-do. When the backlog
 * grows (a new import landed mid-run), the baseline resets to the new peak.
 *
 * ## State machine (`categorizeTransition`, pure)
 *
 * One value instead of four useStates and four refs. `syncActive` is true
 * between SYNC_STARTED and SYNC_SETTLED: a 0 reading then means "the import
 * hasn't produced work yet", not "nothing to do", so it must not stop polling.
 *
 *   state     event                      next                      effect
 *   dormant   SYNC_STARTED               watching(sync)            start polling
 *   flash     SYNC_STARTED               watching(sync)            flash ends early
 *   watching  POLLED n>0                 draining(n, n)
 *   watching  POLLED 0, sync active      watching
 *   watching  POLLED 0, sync settled     dormant                   refresh (nothing watched)
 *   draining  POLLED n>0                 draining(n, max(base,n))
 *   draining  POLLED 0, sync active      watching
 *   draining  POLLED 0, sync settled     flash                     refresh
 *   flash     FLASH_ELAPSED(this flash)  dormant
 *   watching/draining  SYNC_STARTED/SETTLED   same, syncActive = true/false
 *   anything else                        unchanged (a late poll, a stale timer)
 *
 * "refresh" = invalidate the cached sidebar, then router.refresh(). Exactly one
 * per watch period, because it fires only on leaving the polling states.
 *
 * Bugs the old encoding caused: the flash timer was never cleared (a second
 * flash was cut short by the first's timer — now the timer is bound to its
 * flash and cleared on exit); "Categorized" outranked a fresh backlog (a new
 * sync inside the 4s flash showed the tick instead of progress — states are
 * now exclusive); and a poll in flight at unmount still ran setState and
 * router.refresh().
 */
const IDLE_POLL_MS = 60_000;
const ACTIVE_POLL_MS = 3_000;
const DONE_FLASH_MS = 4_000;

export type CategorizeState =
  | { kind: 'dormant' }
  | { kind: 'watching'; syncActive: boolean }
  | { kind: 'draining'; backlog: number; baseline: number; syncActive: boolean }
  | { kind: 'flash' };

export type CategorizeEvent =
  | { type: 'SYNC_STARTED' }
  | { type: 'SYNC_SETTLED' }
  | { type: 'POLLED'; uncategorized: number }
  /** Carries the flash it was scheduled for; any other state ignores it. */
  | { type: 'FLASH_ELAPSED'; flash: CategorizeState };

export interface CategorizeStep {
  state: CategorizeState;
  /** Invalidate the sidebar cache and router.refresh() — the backlog drained while we watched. */
  refresh: boolean;
}

export function initialCategorizeState(initial: number): CategorizeState {
  return initial > 0
    ? { kind: 'draining', backlog: initial, baseline: initial, syncActive: false }
    : { kind: 'dormant' };
}

export const isPolling = (s: CategorizeState) => s.kind === 'watching' || s.kind === 'draining';

export function categorizeTransition(state: CategorizeState, event: CategorizeEvent): CategorizeStep {
  const stay = { state, refresh: false };
  switch (event.type) {
    case 'SYNC_STARTED':
      if (state.kind === 'draining' || state.kind === 'watching') {
        return state.syncActive ? stay : { state: { ...state, syncActive: true }, refresh: false };
      }
      return { state: { kind: 'watching', syncActive: true }, refresh: false };

    case 'SYNC_SETTLED':
      if (state.kind === 'draining' || state.kind === 'watching') {
        return state.syncActive ? { state: { ...state, syncActive: false }, refresh: false } : stay;
      }
      return stay;

    case 'POLLED': {
      if (state.kind !== 'watching' && state.kind !== 'draining') return stay; // late poll after stop
      const n = Math.max(0, event.uncategorized);
      if (n > 0) {
        const baseline = state.kind === 'draining' ? Math.max(state.baseline, n) : n;
        return { state: { kind: 'draining', backlog: n, baseline, syncActive: state.syncActive }, refresh: false };
      }
      if (state.syncActive) {
        return state.kind === 'watching' ? stay : { state: { kind: 'watching', syncActive: true }, refresh: false };
      }
      // Drained with no sync running. Only flash for work we actually watched
      // happen; a tick for "there was nothing to do" is just noise. Refresh
      // either way — a small library often finishes before the first poll
      // lands, and the categories would otherwise sit unseen in the database.
      return { state: state.kind === 'draining' ? { kind: 'flash' } : { kind: 'dormant' }, refresh: true };
    }

    case 'FLASH_ELAPSED':
      return state.kind === 'flash' && state === event.flash ? { state: { kind: 'dormant' }, refresh: false } : stay;
  }
}

interface CategorizeStatusProps {
  initial?: number;
}

export function CategorizeStatus({ initial = 0 }: CategorizeStatusProps) {
  const router = useRouter();
  const [state, setState] = useState<CategorizeState>(() => initialCategorizeState(initial));
  // Mirror for the poll loop and event handlers, which run outside render and
  // need the state *now*, not the one their closure captured.
  const stateRef = useRef(state);
  const mountedRef = useRef(true);

  const apply = useCallback((event: CategorizeEvent): boolean => {
    const { state: next, refresh } = categorizeTransition(stateRef.current, event);
    if (next !== stateRef.current) {
      stateRef.current = next;
      setState(next);
    }
    return refresh;
  }, []);

  // Invalidate the cached sidebar tree first — router.refresh() alone
  // re-renders against the still-cached (pre-categorization) data, so the new
  // categories would not appear until the 10-min TTL expired.
  const refreshAfterDrain = useCallback(async () => {
    try {
      await revalidateBookmarkData();
    } catch {
      // Best-effort; the router.refresh below still runs.
    }
    if (mountedRef.current) router.refresh();
  }, [router]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Cross-component signal: a user-initiated sync flips polling on so we
  // catch the fresh backlog even when we started this session at zero.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSyncStarted = () => { apply({ type: 'SYNC_STARTED' }); };
    const onSyncSettled = () => { apply({ type: 'SYNC_SETTLED' }); };
    window.addEventListener(SYNC_STARTED_EVENT, onSyncStarted);
    window.addEventListener(SYNC_SETTLED_EVENT, onSyncSettled);
    return () => {
      window.removeEventListener(SYNC_STARTED_EVENT, onSyncStarted);
      window.removeEventListener(SYNC_SETTLED_EVENT, onSyncSettled);
    };
  }, [apply]);

  const polling = isPolling(state);

  useEffect(() => {
    if (!polling) return;

    let timer: ReturnType<typeof setTimeout>;
    // Set on cleanup — leaving the polling states or unmounting. A response
    // that lands after that belongs to a watch period that no longer exists.
    let stopped = false;

    async function poll() {
      try {
        const res = await fetch('/api/sync/categorize');
        if (stopped) return;
        if (res.ok) {
          const data = await res.json();
          if (stopped) return;
          if (apply({ type: 'POLLED', uncategorized: data.uncategorized ?? 0 })) {
            void refreshAfterDrain();
          }
        }
      } catch {
        // Transient — keep polling.
      }
      if (stopped) return;
      const now = stateRef.current;
      // Drained: stop entirely. Restart only when the SyncButton fires
      // SYNC_STARTED_EVENT — dropping to a 60s idle poll from every open tab is
      // the exact baseline load this whole change removes.
      if (!isPolling(now)) return;
      timer = setTimeout(poll, now.kind === 'draining' ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    }

    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [polling, apply, refreshAfterDrain]);

  // The flash timer belongs to one flash: cleared when that flash ends for any
  // reason, and its event names the flash it was for.
  const flash = state.kind === 'flash' ? state : null;
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => apply({ type: 'FLASH_ELAPSED', flash }), DONE_FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash, apply]);

  if (state.kind === 'flash') {
    return (
      <span className="hidden items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 sm:flex">
        <Check className="h-3 w-3" />
        Categorized
      </span>
    );
  }

  if (state.kind !== 'draining') return null;

  const { backlog, baseline } = state;
  const pct = baseline > 0 ? Math.max(4, Math.round((1 - backlog / baseline) * 100)) : 4;

  return (
    <span
      className="hidden items-center gap-2 rounded-full border border-border/60 bg-muted/50 px-2.5 py-1 text-[11px] font-medium text-muted-foreground sm:flex"
      title={`AI is grouping your bookmarks — ${backlog} to go`}
    >
      <Orbit className="h-3 w-3 animate-spin text-primary [animation-duration:2.5s]" />
      <span className="whitespace-nowrap">Categorizing · {backlog.toLocaleString()} left</span>
      <span className="h-1 w-12 overflow-hidden rounded-full bg-border/60">
        <span
          className="block h-full rounded-full bg-primary transition-all duration-700"
          style={{ width: `${pct}%` }}
        />
      </span>
    </span>
  );
}
