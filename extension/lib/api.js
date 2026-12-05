/**
 * HTTP client for the X Bookmark Analyzer backend API.
 * Handles API key auth and batch bookmark submission.
 */

// Production server URL — hardcoded, no user input needed
const DEFAULT_API_URL = 'https://xdigests.com';

/** Max bookmarks per POST — mirrors `ingestSchema`'s `.max(100)` server-side. */
const BATCH_SIZE = 100;

/**
 * The server rate-limits POST /api/extension/ingest to 10 requests per fixed
 * 60s window. MIRRORS `RATE_LIMITS.extensionIngest` in src/lib/rate-limit.ts;
 * if that changes, change this window and BATCH_DELAY_MS with it.
 */
const SERVER_LIMIT_WINDOW_MS = 60 * 1000;

/**
 * Minimum spacing between batch POSTs.
 *
 * 60000ms / 10 requests = 6000ms is the exact rate that saturates the server's
 * window; anything faster earns a 429. 6500ms adds ~8% headroom so that clock
 * skew, retries elsewhere in the extension, and the fixed-window boundary
 * (where two windows' worth of requests can bunch up) still leave us under the
 * cap. The delay is applied *after* a response returns, so real-world spacing
 * is 6500ms + round-trip time — strictly more margin, never less.
 *
 * A 1,000-bookmark Deep Import is 10 batches ≈ 59s of pacing; a 5,000-bookmark
 * import is 50 batches ≈ 5.3 min.
 */
const BATCH_DELAY_MS = 6500;

/** How long to back off after a 429 that carries no usable Retry-After. */
const DEFAULT_RETRY_AFTER_MS = SERVER_LIMIT_WINDOW_MS;
/** Guard rails so a malformed Retry-After can't wedge the queue. */
const MIN_RETRY_AFTER_MS = 1000;
const MAX_RETRY_AFTER_MS = 15 * 60 * 1000;

/**
 * Get the configured API URL and key from storage.
 */
async function getConfig() {
  const result = await chrome.storage.local.get(['apiKey', 'apiUrl']);
  return {
    apiKey: result.apiKey || '',
    apiUrl: result.apiUrl || DEFAULT_API_URL,
  };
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

/**
 * Parse an RFC 7231 Retry-After header (delta-seconds or HTTP-date) into a
 * clamped millisecond delay. Falls back to the server's window length.
 * @param {string|null} headerValue
 * @returns {number} Milliseconds to wait before retrying
 */
function parseRetryAfter(headerValue) {
  if (!headerValue) return DEFAULT_RETRY_AFTER_MS;

  const clamp = ms => Math.min(Math.max(ms, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);

  // delta-seconds form: "60"
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return clamp(seconds * 1000);

  // HTTP-date form: "Wed, 21 Oct 2026 07:28:00 GMT"
  const when = Date.parse(headerValue);
  if (!Number.isNaN(when)) return clamp(when - Date.now());

  return DEFAULT_RETRY_AFTER_MS;
}

/**
 * Send bookmarks to the backend ingest endpoint.
 *
 * Batches are paced (see BATCH_DELAY_MS) so a Deep Import stays inside the
 * server's ingest rate limit. Whatever the outcome, the caller is told exactly
 * which bookmarks were *not* delivered via `unsent`, so they can be re-queued
 * without also re-queueing the ones the server already has. A batch that fails
 * for any reason counts as unsent in its entirety — partial credit within a
 * batch is not observable from here.
 *
 * `signal` (an AbortSignal) stops the run between batches and cancels a POST
 * in flight. The result then carries `aborted: true`. Disconnect uses it, so
 * no batch goes out after the user has signed this browser out.
 *
 * @param {Array} bookmarks - Array of BookmarkInsert objects
 * @param {{
 *   onProgress?: (p: { sent: number, total: number, batch: number, batches: number }) => void | Promise<void>,
 *   onBatchDelivered?: (batch: Array) => void | Promise<void>,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<{
 *   success: boolean,
 *   aborted?: boolean,
 *   received: number,
 *   unsent: Array,
 *   error?: string,
 *   needsUpgrade?: boolean,
 *   upgradeUrl?: string,
 *   rateLimited?: boolean,
 *   retryAt?: number,
 * }>}
 */
export async function sendBookmarks(bookmarks, options = {}) {
  // onBatchDelivered(batch) runs after each 2xx, before the next batch — the
  // caller removes exactly those items from its durable queue.
  const { onProgress, onBatchDelivered, signal } = options;
  const { apiKey, apiUrl } = await getConfig();

  if (!apiKey) {
    return { success: false, error: 'No API key configured', received: 0, unsent: bookmarks };
  }

  if (bookmarks.length === 0) {
    return { success: true, received: 0, unsent: [] };
  }

  // Split into batches of 100 (backend max)
  const batches = [];
  for (let i = 0; i < bookmarks.length; i += BATCH_SIZE) {
    batches.push(bookmarks.slice(i, i + BATCH_SIZE));
  }

  let totalReceived = 0;
  // Index of the first bookmark not yet confirmed by a 2xx. Only advances on
  // success, so `bookmarks.slice(deliveredUpTo)` is always the exact undelivered
  // tail — including the batch that just failed.
  let deliveredUpTo = 0;

  console.log(`[XBA] Sending ${bookmarks.length} bookmarks in ${batches.length} batch(es) to ${apiUrl}`);

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const isLastBatch = i === batches.length - 1;

    // Stay under the server's fixed-window limit rather than discovering it
    // via 429s. No delay before the first batch — the window may be untouched.
    if (i > 0) {
      await sleep(BATCH_DELAY_MS, signal);
    }

    if (signal?.aborted) {
      return {
        success: false,
        aborted: true,
        error: 'Upload cancelled',
        received: totalReceived,
        unsent: bookmarks.slice(deliveredUpTo),
      };
    }

    try {
      const response = await fetch(`${apiUrl}/api/extension/ingest`, {
        signal,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          ...(isLastBatch ? { 'X-Final-Batch': 'true' } : {}),
        },
        body: JSON.stringify({ bookmarks: batch }),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        console.error(`[XBA] Ingest error on batch ${i + 1}/${batches.length}:`, JSON.stringify(data));

        // The key was revoked (or never valid). Retrying can't fix it, so say
        // so distinctly — the caller pauses until a new key arrives instead of
        // re-posting every 30 seconds while the UI still reads "Connected".
        if (response.status === 401) {
          return {
            success: false,
            needsReconnect: true,
            error: data.error || 'This extension is no longer connected to your account.',
            received: totalReceived,
            unsent: bookmarks.slice(deliveredUpTo),
          };
        }

        // Full-history import is a Premium feature. Surface this distinctly so the
        // popup can offer an upgrade rather than showing a generic failure.
        if (response.status === 402) {
          return {
            success: false,
            needsUpgrade: true,
            upgradeUrl: `${apiUrl}${data.upgrade_url || '/pricing'}`,
            error: data.error || 'Full-history import is a Premium feature.',
            received: totalReceived,
            unsent: bookmarks.slice(deliveredUpTo),
          };
        }

        // A 429 is a "come back later", not a failure. Stop the run and hand
        // the caller a wall-clock time to resume at; everything already
        // delivered stays delivered.
        if (response.status === 429) {
          const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'));
          console.warn(`[XBA] Rate limited by server. Pausing for ${Math.round(retryAfterMs / 1000)}s.`);
          return {
            success: false,
            rateLimited: true,
            retryAt: Date.now() + retryAfterMs,
            error: data.error || 'Rate limited. Try again shortly.',
            received: totalReceived,
            unsent: bookmarks.slice(deliveredUpTo),
          };
        }

        return {
          success: false,
          error: data.error || `HTTP ${response.status}`,
          received: totalReceived,
          unsent: bookmarks.slice(deliveredUpTo),
        };
      }

      const data = await response.json();
      totalReceived += data.received || batch.length;
      deliveredUpTo += batch.length;

      if (onBatchDelivered) {
        // A failed ack only means the batch is re-sent later — the ingest is
        // an idempotent upsert — so it must never abort the run.
        try {
          await onBatchDelivered(batch);
        } catch (err) {
          console.warn('[XBA] onBatchDelivered callback failed:', err);
        }
      }

      if (onProgress) {
        // Awaited so a storage write here can never land *after* the caller's
        // final 'done'/'paused' write and resurrect a stale 'flushing' state.
        // Never let a reporting failure abort a run that is otherwise fine.
        try {
          await onProgress({
            sent: deliveredUpTo,
            total: bookmarks.length,
            batch: i + 1,
            batches: batches.length,
          });
        } catch (err) {
          console.warn('[XBA] onProgress callback failed:', err);
        }
      }
    } catch (err) {
      return {
        success: false,
        ...(signal?.aborted ? { aborted: true } : {}),
        error: err.message || 'Network error',
        received: totalReceived,
        unsent: bookmarks.slice(deliveredUpTo),
      };
    }
  }

  return { success: true, received: totalReceived, unsent: [] };
}

/**
 * Revoke this browser's key on the server. Best effort: disconnect goes ahead
 * locally either way, so this never throws.
 * @returns {Promise<boolean>} true when the server confirmed it
 */
export async function revokeKey(apiKey, apiUrl) {
  if (!apiKey) return false;
  try {
    const response = await fetch(`${apiUrl || DEFAULT_API_URL}/api/extension/keys/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Check if the API key is valid by checking connectivity.
 */
export async function checkConnection() {
  const { apiKey, apiUrl } = await getConfig();
  if (!apiKey) return { connected: false, error: 'No API key' };

  try {
    // Send empty-ish request to test auth (will fail validation but 400 = auth OK)
    const response = await fetch(`${apiUrl}/api/extension/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ bookmarks: [] }),
    });

    if (response.status === 401) {
      return { connected: false, error: 'Invalid or revoked API key' };
    }

    // 400 (validation error for empty array) or 200 = key is valid
    return { connected: true };
  } catch (err) {
    return { connected: false, error: err.message || 'Network error' };
  }
}
