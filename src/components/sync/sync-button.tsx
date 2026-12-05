'use client';

import { useState, useEffect, useReducer, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { RefreshCw, Loader2, Check, AlertCircle, Info, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  getExtensionStatus,
  isExtensionPresent,
  readExtensionStatus,
  requestExtensionSync,
  type ExtensionPause,
} from '@/lib/extension-bridge';
import {
  SYNC_IDLE,
  classifyExtensionRun,
  isWorking,
  linkFromRead,
  syncButtonReducer,
  type ExtensionLink,
  type ExtensionPauseReason,
  type ExtensionRunOutcome,
} from '@/components/sync/sync-machine';
import { PLANS, X_API_RECENT_LIMIT } from '@/lib/plans';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function timeAgo(date: Date): string {
  const now = new Date();
  const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);

  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  // Fixed locale + UTC so the server render and the browser agree (no hydration mismatch).
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * A backfill is delivered in slices: each POST /api/sync runs until its time
 * budget expires and reports `resumable: true` if more remains. The server
 * deliberately waives the cooldown while a backfill is in flight, so we can
 * call straight back. The cap is a circuit breaker, not an expected ceiling.
 */
const MAX_SYNC_ITERATIONS = 20;

/**
 * Extension import pacing.
 *
 * A Deep Import is genuinely long — the extension paces uploads at ~6.5s per
 * 100-bookmark batch to stay under the ingest rate limit, so 5,000 bookmarks is
 * north of five minutes before page fetching is counted. The ceiling is a
 * runaway guard, not an expected duration; hitting it stops the *polling*, not
 * the import, which carries on in the background.
 */
const EXTENSION_SYNC_TIMEOUT_MS = 15 * 60 * 1000;
const EXTENSION_POLL_MS = 1500;
/**
 * How long to wait for `syncing` to flip true before concluding the run never
 * started. Generous because the service worker may be cold and has to open a
 * tab and wait on X's first response.
 */
const EXTENSION_START_GRACE_MS = 25 * 1000;
/**
 * No successful status read for this long means the extension is gone (worker
 * crashed for good, extension disabled or updated mid-run). A service-worker
 * restart costs a few seconds of missed polls, so this is well clear of that.
 */
const EXTENSION_LOST_CONTACT_MS = 60 * 1000;
/** How long the success / error icon shows before the button returns to idle. */
const SETTLED_DISPLAY_MS = 2500;
const EXTENSION_SYNC_TOAST_ID = 'extension-sync-in-progress';

interface SyncResponse {
  bookmarks_synced?: number;
  total_bookmarks?: number;
  is_first_sync?: boolean;
  resumable?: boolean;
  depth_limit_hit?: boolean;
  error?: string;
  code?: string;
  retry_after?: number;
  upgrade?: boolean;
}

/**
 * Surface extension-started work without duplicating the detailed progress UI
 * for a sync started from this page. The ref keeps repeated focus events from
 * producing a stack of identical notifications.
 */
function updateExtensionSyncNotice(
  extensionStatus: { syncing?: boolean },
  announced: { current: boolean },
  startedHere: { current: boolean }
) {
  if (!extensionStatus.syncing) {
    announced.current = false;
    return;
  }
  if (announced.current || startedHere.current) return;

  announced.current = true;
  toast.info('Bookmark sync in progress in extension', {
    id: EXTENSION_SYNC_TOAST_ID,
    description: 'You can keep using xDigests while the extension finishes.',
    duration: 8000,
  });
}

/** Installed but not answering — almost always a page opened before an extension update. */
function toastExtensionUnresponsive() {
  toast.info('The xDigests extension stopped responding.', {
    description: 'Reload this page to reconnect it. Any import in progress is unaffected.',
    action: { label: 'Reload', onClick: () => window.location.reload() },
  });
}

/** Codes that mean "not now" rather than "something broke". */
const SOFT_CODES = new Set([
  'sync_in_progress',
  'cooldown',
  'daily_limit',
  'fair_use_limit',
  'credits_exhausted',
  'x_api_unavailable',
]);

function formatRetryAfter(seconds: number): string {
  if (seconds < 60) return 'in a moment';
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 24) return `in ${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.ceil(hours / 24);
  return `in ${days} day${days === 1 ? '' : 's'}`;
}

export interface SyncButtonInitial {
  lastSyncAt: string | null;
  libraryLimit: number | null;
  /**
   * The user is on Pro (`isPro`), so the Chrome extension can be their pipe.
   * Still named for the retired Premium plan because the dashboard layout sets
   * it; rename both together.
   */
  isPremium: boolean;
}

/**
 * Broadcast when the user kicks off a sync. CategorizeStatus listens so it
 * can start polling even from an initial-zero backlog state — the fresh
 * import is exactly what creates categorization work.
 */
export const SYNC_STARTED_EVENT = 'xdigests:sync-started';
/**
 * Fired once the whole sync flow has settled (imported, categorization
 * attempted, toasts shown). CategorizeStatus keeps polling until it sees this,
 * so it can't decide "backlog is 0, nothing to do" in the moment between the
 * sync starting and the first bookmark landing. Every run fires it exactly
 * once — `settle` is the only exit, and `handleSync` guarantees it is reached.
 */
export const SYNC_SETTLED_EVENT = 'xdigests:sync-settled';

interface SyncButtonProps {
  initial?: SyncButtonInitial;
}

/**
 * The header's one-click sync. Its state machines (button lifecycle,
 * extension link, extension-run outcome) are pure functions in
 * `sync-machine.ts`; this component performs the side effects they call for.
 */
export function SyncButton({ initial }: SyncButtonProps = {}) {
  const router = useRouter();
  const [state, dispatch] = useReducer(syncButtonReducer, SYNC_IDLE);
  // Seeded from the server render (dashboard layout already reads the profile
  // + subscription) so a page load no longer needs a `/api/sync/usage` fetch
  // just to paint the header. The route stays — it's used elsewhere and after
  // sync completion — this just kills the per-nav baseline call.
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(initial?.lastSyncAt ?? null);
  const [, setTick] = useState(0);

  const libraryLimit = initial?.libraryLimit ?? null;
  const proUser = initial?.isPremium ?? false;

  // Pro only: can this sync go through the extension? See ExtensionLink.
  const [link, setLink] = useState<ExtensionLink>(proUser ? 'probing' : 'absent');
  // A sync requested before its pipe is known (the OAuth auto-sync, or a click
  // while the Pro probe is still running). Started once `link` settles.
  const [autoSyncPending, setAutoSyncPending] = useState(false);
  const extensionSyncAnnouncedRef = useRef(false);
  const syncStartedHereRef = useRef(false);
  // One run at a time. A ref, not state: a double click lands before React
  // re-renders the disabled button.
  const runInFlightRef = useRef(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
  }, []);

  // The OAuth callback appends ?auto_sync=true for a user who has never
  // synced, so their first import starts on its own instead of dropping them
  // on an empty library they have to figure out how to fill. The param is
  // stripped immediately so a refresh doesn't re-trigger it.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('auto_sync') !== 'true') return;

    params.delete('auto_sync');
    const query = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (query ? `?${query}` : ''));

    // Queued rather than fired here: for a Pro user the extension probe is
    // still running, and a connected extension should do the import (full
    // history, no X API spend). The effect below starts it once we know which
    // pipe to use — the API when the extension isn't there.
    setAutoSyncPending(true);
    // Intentionally runs once on mount.
  }, []);

  // Start a queued sync as soon as the path is known. Free never probes, so
  // it fires immediately; Pro waits the ~3s the probe can take.
  useEffect(() => {
    if (!autoSyncPending) return;
    if (proUser && link === 'probing') return;
    setAutoSyncPending(false);
    void handleSync();
    // handleSync is recreated every render; the guards above make this fire once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSyncPending, proUser, link]);

  // Update relative time every minute
  useEffect(() => {
    if (!lastSyncAt) return;
    const interval = setInterval(() => setTick(t => t + 1), 60000);
    return () => clearInterval(interval);
  }, [lastSyncAt]);

  /**
   * Probe for the extension, Pro only — the only plan the extension will
   * ingest for.
   *
   * Retried rather than read once: the bridge is registered dynamically by the
   * service worker on startup, so on a cold load the <html> flag can land after
   * React mounts. Three attempts over ~3s covers that without making a user
   * without the extension wait for anything.
   */
  useEffect(() => {
    if (!proUser) return;
    let cancelled = false;

    const probe = async () => {
      let observed: ExtensionLink = 'absent';
      for (const delay of [0, 900, 2200]) {
        if (delay) await sleep(delay);
        if (cancelled) return;
        if (!isExtensionPresent()) continue;
        const read = await readExtensionStatus(3000);
        if (cancelled) return;
        observed = linkFromRead(read);
        // An error can be a worker still waking; only an answer is final.
        if (read.kind !== 'ok') continue;
        setLink(observed);
        updateExtensionSyncNotice(read.status, extensionSyncAnnouncedRef, syncStartedHereRef);
        return;
      }
      if (!cancelled) setLink(observed);
    };

    void probe();
    return () => { cancelled = true; };
  }, [proUser]);

  // A user commonly starts the import from the extension popup and then
  // returns to an already-open xDigests tab. One status check on focus makes
  // that work visible without running a background polling loop.
  useEffect(() => {
    if (!proUser || link !== 'connected') return;
    let cancelled = false;
    let checking = false;

    const checkActivity = async () => {
      if (checking || document.visibilityState === 'hidden') return;
      checking = true;
      const current = await getExtensionStatus(2500).catch(() => null);
      checking = false;
      if (cancelled || !current) return;
      updateExtensionSyncNotice(current, extensionSyncAnnouncedRef, syncStartedHereRef);
    };

    const onFocus = () => { void checkActivity(); };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkActivity();
    };

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [proUser, link]);

  /** Enter `syncing`. Cancels a pending settled→idle reset from the previous run. */
  const beginRun = (progress: number, label: string) => {
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    dispatch({ type: 'start', progress, label });
    if (typeof window !== 'undefined') {
      // Wake CategorizeStatus: it stays dormant when the backlog starts at 0,
      // but a sync run is exactly what generates fresh work, so it needs to
      // start polling now rather than waiting for a nav or a refresh.
      window.dispatchEvent(new CustomEvent(SYNC_STARTED_EVENT));
    }
  };

  /** The single exit from a run. */
  const settle = (outcome: 'success' | 'error' | 'idle') => {
    runInFlightRef.current = false;
    syncStartedHereRef.current = false;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SYNC_SETTLED_EVENT));
    }
    dispatch({ type: 'settle', outcome });
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = outcome === 'idle'
      ? null
      : setTimeout(() => {
          resetTimerRef.current = null;
          dispatch({ type: 'reset' });
        }, SETTLED_DISPLAY_MS);
  };

  /**
   * Turns a typed sync failure into something a person can act on. Nothing here
   * should read as "your data is gone" — the sync engine never destroys
   * bookmarks, so platform hiccups are framed as "try again shortly".
   */
  const reportSyncError = (data: SyncResponse) => {
    const code = data.code ?? 'failed';
    const fallback = data.error || 'Sync failed. Your existing bookmarks are unaffected.';
    const upgradeAction = {
      label: 'See Pro',
      onClick: () => router.push('/pricing'),
    };
    const proSyncMinutes = Math.round(PLANS.pro_monthly.syncCooldownMs / 60000);
    const reconnectAction = {
      label: 'Reconnect',
      onClick: () => { window.location.href = '/api/auth/x'; },
    };

    switch (code) {
      case 'unauthorized':
        toast.error('Please log in again to sync.', {
          action: { label: 'Log in', onClick: () => router.push('/login') },
        });
        break;

      case 'no_x_account':
      case 'auth_expired':
        toast.error(
          code === 'auth_expired'
            ? 'Your X connection expired. Reconnect to keep syncing.'
            : 'Connect your X account to import bookmarks.',
          { action: reconnectAction }
        );
        break;

      case 'sync_in_progress':
        toast.info('A sync is already running. Give it a moment.');
        break;

      case 'cooldown':
        toast.info(
          data.retry_after
            ? `Already synced recently — try again ${formatRetryAfter(data.retry_after)}.`
            : fallback,
          data.upgrade
            ? { action: upgradeAction, description: `Pro can sync again every ${proSyncMinutes} minutes.` }
            : undefined
        );
        break;

      case 'library_limit':
        toast.error(fallback, data.upgrade ? { action: upgradeAction } : undefined);
        break;

      case 'daily_limit':
      case 'fair_use_limit':
        toast.info(fallback);
        break;

      case 'credits_exhausted':
      case 'x_api_unavailable':
        toast.info('Sync is paused for a few minutes.', {
          description: 'Your bookmarks are safe — try again shortly and we\'ll pick up where we left off.',
        });
        break;

      default:
        toast.error(fallback);
    }
  };

  /** Tells the user why the extension's upload queue stopped early. */
  const reportExtensionPause = (reason: ExtensionPauseReason) => {
    if (reason === 'interrupted') {
      toast.info('The import was interrupted.', {
        description: 'Press sync to pick it back up — everything captured so far is kept.',
      });
      return;
    }
    if (reason === 'error') {
      toast.info('Upload paused after an error.', {
        description: 'The extension retries on its own — nothing is lost.',
      });
      return;
    }
    if (reason === 'needs_reconnect' || reason === 'no_api_key') {
      // The server rejected the extension's key (revoked, or a different
      // account). The queue is intact; a fresh key resumes it.
      setLink('disconnected');
      toast.error('The extension was disconnected from your account.', {
        description: 'Reconnect it to upload the bookmarks it has queued — nothing is lost.',
        action: { label: 'Reconnect', onClick: () => router.push('/extension/connect') },
      });
      return;
    }
    if (reason === 'needs_upgrade') {
      toast.info('Importing with the Chrome extension needs an active Pro plan.', {
        description: 'Your captured bookmarks are saved and will upload once the plan is active.',
        action: { label: 'Billing', onClick: () => router.push('/billing') },
      });
      return;
    }
    toast.info('Import paused briefly to stay under the rate limit.', {
      description: 'It resumes on its own — nothing is lost.',
    });
  };

  /** Acts on what an extension import amounted to (see classifyExtensionRun). */
  const finishExtensionRun = (outcome: ExtensionRunOutcome) => {
    const markImported = (count: number) => {
      if (count <= 0) return;
      setLastSyncAt(new Date().toISOString());
      router.refresh();
    };

    switch (outcome.kind) {
      case 'paused':
        reportExtensionPause(outcome.reason);
        markImported(outcome.imported);
        settle('idle');
        return;

      case 'already_running':
        // "Sync already in progress" is the common one, and it isn't a failure.
        toast.info('An import is already running.');
        settle('idle');
        return;

      case 'refused':
        toast.info(outcome.message);
        settle('idle');
        return;

      case 'never_started':
        toast.info('The extension didn\'t start an import.', {
          description: 'Open the extension and try Sync Now.',
        });
        settle('idle');
        return;

      case 'lost_contact':
        toast.error('Lost contact with the extension. Open it to check on the import.');
        markImported(outcome.imported);
        settle('error');
        return;

      case 'still_running':
        // The polling deadline is a runaway guard, not the import's end.
        toast.info('Your import is still running in the extension.', {
          description: 'It keeps going in the background — new bookmarks show up as they land.',
        });
        markImported(outcome.imported);
        settle('idle');
        return;

      case 'imported':
        setLastSyncAt(new Date().toISOString());
        toast.success(`Imported ${outcome.count} bookmark${outcome.count === 1 ? '' : 's'}`, {
          description: 'Categorization runs in the background.',
        });
        settle('success');
        router.refresh();
        return;

      case 'caught_up':
        toast.success('You\'re all caught up');
        settle('success');
        router.refresh();
        return;
    }
  };

  /**
   * Pro sync, routed through the connected extension instead of `/api/sync`.
   *
   * Completion is judged by polling `getExtensionStatus()`, not by awaiting the
   * sync response: that reply only arrives when the whole run finishes, and an
   * MV3 service worker can be torn down and restarted mid-import, in which case
   * it never arrives at all. Polling survives that; awaiting would hang.
   */
  const handleExtensionSync = async () => {
    syncStartedHereRef.current = true;
    beginRun(8, 'Starting extension import...');

    // Pre-flight: re-read the link, the probe result may be minutes old.
    const pre = await readExtensionStatus();
    if (pre.kind !== 'ok' || !pre.status.connected) {
      const current = linkFromRead(pre);
      setLink(current);
      settle('idle');
      if (current === 'unresponsive') toastExtensionUnresponsive();
      else router.push('/extension/connect');
      return;
    }

    // totalSynced is cumulative across all time, so this run's count is a diff.
    const baseline = pre.status.totalSynced;
    const startedAt = Date.now();

    let refusal: string | null = null;
    // Deliberately not awaited — see the doc comment above.
    void requestExtensionSync(EXTENSION_SYNC_TIMEOUT_MS).then((result) => {
      if (result?.error) refusal = result.error;
    });

    let sawSyncing = pre.status.syncing;
    let stillSyncing = pre.status.syncing;
    let imported = 0;
    let paused: ExtensionPause | null = null;
    let polls = 0;
    let lastSeenAt = startedAt;
    let reachedEnd = false;
    let lostContact = false;

    while (Date.now() - startedAt < EXTENSION_SYNC_TIMEOUT_MS) {
      await sleep(EXTENSION_POLL_MS);
      polls++;

      const status = await getExtensionStatus();
      if (status) {
        lastSeenAt = Date.now();
        if (status.syncing) sawSyncing = true;
        stillSyncing = status.syncing;
        imported = Math.max(0, status.totalSynced - baseline);
        paused = status.paused;
        dispatch({
          type: 'progress',
          progress: Math.min(88, 10 + polls * 2),
          label: imported > 0 ? `Imported ${imported} bookmarks...` : 'Reading your bookmarks...',
        });
      } else if (Date.now() - lastSeenAt > EXTENSION_LOST_CONTACT_MS) {
        // A missed poll is normal while the service worker restarts; a minute
        // of them is not.
        lostContact = true;
        reachedEnd = true;
        break;
      }

      if (paused || refusal) { reachedEnd = true; break; }
      if (status && sawSyncing && !status.syncing) { reachedEnd = true; break; }
      // Never got going — the run was refused or the worker never woke.
      if (!sawSyncing && Date.now() - startedAt > EXTENSION_START_GRACE_MS) { reachedEnd = true; break; }
    }

    finishExtensionRun(classifyExtensionRun({
      sawSyncing,
      stillSyncing,
      imported,
      paused,
      refusal,
      timedOut: !reachedEnd,
      lostContact,
    }));
  };

  const handleApiSync = async () => {
    beginRun(10, 'Connecting to X...');

    let totalSynced = 0;
    let iterations = 0;
    let moreRemains = false;

    try {
      while (iterations < MAX_SYNC_ITERATIONS) {
        iterations++;

        const res = await fetch('/api/sync', { method: 'POST' });
        const data: SyncResponse = await res.json().catch(() => ({}));

        if (!res.ok) {
          reportSyncError(data);
          // A backfill that stalls partway still delivered real bookmarks.
          if (totalSynced > 0) {
            setLastSyncAt(new Date().toISOString());
            router.refresh();
          }
          settle(SOFT_CODES.has(data.code ?? 'failed') ? 'idle' : 'error');
          return;
        }

        totalSynced += data.bookmarks_synced ?? 0;
        moreRemains = !!data.resumable;
        // Only the run's first slice reports is_first_sync (later slices see
        // last_sync_at set), so the reducer latches it for the rest of the run.
        if (data.is_first_sync) dispatch({ type: 'first_import' });

        dispatch({
          type: 'progress',
          progress: Math.min(85, 12 + iterations * 9),
          label: totalSynced > 0 ? `Imported ${totalSynced} bookmarks...` : 'Checking for new bookmarks...',
        });

        if (!moreRemains) break;
      }

      setLastSyncAt(new Date().toISOString());

      // Categorize whatever landed — same follow-up the button always ran.
      dispatch({ type: 'categorize', progress: 92, label: 'Categorizing...' });

      let categorized = 0;
      let categorizeFailed = false;
      try {
        const catRes = await fetch('/api/sync/categorize', { method: 'POST' });
        const catData = await catRes.json().catch(() => ({}));
        if (!catRes.ok) throw new Error(catData.error || 'categorization_failed');
        categorized = catData.categorized ?? 0;
      } catch {
        categorizeFailed = true;
      }

      if (totalSynced > 0) {
        const suffix = categorized > 0 ? `, ${categorized} categorized` : '';
        toast.success(`Imported ${totalSynced} bookmark${totalSynced === 1 ? '' : 's'}${suffix}`);
      } else if (categorized > 0) {
        toast.success(`${categorized} bookmarks categorized`);
      } else {
        toast.success('You\'re all caught up');
      }

      if (categorizeFailed) {
        toast.warning('Bookmarks are in — AI categorization will retry later.');
      }

      if (moreRemains) {
        toast.info('There\'s more history to import.', {
          description: 'Hit sync again to keep going.',
        });
      }

      settle('success');
      router.refresh();
    } catch {
      toast.error('Couldn\'t reach the server. Your bookmarks are safe — try again shortly.');
      settle('error');
    }
  };

  /**
   * One button, two pipes. A Pro user with the extension connected syncs
   * through it — full history, no X API spend — driven from here rather than
   * a second button in the popup. Everyone else, including Pro without the
   * extension (a fresh sign-in must see bookmarks without installing
   * anything), takes the X API path.
   */
  const useExtensionPath = proUser && link === 'connected';
  const handleSync = async () => {
    if (runInFlightRef.current) return;

    if (proUser && link === 'probing') {
      // Don't guess the pipe — run as soon as the probe answers.
      setAutoSyncPending(true);
      return;
    }

    runInFlightRef.current = true;
    try {
      await (useExtensionPath ? handleExtensionSync() : handleApiSync());
    } catch {
      // Both handlers settle on every path they anticipate; this keeps an
      // unanticipated throw from leaving the button (and CategorizeStatus,
      // which waits for SYNC_SETTLED_EVENT) stuck mid-run.
      if (runInFlightRef.current) {
        toast.error('Sync stopped unexpectedly. Your bookmarks are safe — try again.');
        settle('error');
      }
    }
  };

  const working = isWorking(state);

  // What actually bounds this user's first import: X's undocumented ~800
  // pagination wall, or their own plan's cap when that is smaller (Free).
  // Telling a Free user "limited to 800" would promise 4× what they get.
  const planCapBelowWall = libraryLimit !== null && libraryLimit <= X_API_RECENT_LIMIT;
  const firstImportNotice = planCapBelowWall
    ? `Heads up: your first import brings in your latest ${libraryLimit} bookmarks — your plan's limit.`
    : `Heads up: X's API only shares roughly your ${X_API_RECENT_LIMIT} most recent bookmarks, so a first import can't reach past that.${
        proUser ? ' Use the Chrome extension afterwards to import your full history.' : ''
      }`;
  const showFirstImportBar = working && state.firstImport && !state.noticeDismissed;
  const settledOutcome = state.kind === 'settled' ? state.outcome : null;

  const icon =
    working ? <Loader2 className="h-4 w-4 animate-spin" /> :
    settledOutcome === 'success' ? <Check className="h-4 w-4" /> :
    settledOutcome === 'error' ? <AlertCircle className="h-4 w-4" /> :
    <RefreshCw className="h-4 w-4" />;

  const titleText =
    state.kind === 'syncing' ? 'Importing bookmarks...' :
    state.kind === 'categorizing' ? 'Categorizing...' :
    settledOutcome === 'success' ? 'Done!' :
    settledOutcome === 'error' ? 'Failed' :
    useExtensionPath ? 'Sync bookmarks (via extension)' :
    proUser && link === 'unresponsive' ? 'Sync bookmarks — extension not responding, reload the page to use it' :
    'Sync bookmarks';

  return (
    <div className="flex items-center gap-2">
      {/* First-import notice bar. Fixed below the sticky header (h-14) because
          this component lives inside it; z-40 stays under the header's z-50. */}
      {showFirstImportBar && (
        <div className="fixed inset-x-0 top-14 z-40 border-b border-sky-500/20 bg-sky-50/95 backdrop-blur dark:bg-sky-950/90">
          <div className="mx-auto flex max-w-5xl items-start gap-2.5 px-4 py-2.5 sm:items-center">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400 sm:mt-0" />
            <p className="flex-1 text-[13px] leading-snug text-sky-900 dark:text-sky-100">
              {firstImportNotice}
            </p>
            <button
              type="button"
              onClick={() => dispatch({ type: 'dismiss_notice' })}
              className="shrink-0 rounded p-1 text-sky-700/70 transition-colors hover:bg-sky-500/10 hover:text-sky-900 dark:text-sky-300/70 dark:hover:text-sky-100"
              aria-label="Dismiss"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Progress bar */}
      {working && (
        <div className="flex items-center gap-2">
          <div className="w-20 sm:w-28 h-1.5 rounded-full bg-muted overflow-hidden">
            <div
              className="h-full rounded-full bg-primary transition-all duration-700 ease-out"
              style={{ width: `${Math.max(state.progress, 5)}%` }}
            />
          </div>
          <span className="text-[11px] text-muted-foreground whitespace-nowrap">
            {state.label}
          </span>
        </div>
      )}

      {/* Last sync time */}
      {lastSyncAt && state.kind === 'idle' && (
        <span suppressHydrationWarning className="text-[11px] text-muted-foreground hidden sm:inline">
          Synced {timeAgo(new Date(lastSyncAt))}
        </span>
      )}

      <Button
        onClick={() => { void handleSync(); }}
        disabled={working}
        size="icon"
        variant={settledOutcome === 'error' ? 'destructive' : 'outline'}
        className="h-8 w-8"
        title={titleText}
      >
        {icon}
        <span className="sr-only">{titleText}</span>
      </Button>
    </div>
  );
}
