/**
 * Lightweight content script injected on the webapp domain.
 * Bridges DOM events from the webapp to the extension service worker.
 *
 * The webapp dispatches 'xba-sync-request' → this script forwards to
 * the service worker → sends 'xba-sync-response' back to the page.
 *
 * Also marks the page so the webapp knows the extension is installed.
 */

// Signal to the webapp that the extension is installed
document.documentElement.setAttribute('data-xba-extension', 'true');

// Listen for sync requests from the webapp
window.addEventListener('xba-sync-request', async () => {
  try {
    const result = await chrome.runtime.sendMessage({ type: 'SYNC_NOW' });
    window.dispatchEvent(new CustomEvent('xba-sync-response', {
      detail: result,
    }));
  } catch (err) {
    window.dispatchEvent(new CustomEvent('xba-sync-response', {
      detail: { error: err.message || 'Extension error' },
    }));
  }
});

// Listen for API key from the connect page
window.addEventListener('xba-set-key', (event) => {
  const key = event.detail?.key;
  if (key && typeof key === 'string' && key.startsWith('ext_')) {
    chrome.storage.local.set({ apiKey: key, apiUrl: window.location.origin }, () => {
      // A new key is a new chance: lift any pause (e.g. needs_reconnect after
      // a revoked key), matching the hash handoff in the service worker.
      chrome.storage.local.remove(['syncPaused'], () => {
        window.dispatchEvent(new CustomEvent('xba-key-stored', { detail: { success: true } }));
      });
    });
  }
});

// Listen for status requests from the webapp
window.addEventListener('xba-status-request', async () => {
  try {
    const result = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
    window.dispatchEvent(new CustomEvent('xba-status-response', {
      detail: result,
    }));
  } catch (err) {
    window.dispatchEvent(new CustomEvent('xba-status-response', {
      detail: { error: err.message || 'Extension error' },
    }));
  }
});
