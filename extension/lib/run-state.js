/**
 * Deep Import lifecycle: the pure decisions. No chrome.* calls and no I/O, so
 * every transition can be unit-tested (tests/unit/extension-run-state.test.ts).
 * The service worker performs the side effects these functions choose.
 *
 * Persisted state (chrome.storage.local):
 *   syncProgress.status  the phase the popup renders: syncing → flushing →
 *                        done | paused | failed
 *   syncPaused           THE pause, { reason, retryAt?, upgradeUrl? }. It is
 *                        the only place a pause reason lives. getStatus()
 *                        exposes it as `paused`, and `syncProgress` carries
 *                        only the counts. (There used to be two encodings:
 *                        `syncPaused` held three reasons, and `syncProgress`
 *                        held three more that getStatus never reported.)
 *   syncRun              { id, tabId, startedAt } for the run in flight. A
 *                        worker restart wipes memory but not this record, so
 *                        the next worker can find and close the orphaned tab.
 *
 * Transitions (status, with the pause reason in parentheses):
 *
 *   from                      event                        to
 *   ------------------------  ---------------------------  -----------------------
 *   idle | done | paused(*)   SYNC_NOW                     syncing (pause cleared)
 *   syncing                   pages fetched                flushing
 *   flushing                  every batch acknowledged     done (pause cleared)
 *   flushing                  401                          paused(needs_reconnect)
 *   flushing                  402                          paused(needs_upgrade)
 *   flushing                  429                          paused(rate_limited)
 *   flushing                  network or 5xx               paused(error)
 *   flushing                  no key stored                paused(no_api_key)
 *   syncing                   run threw, nothing captured  failed
 *   syncing                   worker restarted             paused(interrupted)    [planRecovery]
 *   flushing                  worker restarted             paused(error)          [planRecovery]
 *   paused(rate_limited)      alarm after retryAt          flushing               [autoFlushAllowed]
 *   paused(error)             next alarm tick              flushing               [autoFlushAllowed]
 *   paused(needs_upgrade | needs_reconnect | no_api_key | interrupted)
 *                             alarm                        unchanged: waits for SYNC_NOW or a new key
 *   any                       DISCONNECT                   cleared (queue included)
 */

/** Every reason a pause can carry. */
export const PAUSE_REASONS = Object.freeze([
  'needs_upgrade',   // 402: wait for the user to upgrade, then SYNC_NOW
  'needs_reconnect', // 401: the key was revoked; a new key clears it
  'no_api_key',      // nothing to send with; a new key clears it
  'rate_limited',    // 429: resumes on its own at retryAt
  'error',           // network blip / 5xx / an upload cut off by a restart
  'interrupted',     // the worker restarted mid page-fetch; the run is incomplete
]);

/**
 * May the 30-second alarm start a flush while this pause stands?
 *
 * `interrupted` waits for the user on purpose. An automatic flush of a
 * half-fetched import would end in `done` ("your library is up to date"),
 * which is false. The captured items stay queued, and SYNC_NOW re-runs the
 * import and uploads them with the rest.
 *
 * @param {{ reason?: string, retryAt?: number } | null | undefined} pause
 * @param {number} now epoch ms
 * @returns {boolean}
 */
export function autoFlushAllowed(pause, now) {
  if (!pause || !pause.reason) return true;
  switch (pause.reason) {
    case 'rate_limited':
      return typeof pause.retryAt === 'number' && now >= pause.retryAt;
    case 'error':
      return true;
    case 'needs_upgrade':
    case 'needs_reconnect':
    case 'no_api_key':
    case 'interrupted':
      return false;
    default:
      // A reason this build does not know (written by a newer or older
      // build): don't hammer the endpoint on a guess.
      return false;
  }
}

/**
 * Runs once when a worker starts. Memory is empty at that point, so storage
 * that still says a run or upload is in progress describes a dead worker.
 *
 * @param {{ syncProgress?: { status?: string } | null, syncRun?: { tabId?: unknown } | null }} persisted
 * @returns {{ kind: 'none' }
 *   | { kind: 'interrupted', reason: 'interrupted', tabId: number | null }
 *   | { kind: 'upload_interrupted', reason: 'error', tabId: number | null }
 *   | { kind: 'stale_run_record', reason: null, tabId: number | null }}
 */
export function planRecovery({ syncProgress, syncRun } = {}) {
  const tabId = typeof syncRun?.tabId === 'number' ? syncRun.tabId : null;
  const status = syncProgress?.status;

  // Killed while fetching pages. The import is incomplete, so this must never
  // read as done.
  if (status === 'syncing') return { kind: 'interrupted', reason: 'interrupted', tabId };

  // Killed while uploading. Every page was already fetched and the queue is a
  // lease (unacknowledged items are still in IndexedDB), so a plain retry
  // finishes the job. When it succeeds, `done` is true.
  if (status === 'flushing') return { kind: 'upload_interrupted', reason: 'error', tabId };

  // The run reached a terminal status, but the worker died before its cleanup
  // removed the record. Close the tab if it is still open, and change nothing else.
  if (syncRun) return { kind: 'stale_run_record', reason: null, tabId };

  return { kind: 'none' };
}

/**
 * The only tabs recovery may close. Tab ids are reused after a browser
 * restart, so a recorded id can point at an unrelated tab. Close it only if it
 * is still the background x.com bookmarks page the run opened.
 *
 * @param {{ url?: string, pendingUrl?: string, active?: boolean } | null | undefined} tab
 * @returns {boolean}
 */
export function isOrphanedRunTab(tab) {
  if (!tab || tab.active) return false;
  const raw = tab.url || tab.pendingUrl || '';
  try {
    const url = new URL(raw);
    return (url.hostname === 'x.com' || url.hostname === 'twitter.com') && url.pathname.startsWith('/i/bookmarks');
  } catch {
    return false;
  }
}
