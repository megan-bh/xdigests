/**
 * Extension service worker — orchestrates bookmark capture, queuing, and sync.
 *
 * Hybrid sync flow:
 * 1. Opens x.com/i/bookmarks in a background tab (active: false)
 * 2. Intercepts the FIRST GraphQL bookmark response (via injected.js)
 * 3. Captures the full request URL and Authorization header from that request
 * 4. Closes the tab immediately after the first page
 * 5. Uses chrome.cookies.get() to get the ct0 CSRF token
 * 6. Makes direct fetch() calls from the service worker for all subsequent pages
 * 7. Uses cursor-based pagination until no more bookmarks
 * 8. Processes through existing transformer and queue
 *
 * Falls back to tab-based scrolling if direct API fails.
 */

import { extractFromBookmarksResponse } from './lib/transformer.js';
import {
  enqueue,
  peekAll,
  ackDelivered,
  getCount,
  clearQueue,
  resetBookmarkCursor,
  clearBookmarkCursor,
} from './lib/queue.js';
import { sendBookmarks, revokeKey } from './lib/api.js';
import {
  parseBookmarkRequestUrl,
  buildBookmarkUrl,
  fetchBookmarkPage,
  extractCursor,
} from './lib/x-graphql.js';
import { autoFlushAllowed, planRecovery, isOrphanedRunTab } from './lib/run-state.js';

// --- Run state ---
//
// The lifecycle and its transition table live in lib/run-state.js. In memory
// there is exactly one value: the run in flight, or null. That replaces the
// old scatter of syncInProgress / syncTabId / syncTabClosed /
// firstPageResolver. Everything a run needs is on its own object, so a late
// callback (an old timer, a closed tab, a stray response) can only reach the
// run it belongs to, never a newer one.
//
//   run = {
//     id,          matches syncRun.id in storage
//     tabId,       the background x.com tab, or null once it is closed
//     tabClosed,   the user closed that tab
//     firstPage,   { resolve, reject, timer } while waiting for page 1
//     signal,      aborted by DISCONNECT
//     startedAt,
//   }
let currentRun = null;
/** Settles when currentRun finishes. Disconnect waits on it. */
let currentRunDone = null;
/** The running flush, or null. Flushes are serialised (see flushQueue). */
let flushInFlight = null;
/**
 * Aborted (and replaced) by DISCONNECT. Runs and flushes capture its signal
 * when they start, so work begun for one account stops when that account
 * signs out and cannot carry on into the next.
 */
let accountController = new AbortController();
let disconnecting = false;

const BOOKMARKS_URL = 'https://x.com/i/bookmarks';
const FIRST_PAGE_TIMEOUT_MS = 20000;
/** The worker's own ceiling on the tab-scroll fallback. */
const SCROLL_MAX_SECONDS = 120;

/** Storage that belongs to the connected account. Disconnect removes all of it. */
const ACCOUNT_KEYS = [
  'apiKey',
  'totalSynced',
  'lastSyncAt',
  'syncPaused',
  'syncProgress',
  'syncRun',
  'bookmarkedAtCursor',
  'boundaryTweetId',
  '_newBoundary',
];

/**
 * Startup recovery. Runs before ANY handler touches lifecycle state, because
 * every entry point awaits it. A fresh worker has nothing in flight, so a
 * `syncing` / `flushing` left in storage belongs to a worker that was torn
 * down. Left alone, that run's background tab stayed open and the popup showed
 * "syncing" forever.
 */
const startup = recoverInterruptedRun().catch((err) => {
  console.warn('[XBA] Startup recovery failed:', err);
});

async function recoverInterruptedRun() {
  const { syncProgress, syncRun } = await chrome.storage.local.get(['syncProgress', 'syncRun']);
  const plan = planRecovery({ syncProgress, syncRun });
  if (plan.kind === 'none') return;

  console.warn(`[XBA] Recovering a ${plan.kind} left by a previous worker.`);
  if (plan.tabId !== null) await closeOrphanedTab(plan.tabId);
  await clearBookmarkCursor();
  await chrome.storage.local.remove(['syncRun']);

  if (plan.reason) {
    const pending = await getCount();
    await writePause({ reason: plan.reason }, { totalBookmarks: pending, sent: syncProgress?.sent ?? 0 });
    await updateBadge(pending);
  }
}

async function closeOrphanedTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (isOrphanedRunTab(tab)) await chrome.tabs.remove(tabId);
  } catch {
    // Already gone.
  }
}

/**
 * Record a pause. `syncPaused` is the ONLY place a pause reason lives. The
 * popup, getStatus() and the alarm all read it, and `syncProgress` carries
 * only the counts. Both keys go in one write, so a reader can never see one
 * without the other.
 */
async function writePause(pause, { totalBookmarks = 0, sent = 0 } = {}) {
  await chrome.storage.local.set({
    syncPaused: pause,
    syncProgress: { page: 0, totalBookmarks, sent, status: 'paused' },
  });
}

// Flush queue every 30 seconds (for passively captured bookmarks)
chrome.alarms.create('flush-queue', { periodInMinutes: 0.5 });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'flush-queue') return;
  await startup;
  // Never auto-flush in the middle of an active sync.
  if (currentRun) return;

  // A pause is honoured according to its reason (autoFlushAllowed): a rate
  // limit waits for retryAt, a transient error retries on the next tick, and
  // anything only the user or a new key can fix waits indefinitely instead of
  // hammering the endpoint every 30 seconds. The flush itself writes the
  // outcome, so this never clears the pause by hand.
  const { syncPaused } = await chrome.storage.local.get(['syncPaused']);
  if (!autoFlushAllowed(syncPaused, Date.now())) return;

  await flushQueue();
});

// Detect the run's tab being closed by the user. The run closes its own tab
// through closeRunTab(), which forgets the id first, so this only fires for
// a close the run did not make.
chrome.tabs.onRemoved.addListener((tabId) => {
  const run = currentRun;
  if (!run || tabId !== run.tabId) return;
  console.log('[XBA] Sync tab closed by user — will flush captured data.');
  run.tabClosed = true;
  run.tabId = null;
  settleFirstPage(run, { error: new Error('Tab closed before first page received') });
});

// Finish extension-initiated account linking in the service worker, not the
// popup. Chrome destroys popup JavaScript as soon as the new active tab steals
// focus; a listener registered inside popup.js therefore disappears before an
// OAuth redirect can return the key.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  void acceptConnectHandoff(tabId, changeInfo.url);
});

// Register webapp bridge when apiUrl is set
chrome.storage.local.get(['apiUrl'], ({ apiUrl }) => {
  if (apiUrl) registerWebappBridge(apiUrl);
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.apiUrl?.newValue) {
    registerWebappBridge(changes.apiUrl.newValue);
  }
});

/**
 * The production origin already gets webapp-bridge.js from the manifest's static
 * content_scripts, so it works on a fresh install before `apiUrl` is ever
 * written. Registering it dynamically too would inject the bridge twice and
 * double every response event.
 */
const STATIC_BRIDGE_ORIGIN = 'https://xdigests.com';

/**
 * Dynamically register the webapp-bridge content script for the user's webapp
 * domain. Only does real work for non-production origins (localhost, staging).
 */
async function registerWebappBridge(apiUrl) {
  try {
    // Always clear first, so switching from a dev origin back to production
    // doesn't leave the old dynamic registration live alongside the static one.
    await chrome.scripting.unregisterContentScripts({ ids: ['webapp-bridge'] }).catch(() => {});

    const origin = new URL(apiUrl).origin;
    if (origin === STATIC_BRIDGE_ORIGIN) return;
    await chrome.scripting.registerContentScripts([{
      id: 'webapp-bridge',
      matches: [`${origin}/*`],
      js: ['webapp-bridge.js'],
      runAt: 'document_start',
    }]);
    console.log(`[XBA] Webapp bridge registered for ${origin}`);
  } catch (err) {
    console.warn('[XBA] Failed to register webapp bridge:', err);
  }
}

// Handle messages from content scripts and webapp bridge. Every handler waits
// for startup recovery first, so none of them can act on (or be clobbered
// by) a previous worker's leftovers.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'BOOKMARK_DATA') {
    startup
      .then(() => handleBookmarkData(message, sender))
      .then(sendResponse)
      .catch(() => sendResponse({ error: 'Failed' }));
    return true;
  }

  // Full sync: open bookmarks page, capture first page, then direct API for rest
  if (message.type === 'SYNC_NOW') {
    startup
      .then(() => runFullSync())
      .then(sendResponse)
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }

  // Just flush the queue (no auto-scroll)
  if (message.type === 'FLUSH_NOW') {
    startup
      .then(() => flushQueue())
      .then(sendResponse)
      .catch(() => sendResponse({ error: 'Failed' }));
    return true;
  }

  if (message.type === 'GET_STATUS') {
    startup
      .then(() => getStatus())
      .then(sendResponse)
      .catch(() => sendResponse({ error: 'Failed' }));
    return true;
  }

  // Sign this browser out: stop work in flight, revoke the key, and wipe
  // everything that belongs to the account, queue included.
  if (message.type === 'DISCONNECT') {
    startup
      .then(() => disconnect())
      .then(sendResponse)
      .catch(err => sendResponse({ error: err.message || 'Disconnect failed' }));
    return true;
  }

  if (message.type === 'START_CONNECT') {
    openConnectPage(message.apiUrl)
      .then(sendResponse)
      .catch(err => sendResponse({ error: err.message || 'Could not open xDigests' }));
    return true;
  }
});

/**
 * Open the authenticated handoff page. Await bridge registration so local and
 * staging builds cannot race the first navigation; production is static.
 */
async function openConnectPage(apiUrl) {
  const origin = new URL(apiUrl || STATIC_BRIDGE_ORIGIN).origin;
  const localDev = origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1');
  if (!localDev && origin !== STATIC_BRIDGE_ORIGIN && origin !== 'https://dev.xdigests.com') {
    throw new Error('Unsupported xDigests server');
  }

  await chrome.storage.local.set({ apiUrl: origin });
  await registerWebappBridge(origin);
  const tab = await chrome.tabs.create({
    url: `${origin}/extension/connect?source=extension`,
    active: true,
  });
  return { opened: true, tabId: tab.id };
}

/**
 * Accept the connect page's hash fallback. The configured origin check keeps a
 * random page from planting a key, and the service-worker listener survives
 * popup closure and OAuth redirects.
 */
async function acceptConnectHandoff(tabId, rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return;
  }
  if (url.pathname !== '/extension/connect' || !url.hash.startsWith('#key=')) return;

  const { apiUrl } = await chrome.storage.local.get(['apiUrl']);
  const configuredOrigin = new URL(apiUrl || STATIC_BRIDGE_ORIGIN).origin;
  if (url.origin !== configuredOrigin) return;

  const key = decodeURIComponent(url.hash.slice('#key='.length));
  if (!key.startsWith('ext_') || key.length < 12) return;

  await chrome.storage.local.set({ apiKey: key, apiUrl: configuredOrigin });
  await chrome.storage.local.remove(['syncPaused']);
  await chrome.tabs.remove(tabId).catch(() => {});
}

/**
 * Run a full sync using the hybrid approach:
 * 1. Open tab briefly to capture first page + auth context
 * 2. Close tab immediately
 * 3. Continue pagination via direct GraphQL calls
 * 4. Fall back to tab-based scroll if direct API fails
 */
async function runFullSync() {
  if (currentRun) {
    return { error: 'Sync already in progress' };
  }
  if (disconnecting) {
    return { error: 'Disconnecting' };
  }

  const run = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    tabId: null,
    tabClosed: false,
    firstPage: null,
    signal: accountController.signal,
    startedAt: Date.now(),
  };
  currentRun = run;
  let markDone;
  currentRunDone = new Promise((resolve) => { markDone = resolve; });

  // Disconnect ends a wait for page 1 at once instead of after the timeout.
  const onAbort = () => settleFirstPage(run, { error: new Error('Disconnected') });
  run.signal.addEventListener('abort', onAbort);

  try {
    return await executeRun(run);
  } catch (err) {
    console.error('[XBA] Sync failed:', err);
    if (run.signal.aborted) return { error: 'Disconnected' };
    await closeRunTab(run);

    // Still try to flush whatever we captured
    const queueCount = await getCount();
    if (queueCount > 0) {
      console.log(`[XBA] Flushing ${queueCount} captured bookmarks despite error.`);
      await clearBookmarkCursor();
      return await flushQueue();
    }

    // Nothing captured, so no flush will write a terminal status. Write one
    // here, or storage says `syncing` forever (and the next worker would call
    // this run interrupted).
    const message = err.message || 'Sync failed';
    await chrome.storage.local.set({
      syncProgress: { page: 0, totalBookmarks: 0, sent: 0, status: 'failed', error: message },
    });
    return { error: message };
  } finally {
    run.signal.removeEventListener('abort', onAbort);
    // Every exit path: no live timer, no open tab, no descending cursor
    // (passive captures stamp from "now" again), no run record.
    settleFirstPage(run, { error: new Error('Run ended') });
    await closeRunTab(run);
    await clearBookmarkCursor();
    await chrome.storage.local.remove(['syncRun']);
    if (currentRun === run) currentRun = null;
    markDone();
  }
}

async function executeRun(run) {
  // An explicit sync is the user telling us to try again — e.g. after
  // upgrading to Pro. Lift any pause so the queued bookmarks get another shot.
  await chrome.storage.local.remove(['syncPaused']);

  // Claim the progress slot now. The first real progress write only happens
  // after the tab opens and X answers, and until then storage still holds the
  // last alarm tick's `done` — which the popup's first poll read as "Done —
  // your library is up to date" before stopping its polling for good.
  //
  // syncRun is the durable half of `run`. If this worker dies, the next one
  // reads it to find the tab this run opened (see recoverInterruptedRun).
  await chrome.storage.local.set({
    syncProgress: { page: 0, totalBookmarks: 0, status: 'syncing' },
    syncRun: { id: run.id, tabId: null, startedAt: run.startedAt },
  });

  // Begin a descending bookmarked_at run: X returns newest-bookmarked first,
  // so page 1 must end up with the latest timestamps.
  await resetBookmarkCursor();

  console.log('[XBA] Starting deep sync — full history, server dedups.');

  // Settles when the run's own tab delivers page 1 (handleBookmarkData), on
  // this run's timeout, or when the tab closes. All three are bound to `run`.
  const firstPagePromise = armFirstPage(run);
  // Awaited below. It can settle first (tab closed during load), and that is
  // not an unhandled rejection.
  firstPagePromise.catch(() => {});

  // Open bookmarks page in a background tab
  const tab = await chrome.tabs.create({ url: BOOKMARKS_URL, active: false });
  run.tabId = tab.id;
  await chrome.storage.local.set({
    syncRun: { id: run.id, tabId: tab.id, startedAt: run.startedAt },
  });

  // Wait for the tab to finish loading
  await waitForTabLoad(tab.id, run.signal);

  if (run.tabClosed || run.signal.aborted) {
    console.log('[XBA] Tab closed during load — flushing captured data.');
    return await finishCapture(run);
  }

  // Give content script and injected.js time to initialize
  await sleep(2000, run.signal);

  if (run.tabClosed || run.signal.aborted) {
    return await finishCapture(run);
  }

  // Wait for the first page of bookmark data to arrive via the interceptor
  console.log('[XBA] Waiting for first bookmark page from interceptor...');
  let firstPageResult;
  try {
    firstPageResult = await firstPagePromise;
  } catch (err) {
    if (run.signal.aborted) return { error: 'Disconnected' };
    console.warn('[XBA] First page capture failed:', err.message);
    // Fall back to tab-based scroll
    console.log('[XBA] Falling back to tab-based scroll sync...');
    return await runTabBasedSync(run);
  }

  const { authContext } = firstPageResult;

  // Close the tab immediately — we have what we need
  await closeRunTab(run);

  // If we got auth context, continue with direct API calls
  if (authContext) {
    console.log('[XBA] Auth context captured. Switching to direct GraphQL pagination...');
    try {
      await fetchRemainingPages(run, authContext, firstPageResult.responseData);
    } catch (err) {
      console.warn('[XBA] Direct API pagination failed:', err.message);
      // Don't fall back here — we already closed the tab and have partial data
      // Just flush what we have
    }
  } else {
    console.warn('[XBA] No auth context captured — cannot do direct pagination. Using first page only.');
  }

  const queueCount = await getCount();
  console.log(`[XBA] Direct sync complete. Queue has ${queueCount} bookmarks.`);
  return await finishCapture(run);
}

/**
 * Page fetching is over: close the tab, end the descending bookmarked_at run,
 * and upload.
 *
 * The cursor ends HERE, before the upload. It used to end only inside
 * flushQueueInner, so when this flush was skipped (another one was already
 * running) the cursor stayed set. Every later passive capture then stamped
 * itself into this run's descending sequence, i.e. older than bookmarks it
 * was actually newer than. A skipped flush is harmless otherwise: the
 * captured items stay queued and the next alarm tick uploads them.
 */
async function finishCapture(run) {
  await closeRunTab(run);
  await clearBookmarkCursor();
  if (run.signal.aborted) return { error: 'Disconnected' };
  return await flushQueue();
}

/** Close the run's tab, if it is still open. Forgets the id first (see onRemoved). */
async function closeRunTab(run) {
  const tabId = run.tabId;
  if (tabId === null) return;
  run.tabId = null;
  try {
    await chrome.tabs.remove(tabId);
  } catch {}
}

/**
 * Start waiting for page 1. The timeout belongs to THIS run. It used to be a
 * bare setTimeout that was never cleared and that rejected whatever resolver
 * was current when it fired. A quick run followed by a second one therefore
 * had the second run rejected by the first run's timer, which forced it into
 * the slow scroll fallback.
 */
function armFirstPage(run) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      settleFirstPage(run, { error: new Error('Timeout waiting for first bookmark page') });
    }, FIRST_PAGE_TIMEOUT_MS);
    run.firstPage = { resolve, reject, timer };
  });
}

/** Settle the run's page-1 wait at most once, and always clear its timer. */
function settleFirstPage(run, outcome) {
  const pending = run.firstPage;
  if (!pending) return false;
  run.firstPage = null;
  clearTimeout(pending.timer);
  if (outcome.error) pending.reject(outcome.error);
  else pending.resolve(outcome.value);
  return true;
}

/**
 * Fetch remaining pages via direct GraphQL calls after capturing the first page.
 *
 * @param {object} run - The run this pagination belongs to (for abort)
 * @param {{ bearerToken: string, baseUrl: string, features: object }} authContext
 * @param {object} firstPageResponseData - Raw GraphQL response from the first page
 */
async function fetchRemainingPages(run, authContext, firstPageResponseData) {
  const { bearerToken, baseUrl, variables, features } = authContext;

  // Get CSRF token from cookies
  const csrfToken = await getCsrfToken();
  if (!csrfToken) {
    throw new Error('No ct0 cookie found — user may not be logged into X');
  }

  // Extract cursor from the first page
  let cursor = extractCursor(firstPageResponseData);
  if (!cursor) {
    // The capture race can hand us a first page with no usable cursor (or a
    // non-timeline response). We hold valid auth — refetch page 1 directly
    // and read the cursor from a response we fully control.
    console.log('[XBA] No cursor in captured first page — refetching page 1 directly.');
    const retryUrl = buildBookmarkUrl(baseUrl, features, null, variables);
    const retry = await fetchBookmarkPage(retryUrl, bearerToken, csrfToken);
    if (retry.ok) {
      const tweets = extractFromBookmarksResponse(retry.data);
      if (tweets.length > 0) await enqueue(tweets); // queue dedups repeats
      cursor = extractCursor(retry.data);
    }
  }
  if (!cursor) {
    console.log('[XBA] No cursor after direct refetch — library fits in one page.');
    return;
  }

  let pageNum = 2; // We already have page 1
  const MAX_PAGES = 200;
  const DELAY_MS = 500;

  // Report initial progress (page 1 already captured)
  const initialCount = await getCount();
  await chrome.storage.local.set({
    syncProgress: { page: 1, totalBookmarks: initialCount, status: 'syncing' },
  });

  while (cursor && pageNum <= MAX_PAGES) {
    if (run.signal.aborted) {
      console.log('[XBA] Disconnected — stopping pagination.');
      return;
    }
    console.log(`[XBA] Fetching page ${pageNum} via direct GraphQL (cursor: ${cursor.slice(0, 20)}...)`);

    const url = buildBookmarkUrl(baseUrl, features, cursor, variables);
    const result = await fetchBookmarkPage(url, bearerToken, csrfToken);

    if (!result.ok) {
      if (result.status === 401 || result.status === 403) {
        console.warn(`[XBA] Direct API returned ${result.status} — auth expired or rejected.`);
        throw new Error(`Auth failed: ${result.error}`);
      }
      if (result.status === 429) {
        console.warn('[XBA] Rate limited (429). Stopping pagination.');
        break;
      }
      console.warn(`[XBA] Direct API error: ${result.error}`);
      throw new Error(result.error);
    }

    // Process the page through the transformer
    const tweets = extractFromBookmarksResponse(result.data);

    if (tweets.length === 0) {
      console.log(`[XBA] Page ${pageNum} returned 0 tweets — end of bookmarks.`);
      break;
    }

    // Enqueue all tweets from this page
    const count = await enqueue(tweets);
    await updateBadge(count);
    console.log(`[XBA] Page ${pageNum}: ${tweets.length} tweets enqueued (total: ${count})`);

    // Report progress after each page
    await chrome.storage.local.set({
      syncProgress: { page: pageNum, totalBookmarks: count, status: 'syncing' },
    });

    // Extract cursor for next page
    cursor = extractCursor(result.data);
    if (!cursor) {
      console.log(`[XBA] No next cursor on page ${pageNum} — end of bookmarks.`);
      break;
    }

    pageNum++;

    // Rate limit delay
    if (cursor) {
      await sleep(DELAY_MS, run.signal);
    }
  }

  if (pageNum > MAX_PAGES) {
    console.warn(`[XBA] Hit max page limit (${MAX_PAGES}). Some bookmarks may not be synced.`);
  }
}

/**
 * Get the ct0 CSRF token from X's cookies.
 * @returns {Promise<string|null>}
 */
async function getCsrfToken() {
  try {
    const cookie = await chrome.cookies.get({
      url: 'https://x.com',
      name: 'ct0',
    });
    return cookie?.value || null;
  } catch (err) {
    console.warn('[XBA] Failed to get ct0 cookie:', err);
    return null;
  }
}

/**
 * Fall back to the original tab-based scroll sync.
 * Used when direct API capture fails (timeout, no auth context, etc.)
 *
 * The content script acknowledges START_AUTO_SCROLL at once and scrolls in
 * the background, so the worker stays in charge for the whole scroll. It
 * writes progress, notices a closed tab, enforces its own cap, and sends
 * STOP_AUTO_SCROLL when the captures stop coming.
 */
async function runTabBasedSync(run) {
  console.log('[XBA] Running tab-based scroll sync (fallback)...');

  // If tab was already closed, just flush
  if (run.tabClosed || run.tabId === null) {
    return await finishCapture(run);
  }

  // Report initial progress for tab-based sync
  await chrome.storage.local.set({
    syncProgress: { page: 1, totalBookmarks: 0, status: 'syncing' },
  });

  // Tell the content script to start auto-scrolling
  if (!(await startAutoScroll(run))) {
    return await finishCapture(run);
  }

  console.log('[XBA] Auto-scroll started, waiting for data...');
  await waitForScrollComplete(run);

  if (run.tabId !== null) {
    await chrome.tabs.sendMessage(run.tabId, { type: 'STOP_AUTO_SCROLL' }).catch(() => {});
  }

  const queueCount = await getCount();
  console.log(`[XBA] Scroll complete. Queue has ${queueCount} bookmarks.`);

  return await finishCapture(run);
}

/** Ask the run's tab to start scrolling, retrying once if its content script isn't ready. */
async function startAutoScroll(run) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (run.tabClosed || run.tabId === null || run.signal.aborted) return false;
    try {
      await chrome.tabs.sendMessage(run.tabId, { type: 'START_AUTO_SCROLL' });
      return true;
    } catch {
      // Content script might not be ready — wait and retry once
      if (attempt === 0) await sleep(2000, run.signal);
    }
  }
  return false;
}

/**
 * Wait for a tab to finish loading.
 */
function waitForTabLoad(tabId, signal) {
  return new Promise((resolve) => {
    let timer = null;
    function finish() {
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    function listener(id, changeInfo) {
      if (id === tabId && changeInfo.status === 'complete') finish();
    }
    chrome.tabs.onUpdated.addListener(listener);
    signal?.addEventListener('abort', finish);

    // Timeout after 15 seconds
    timer = setTimeout(finish, 15000);
  });
}

/**
 * Wait for auto-scroll to complete: captures stop arriving for 5s, the tab is
 * closed, the run is disconnected, or SCROLL_MAX_SECONDS passes.
 */
async function waitForScrollComplete(run) {
  let lastCount = 0;
  let stableChecks = 0;
  let scrollPage = 1;

  for (let i = 0; i < SCROLL_MAX_SECONDS; i++) {
    await sleep(1000, run.signal);

    // Exit immediately if user closed the tab
    if (run.tabClosed || run.signal.aborted) {
      console.log('[XBA] Tab closed — stopping scroll wait.');
      return;
    }

    const count = await getCount();

    if (count === lastCount) {
      stableChecks++;
      // No new data for 5 seconds -> scrolling is done
      if (stableChecks >= 5 && i > 5) return;
    } else {
      stableChecks = 0;
      scrollPage++;
      lastCount = count;
      // Report progress for tab-based sync
      await chrome.storage.local.set({
        syncProgress: { page: scrollPage, totalBookmarks: count, status: 'syncing' },
      });
    }
  }
  console.warn(`[XBA] Scroll fallback hit its ${SCROLL_MAX_SECONDS}s cap.`);
}

/**
 * Process intercepted GraphQL bookmark data.
 * During active sync, also captures auth context and resolves the first-page promise.
 *
 * Only the run's OWN tab can answer its first page. Any x.com tab the user has
 * open fires the same Bookmarks query. Accepting the first one to arrive used
 * to close the run's tab early and paginate with another tab's request. Other
 * tabs' bookmarks are still captured, as passive captures.
 */
async function handleBookmarkData(message, sender) {
  const { endpoint, data, requestUrl, authHeader } = message;

  // Only the actual bookmarks timeline query counts. The injected pattern is
  // deliberately broad ("[Bb]ookmark"), so the folder list the bookmarks page
  // also fires (BookmarkFoldersSlice) lands here too — treating THAT as the
  // "first page" hands direct pagination a folders URL with no timeline in it,
  // which is exactly how syncs used to die at 20 bookmarks.
  const isBookmarksTimeline = /\/graphql\/[^/]+\/Bookmarks(\?|$)/.test(endpoint);
  if (!isBookmarksTimeline) {
    return { queued: 0, ignored: endpoint };
  }

  const run = currentRun;
  const answersFirstPage =
    !!run?.firstPage && run.tabId !== null && sender?.tab?.id === run.tabId;

  const tweets = extractFromBookmarksResponse(data);

  // Deep import deliberately has NO boundary stop: its purpose is the older
  // history the server's API sync can never reach, and every page the server
  // already has is made harmless by the idempotent upsert on ingest. The old
  // boundary logic ended the whole run the moment it saw a known tweet —
  // which, after the API sync imported the newest ~100, was always page 1.
  let count = null;
  if (tweets.length > 0) {
    count = await enqueue(tweets);
    await updateBadge(count);
  }

  // Resolve the run's first-page wait. An empty page (an empty library) still
  // counts, so the run doesn't sit out the timeout.
  if (answersFirstPage) {
    let authContext = null;
    if (requestUrl && authHeader) {
      const parsed = parseBookmarkRequestUrl(requestUrl);
      authContext = {
        bearerToken: authHeader,
        baseUrl: parsed.baseUrl,
        variables: parsed.variables,
        features: parsed.features,
        queryId: parsed.queryId,
      };
    }
    settleFirstPage(run, { value: { authContext, responseData: data } });
  }

  return tweets.length > 0 ? { queued: tweets.length, total: count } : { queued: 0 };
}

/**
 * Flush the queue — send all pending bookmarks to the backend.
 *
 * Serialised: pacing makes a large flush run for minutes, and several call
 * sites (the alarm, FLUSH_NOW, runFullSync's early-return paths) can fire
 * during that window. A second concurrent flush would drain an already-empty
 * queue and stamp `syncProgress.status = 'done'` over the live upload, so the
 * popup would show a finished sync with thousands of bookmarks still pending.
 *
 * The in-flight marker is deliberately not persisted. If the worker is torn
 * down mid-flush there is no flush left to collide with, and startup recovery
 * turns the stranded `flushing` status into a retryable pause.
 */
async function flushQueue() {
  if (flushInFlight) {
    console.log('[XBA] Flush already running — skipping duplicate request.');
    return { sent: 0, skipped: true, pending: await getCount() };
  }
  if (disconnecting) {
    return { sent: 0, skipped: true, pending: await getCount() };
  }

  flushInFlight = flushQueueInner(accountController.signal);
  try {
    return await flushInFlight;
  } finally {
    flushInFlight = null;
  }
}

/**
 * Every exit writes the flush's terminal state: `done` with the pause cleared,
 * or `paused` with exactly one reason (writePause). The only exception is a
 * disconnect abort, where the wipe owns storage.
 */
async function flushQueueInner(signal) {
  // Read, don't drain: each batch leaves the queue only once the server has
  // acknowledged it (onBatchDelivered below), so a worker teardown mid-upload
  // can't lose the unsent tail. See peekAll().
  const bookmarks = await peekAll();

  // The run ends its own cursor (finishCapture). A cursor with no run behind
  // it is a leftover from an older build or from a run whose cleanup never
  // ran, so end it here and passive captures stamp from the current time.
  // Never end it under a live run: a FLUSH_NOW mid-run would then restart the
  // remaining pages' stamps at "now", above the pages already fetched.
  if (!currentRun) await clearBookmarkCursor();

  if (bookmarks.length === 0) {
    await updateBadge(0);
    // Nothing is waiting, so a queue pause is moot. A revoked key is not a
    // queue pause, though: it stands until a new key arrives (getStatus
    // reports not-connected off it), and an empty flush proves nothing about
    // the key.
    const { syncPaused } = await chrome.storage.local.get(['syncPaused']);
    if (syncPaused?.reason === 'needs_reconnect') return { sent: 0 };
    await chrome.storage.local.remove(['syncPaused']);
    await chrome.storage.local.set({
      syncProgress: { page: 0, totalBookmarks: 0, sent: 0, status: 'done' },
    });
    console.log('[XBA] Flush: queue empty, nothing to send.');
    return { sent: 0 };
  }

  // Report flushing status
  await chrome.storage.local.set({
    syncProgress: { page: 0, totalBookmarks: bookmarks.length, sent: 0, status: 'flushing' },
  });

  // Verify we have an API key before attempting to send
  const { apiKey, apiUrl } = await chrome.storage.local.get(['apiKey', 'apiUrl']);
  console.log(`[XBA] Flush: ${bookmarks.length} bookmarks. API key: ${apiKey ? apiKey.slice(0, 12) + '...' : 'MISSING'}. URL: ${apiUrl || 'DEFAULT'}`);

  if (!apiKey) {
    // Can't send without a key. Nothing was removed, so nothing to put back.
    // Waits (autoFlushAllowed) until a key handoff clears the pause.
    console.error('[XBA] Flush aborted: no API key configured');
    await writePause({ reason: 'no_api_key' }, { totalBookmarks: bookmarks.length, sent: 0 });
    return { error: 'No API key configured', pending: bookmarks.length };
  }

  const result = await sendBookmarks(bookmarks, {
    signal,
    onBatchDelivered: (batch) => ackDelivered(batch.map((b) => b.tweet_id)),
    // Per-batch progress serves double duty: the popup gets a truthful count,
    // and the chrome.storage write resets the MV3 idle timer so the worker
    // survives the paced gaps between batches. Returns the promise so
    // sendBookmarks can await it and keep writes strictly ordered.
    onProgress: ({ sent, total }) => chrome.storage.local.set({
      syncProgress: { page: 0, totalBookmarks: total, sent, status: 'flushing' },
    }),
  });
  // Never stringify `result` wholesale — `unsent` can hold thousands of objects.
  console.log('[XBA] Flush result:', JSON.stringify({
    success: result.success,
    received: result.received,
    unsent: result.unsent?.length ?? 0,
    rateLimited: result.rateLimited || false,
    needsUpgrade: result.needsUpgrade || false,
    aborted: result.aborted || false,
    error: result.error,
  }));

  // Disconnected mid-upload. The account's state is being wiped, so write
  // nothing (no stats, no pause) that could outlive the wipe.
  if (result.aborted) {
    return { aborted: true, sent: result.received };
  }

  if (result.success) {
    await updateBadge(0);

    // Clear any boundary left behind by older versions — deep sync no longer
    // stops at known tweets, and a stale marker must not resurrect that.
    await chrome.storage.local.remove(['boundaryTweetId', '_newBoundary']);

    // Save stats
    const stats = await chrome.storage.local.get(['totalSynced', 'lastSyncAt']);
    await chrome.storage.local.set({
      totalSynced: (stats.totalSynced || 0) + result.received,
      lastSyncAt: new Date().toISOString(),
    });

    // Report completion. Everything was delivered, so no pause stands.
    await chrome.storage.local.remove(['syncPaused']);
    await chrome.storage.local.set({
      syncProgress: { page: 0, totalBookmarks: result.received, sent: result.received, status: 'done' },
    });

    // System notification — a long paced upload usually finishes with the
    // popup closed, so this is the completion signal, mirroring the toast the
    // API sync shows in-app. Only when something actually landed.
    if (result.received > 0) {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title: 'xDigests',
        message: `${result.received.toLocaleString()} bookmark${result.received === 1 ? '' : 's'} imported successfully`,
      });
    }

    return { sent: result.received };
  } else {
    // Nothing to re-queue: delivered batches were acknowledged (removed) as
    // they landed, and everything that never got a 2xx is still in the queue.
    const count = await getCount();
    await updateBadge(count);

    // Partial deliveries are still deliveries — count them now, since the
    // resumed run only re-sends `unsent` and will never see them again.
    if (result.received > 0) {
      const stats = await chrome.storage.local.get(['totalSynced']);
      await chrome.storage.local.set({
        totalSynced: (stats.totalSynced || 0) + result.received,
        lastSyncAt: new Date().toISOString(),
      });
    }

    // Revoked key: retrying can never succeed. Pause indefinitely (no retryAt)
    // until a new key arrives — either key handoff clears syncPaused — and
    // report not-connected (getStatus) so the web app routes to re-pairing.
    if (result.needsReconnect) {
      await writePause({ reason: 'needs_reconnect' }, { totalBookmarks: count, sent: result.received });
      return { error: result.error, needsReconnect: true, pending: count };
    }

    // Retrying a Pro gate never succeeds — pause auto-flush indefinitely (no
    // retryAt) until the user acts. A manual sync clears this.
    if (result.needsUpgrade) {
      await writePause(
        { reason: 'needs_upgrade', upgradeUrl: result.upgradeUrl },
        { totalBookmarks: count, sent: result.received }
      );
      return {
        error: result.error,
        needsUpgrade: true,
        upgradeUrl: result.upgradeUrl,
        pending: count,
      };
    }

    // Rate limited: a timed pause. The flush-queue alarm resumes on its own
    // once retryAt passes (autoFlushAllowed), so the rest of the import still
    // lands, and that flush's outcome replaces this pause.
    if (result.rateLimited) {
      const retryAt = result.retryAt || Date.now() + 60000;
      await writePause({ reason: 'rate_limited', retryAt }, { totalBookmarks: count, sent: result.received });
      return {
        rateLimited: true,
        retryAt,
        sent: result.received,
        pending: count,
        error: result.error,
      };
    }

    // Everything else (network blip, 5xx) is retried by the next alarm tick
    // (autoFlushAllowed lets `error` through). It is still a pause, and it
    // shows in getStatus() like every other one.
    await writePause({ reason: 'error' }, { totalBookmarks: count, sent: result.received });

    return { error: result.error, pending: count, sent: result.received };
  }
}

/**
 * Get current extension status for the popup.
 */
async function getStatus() {
  const count = await getCount();
  const storage = await chrome.storage.local.get([
    'apiKey', 'apiUrl', 'totalSynced', 'lastSyncAt', 'syncPaused',
  ]);

  return {
    pending: count,
    // A stored key the server has rejected is not a connection.
    connected: !!storage.apiKey && storage.syncPaused?.reason !== 'needs_reconnect',
    // A paced upload keeps running long after page fetching ends, so
    // `pending` alone doesn't show that work is still going.
    syncing: !!currentRun || !!flushInFlight,
    totalSynced: storage.totalSynced || 0,
    lastSyncAt: storage.lastSyncAt || null,
    apiUrl: storage.apiUrl || '',
    // The one pause record (see lib/run-state.js for every reason). The web
    // app acts on needs_upgrade / rate_limited / needs_reconnect and ignores
    // the rest. `retryAt` (epoch ms) means it resumes on its own.
    paused: storage.syncPaused || null,
  };
}

/**
 * Sign this browser out of its xDigests account.
 *
 * Everything here is account-scoped: the stats, the pause, the progress, and
 * the queue. Captured bookmarks belong to the account that captured them, and
 * leaving them queued would upload them into whichever account connects next.
 * Removing only `apiKey` (the old popup behaviour) left all of that behind.
 *
 * The run and the flush in flight are aborted first, and this waits for them
 * to unwind, so none of their late writes (a stats bump, a needs_reconnect
 * pause from the revoked key, a batch POST) can land after the wipe.
 */
async function disconnect() {
  disconnecting = true;
  try {
    const { apiKey, apiUrl } = await chrome.storage.local.get(['apiKey', 'apiUrl']);

    accountController.abort();
    accountController = new AbortController();
    const inFlight = [currentRun ? currentRunDone : null, flushInFlight].filter(Boolean);
    if (inFlight.length > 0) {
      await Promise.race([Promise.allSettled(inFlight), sleep(15000)]);
    }

    const revoked = await revokeKey(apiKey, apiUrl);

    await clearQueue();
    await chrome.storage.local.remove(ACCOUNT_KEYS);
    await updateBadge(0);
    return { disconnected: true, revoked };
  } finally {
    disconnecting = false;
  }
}

/**
 * Update the extension badge with pending count.
 */
async function updateBadge(count) {
  if (count > 0) {
    await chrome.action.setBadgeText({ text: String(count) });
    await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done);
  });
}
