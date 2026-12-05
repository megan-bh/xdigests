/**
 * IndexedDB-backed queue for bookmark data.
 * Persists across service worker restarts (MV3 requirement).
 * Deduplicates by tweet_id before flushing.
 */

const DB_NAME = 'xba_queue';
const DB_VERSION = 1;
const STORE_NAME = 'pending_bookmarks';

/**
 * X never tells us when a bookmark was made, so ordering has to be synthesized
 * from the order X hands them back (newest bookmarked first). We stamp a
 * descending clock at capture time, matching what the server-side API sync
 * does.
 *
 * This has to happen here rather than server-side: the queue is keyed by
 * tweet_id, so `getAll()` returns tweet-ID order, and uploads arrive in
 * 100-item batches. Without a stamp the server would fall back to NOW() per
 * batch, which makes later batches look *newer* — exactly inverting a deep
 * import.
 */
const CURSOR_KEY = 'bookmarkedAtCursor';
const STEP_MS = 1000;

/**
 * Every read or write of the cursor goes through this chain.
 *
 * Stamping is a read-modify-write of one storage key, with awaits between the
 * read and the write. Two captures that land together (two x.com tabs, or the
 * run's tab plus a passive one) used to read the SAME cursor and stamp
 * overlapping times, so their bookmarks interleaved at random on the server.
 * A reset or clear that landed between a stamp's read and write was also
 * undone by that write, which brought an ended run back to life.
 */
let cursorChain = Promise.resolve();
function withCursorLock(fn) {
  const result = cursorChain.then(fn, fn);
  cursorChain = result.catch(() => {});
  return result;
}

/** Starts a fresh descending run. Call at the top of a full sync. */
export function resetBookmarkCursor() {
  return withCursorLock(() => chrome.storage.local.set({ [CURSOR_KEY]: Date.now() }));
}

/**
 * Ends the run so later passive captures stamp from the current time. The run
 * owns this: it calls it when page fetching ends, and again on every exit path.
 */
export function clearBookmarkCursor() {
  return withCursorLock(() => chrome.storage.local.remove([CURSOR_KEY]));
}

function stampBookmarkedAt(bookmarks) {
  return withCursorLock(async () => {
    const stored = await chrome.storage.local.get([CURSOR_KEY]);
    // No cursor means this is a passive capture of something just bookmarked,
    // which genuinely belongs at "now".
    let cursor = typeof stored[CURSOR_KEY] === 'number' ? stored[CURSOR_KEY] : Date.now();

    for (const bookmark of bookmarks) {
      if (!bookmark.bookmarked_at) {
        bookmark.bookmarked_at = new Date(cursor).toISOString();
      }
      cursor -= STEP_MS;
    }

    if (typeof stored[CURSOR_KEY] === 'number') {
      await chrome.storage.local.set({ [CURSOR_KEY]: cursor });
    }
    return bookmarks;
  });
}

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'tweet_id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Add bookmarks to the queue. Deduplicates by tweet_id (put = upsert).
 * @param {Array} bookmarks - Array of BookmarkInsert objects
 * @returns {Promise<number>} Total items in queue after add
 */
export async function enqueue(bookmarks) {
  await stampBookmarkedAt(bookmarks);

  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);

  for (const bookmark of bookmarks) {
    store.put(bookmark); // upsert by tweet_id
  }

  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });

  return getCount();
}

/**
 * Read every pending bookmark WITHOUT removing it.
 *
 * The queue is the source of truth until the server acknowledges a batch —
 * the flush deletes exactly what got a 2xx, batch by batch (`ackDelivered`).
 * It used to drain-and-clear up front and then upload from memory over a
 * paced, minutes-long run, so a service-worker teardown mid-upload silently
 * dropped the unsent tail. Now a teardown loses nothing: the next flush
 * re-sends only what was never acknowledged, and the ingest is an idempotent
 * upsert, so a re-sent batch is harmless.
 * @returns {Promise<Array>} All pending bookmarks
 */
export async function peekAll() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const request = tx.objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Remove bookmarks the server has confirmed, by tweet_id.
 * @param {string[]} tweetIds
 */
export async function ackDelivered(tweetIds) {
  if (!tweetIds.length) return;
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  for (const id of tweetIds) store.delete(id);
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Get the number of pending items.
 * @returns {Promise<number>}
 */
export async function getCount() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const request = tx.objectStore(STORE_NAME).count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Drop every pending bookmark. Only for disconnect: queued items were captured
 * for the account being disconnected and must not upload to the next one.
 */
export async function clearQueue() {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).clear();
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
