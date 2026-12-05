/**
 * Extension popup — one-click "Connect with X" auth flow.
 * Server URL is hardcoded — user just clicks Connect and authorizes.
 */

const API_URL = 'https://xdigests.com';

const setupView = document.getElementById('setup-view');
const connectedView = document.getElementById('connected-view');
const setupError = document.getElementById('setup-error');
const syncStatus = document.getElementById('sync-status');
const syncMessage = document.getElementById('sync-message');

const connectBtn = document.getElementById('connect-btn');
const totalSynced = document.getElementById('total-synced');
const statLabel = document.getElementById('stat-label');
const lastSyncEl = document.getElementById('last-sync');
const lastSyncTime = document.getElementById('last-sync-time');
const syncBtn = document.getElementById('sync-btn');
const resyncBtn = document.getElementById('resync-btn');
const disconnectBtn = document.getElementById('disconnect-btn');
const progressBarContainer = document.getElementById('progress-bar-container');
const progressBar = document.getElementById('progress-bar');

let progressPollInterval = null;

async function init() {
  const status = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
  if (status.connected) {
    showConnected(status);
  } else {
    showSetup();
  }
}

function showSetup() {
  setupView.style.display = 'block';
  connectedView.style.display = 'none';
}

function showConnected(status) {
  setupView.style.display = 'none';
  connectedView.style.display = 'block';
  totalSynced.textContent = (status.totalSynced || 0).toLocaleString();
  statLabel.textContent = 'Bookmarks imported';
  if (status.lastSyncAt) {
    lastSyncEl.style.display = 'block';
    lastSyncTime.textContent = timeAgo(new Date(status.lastSyncAt));
  }

  // Explain a non-zero pending count on open. Skipped while the sync panel is
  // already in use so this can't clobber a live message from triggerSync().
  if (syncStatus.style.display !== 'none') return;

  if (status.paused) {
    syncStatus.style.display = 'flex';
    syncMessage.textContent = pausedMessage({
      reason: status.paused.reason,
      retryAt: status.paused.retryAt,
      totalBookmarks: status.pending,
    });
  } else if (status.syncing) {
    // A sync or a paced upload can still be running with the popup closed.
    // Show it live — the queue is drained up front, so "Pending 0" alone would
    // read as "nothing left to do" while batches are still going out.
    syncStatus.style.display = 'flex';
    startProgressPolling();
  }
}

function showError(msg) {
  setupError.textContent = msg;
  setupError.style.display = 'block';
}

function hideError() {
  setupError.style.display = 'none';
}

function resetConnectBtn() {
  connectBtn.disabled = false;
  connectBtn.textContent = 'Connect with X';
}

function timeAgo(date) {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return date.toLocaleDateString();
}

// Connect — the service worker owns the new tab and eventual key handoff.
// Popup JavaScript is destroyed as soon as that tab receives focus, so none of
// the durable connection work can live here.
connectBtn.addEventListener('click', async () => {
  hideError();
  connectBtn.disabled = true;
  connectBtn.textContent = 'Connecting...';

  try {
    const result = await chrome.runtime.sendMessage({ type: 'START_CONNECT', apiUrl: API_URL });
    if (result?.error) throw new Error(result.error);
  } catch (err) {
    resetConnectBtn();
    showError(err.message || 'Could not open xDigests. Please try again.');
  }
});

/**
 * Start polling chrome.storage.local for sync progress updates.
 * Updates the sync message and progress bar in real time.
 */
function startProgressPolling() {
  // Idempotent — showConnected() and triggerSync() can both ask for it.
  if (progressPollInterval) return;

  progressBarContainer.style.display = 'block';
  progressBar.style.width = '0%';

  progressPollInterval = setInterval(async () => {
    const { syncProgress, syncPaused } = await chrome.storage.local.get(['syncProgress', 'syncPaused']);
    if (!syncProgress) return;

    if (syncProgress.status === 'syncing') {
      const found = syncProgress.totalBookmarks || 0;
      syncMessage.textContent = `Step 1 of 2 — importing from X (page ${syncProgress.page})`;
      // The big number is the live find count, not a stale total.
      totalSynced.textContent = found.toLocaleString();
      statLabel.textContent = 'Bookmarks found';
      // Log scale so the bar keeps moving without knowing the page count.
      // Import owns 0–60%; upload owns the rest.
      const pct = Math.min(60, Math.log2(syncProgress.page + 1) * 10);
      progressBar.style.width = `${pct}%`;
    } else if (syncProgress.status === 'flushing') {
      // Uploading is paced to respect the server's rate limit, so this phase
      // can take minutes. Show the real batch-by-batch count, not a guess.
      const sent = syncProgress.sent || 0;
      const total = syncProgress.totalBookmarks || 0;
      syncMessage.textContent = `Step 2 of 2 — uploading to xDigests (${sent.toLocaleString()}/${total.toLocaleString()})`;
      totalSynced.textContent = sent.toLocaleString();
      statLabel.textContent = 'Uploaded';
      const pct = total > 0 ? 60 + (sent / total) * 40 : 60;
      progressBar.style.width = `${pct}%`;
    } else if (syncProgress.status === 'paused') {
      // The queue is NOT empty — never let the bar claim otherwise. The reason
      // lives only in syncPaused; syncProgress carries the counts.
      syncMessage.textContent = pausedMessage({ ...(syncPaused || {}), ...syncProgress });
      stopProgressPolling();
    } else if (syncProgress.status === 'failed') {
      progressBar.style.width = '0%';
      stopProgressPolling();
      syncMessage.textContent = `Import failed — ${syncProgress.error || 'please try again'}.`;
    } else if (syncProgress.status === 'done') {
      progressBar.style.width = '100%';
      stopProgressPolling();
      // Settle the stat card on the real all-time total, whoever started
      // this sync — the poll may be the only code running for a background one.
      const status = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
      totalSynced.textContent = (status.totalSynced || 0).toLocaleString();
      statLabel.textContent = 'Bookmarks imported';
      syncMessage.textContent = 'Done — your library is up to date';
    }
  }, 500);
}

/**
 * Human-readable copy for a paused flush.
 * @param {{ reason?: string, retryAt?: number, totalBookmarks?: number, sent?: number }} info
 */
function pausedMessage(info) {
  const pending = info.totalBookmarks || 0;

  if (info.reason === 'rate_limited') {
    // `sent` is only known right after the flush that tripped the limit; on a
    // fresh popup open we just report what's left.
    const prefix = typeof info.sent === 'number' ? `Uploaded ${info.sent}. ` : '';
    return `${prefix}Server limit reached — ${pending} left, resuming ${relativeTime(info.retryAt)}.`;
  }
  if (info.reason === 'needs_upgrade') {
    return 'Full-history import is a Premium feature. Your captured bookmarks are saved and will upload once you upgrade.';
  }
  if (info.reason === 'no_api_key') {
    return 'Not connected — reconnect to upload your queued bookmarks.';
  }
  if (info.reason === 'needs_reconnect') {
    return `This extension was disconnected from your account — reconnect to upload ${pending} queued bookmarks.`;
  }
  if (info.reason === 'interrupted') {
    // Chrome stopped the extension mid-import (an update, a crash or a
    // browser restart). Never "done": the import is incomplete.
    return `Import interrupted — Chrome stopped the extension partway through. ${pending} bookmarks found so far are saved. Click Sync Now to finish.`;
  }
  return `Upload interrupted — ${pending} bookmarks still queued. Retrying shortly.`;
}

/**
 * "in about 2 min" / "shortly" for a future epoch-ms timestamp.
 */
function relativeTime(retryAt) {
  if (typeof retryAt !== 'number') return 'shortly';
  const ms = retryAt - Date.now();
  if (ms <= 0) return 'now';
  const minutes = Math.ceil(ms / 60000);
  return `in about ${minutes} min`;
}

function stopProgressPolling() {
  if (progressPollInterval) {
    clearInterval(progressPollInterval);
    progressPollInterval = null;
  }
}

/**
 * Shared sync trigger used by both Sync Now and Re-sync All.
 */
async function triggerSync() {
  syncBtn.disabled = true;
  resyncBtn.disabled = true;
  syncStatus.style.display = 'flex';
  syncMessage.textContent = 'Syncing...';
  startProgressPolling();

  // A paused run leaves bookmarks queued — keep the explanation on screen
  // instead of auto-hiding it like a completed sync.
  let keepMessageVisible = false;

  try {
    const result = await chrome.runtime.sendMessage({ type: 'SYNC_NOW' });
    stopProgressPolling();

    if (result.needsUpgrade) {
      // Not a failure the user can retry away — their bookmarks stay queued
      // and upload as soon as they're on Pro.
      syncMessage.textContent = pausedMessage({ reason: 'needs_upgrade', totalBookmarks: result.pending });
      progressBar.style.width = '0%';
      keepMessageVisible = true;
      if (result.upgradeUrl) {
        chrome.tabs.create({ url: result.upgradeUrl });
      }
    } else if (result.rateLimited) {
      // Checked before `result.error` — the server's 429 message is attached
      // for logging, but this is a pause the extension resolves on its own.
      syncMessage.textContent = pausedMessage({
        reason: 'rate_limited',
        retryAt: result.retryAt,
        sent: result.sent,
        totalBookmarks: result.pending,
      });
      progressBar.style.width = '0%';
      keepMessageVisible = true;
    } else if (result.skipped) {
      // A background flush was mid-run; don't claim "synced 0".
      syncMessage.textContent = `Upload already in progress — ${result.pending || 0} bookmarks queued.`;
      progressBar.style.width = '0%';
    } else if (result.error) {
      syncMessage.textContent = `Error: ${result.error}`;
      progressBar.style.width = '0%';
    } else {
      syncMessage.textContent = `Done — ${(result.sent || 0).toLocaleString()} bookmarks imported`;
      progressBar.style.width = '100%';
    }

    const status = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
    showConnected(status);
  } catch (err) {
    stopProgressPolling();
    syncMessage.textContent = `Error: ${err.message}`;
    progressBar.style.width = '0%';
  } finally {
    syncBtn.disabled = false;
    resyncBtn.disabled = false;
    if (!keepMessageVisible) {
      setTimeout(() => {
        syncStatus.style.display = 'none';
        progressBarContainer.style.display = 'none';
        progressBar.style.width = '0%';
      }, 3000);
    } else {
      progressBarContainer.style.display = 'none';
    }
  }
}

// Sync Now
syncBtn.addEventListener('click', triggerSync);

// Re-sync All — clear boundary then sync
resyncBtn.addEventListener('click', async () => {
  await chrome.storage.local.remove(['boundaryTweetId', '_newBoundary']);
  await triggerSync();
});

// Disconnect: the service worker owns it. It stops any import or upload in
// flight, revokes the key, and wipes everything account-scoped (stats, pause,
// progress, and the queue), so nothing carries over into the next account.
disconnectBtn.addEventListener('click', async () => {
  disconnectBtn.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'DISCONNECT' });
    if (result?.error) throw new Error(result.error);
  } catch (err) {
    disconnectBtn.disabled = false;
    syncStatus.style.display = 'flex';
    syncMessage.textContent = `Could not disconnect: ${err.message || 'please try again'}`;
    return;
  }

  stopProgressPolling();
  syncStatus.style.display = 'none';
  progressBarContainer.style.display = 'none';
  disconnectBtn.disabled = false;
  totalSynced.textContent = '0';
  lastSyncEl.style.display = 'none';
  resetConnectBtn();
  showSetup();
});

init();
