import { test, expect, chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  startMockWebapp,
  startMockX,
  type MockWebappHandle,
  type MockXHandle,
  type MockXRequest,
} from './mock-webapp';
import { makeBookmarksResponse, makeTweetEntry } from '../fixtures/x-graphql-bookmarks';

/**
 * Loads the real unpacked extension into real Chrome and drives it.
 *
 * This is the only test that proves the extension *runs* — that the manifest is
 * valid, the MV3 service worker boots, the ES-module imports resolve, and the
 * capture→queue→upload path works against HTTP. The unit tests cover the logic
 * in isolation; this covers "does Chrome accept it at all", which no amount of
 * unit testing can.
 *
 * Extensions require a persistent context and cannot be loaded in old headless,
 * so this runs headed under a throwaway profile. It also has to run serially —
 * one Chrome profile, one service worker and one mock server on a fixed port
 * are shared by the whole file — which is why playwright.config.ts gives it its
 * own non-parallel project.
 *
 * Three Chrome facts shape how the tests below reach into the extension:
 *
 * 1. `worker.evaluate()` takes a *function*, not a string. A string is
 *    evaluated as an expression, so passing `'() => ...'` yields a function
 *    object that serialises to `undefined` and every call silently no-ops.
 * 2. `chrome.runtime.sendMessage()` is never delivered to the context that sent
 *    it, so the service worker cannot message its own onMessage listener —
 *    it throws "Receiving end does not exist". Messages therefore go through an
 *    extension *page* (`driver`, the real popup), exactly as the UI does.
 * 3. `import()` is disallowed in a ServiceWorkerGlobalScope by spec, so the
 *    test cannot pull in `lib/queue.js` to stage state. That is a good
 *    constraint: bookmarks are staged by sending the same `BOOKMARK_DATA`
 *    message the content script sends, which runs the real transformer, the
 *    real dedup and the real queue rather than a test-only shortcut.
 * 4. Stopping the worker (the restart test does it over CDP, as Chrome's idle
 *    or crash teardown would) kills Playwright's `Worker` handle for good:
 *    `evaluate` then throws "Execution context was destroyed", and no new
 *    `serviceworker` event fires. So storage and IndexedDB are read through
 *    `driver`, an extension page with the same origin (same chrome.storage,
 *    same IndexedDB), and that keeps working across restarts.
 *
 * A real Deep Import (SYNC_NOW) runs against a fake https://x.com (see
 * startMockX). Chrome resolves x.com to it, so the real content script and
 * injected.js run on its pages and nothing touches the network.
 */

declare const chrome: {
  storage: {
    local: {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string[]): Promise<void>;
    };
  };
  runtime: {
    getManifest(): Record<string, unknown>;
    sendMessage(message: unknown): Promise<unknown>;
  };
};

const EXTENSION_PATH = path.resolve(__dirname, '../../extension');
const API_KEY = 'ext_mock_key_12345';
/** Only the path shape matters — the worker routes on /Bookmarks. */
const BOOKMARKS_ENDPOINT = '/i/api/graphql/abcdef123/Bookmarks';

/**
 * Mirrors the IndexedDB constants in extension/lib/queue.js. Duplicated rather
 * than imported because the worker cannot `import()`; only the store's identity
 * is copied here, never its behaviour.
 */
const QUEUE_DB = 'xba_queue';
const QUEUE_STORE = 'pending_bookmarks';

let context: BrowserContext;
let worker: Worker;
/** An extension-origin page, used as the sender for runtime messages. */
let driver: Page;
let extensionId: string;
let mock: MockWebappHandle;
let mockX: MockXHandle;
let userDataDir: string;

/** One entry of X's GraphQL bookmarks timeline, with predictable content. */
function entry(id: string, text = `content ${id}`) {
  return makeTweetEntry({ id, screenName: 'alice', name: 'Alice', text });
}

/** Sends a runtime message from the popup, the way the real UI does. */
function sendMessage<R>(message: Record<string, unknown>): Promise<R> {
  return driver.evaluate((m) => chrome.runtime.sendMessage(m), message) as Promise<R>;
}

/**
 * Feeds one page of X's GraphQL bookmarks response through the extension's real
 * capture path: transformer → bookmarked_at stamping → IndexedDB queue.
 */
function capture(entries: unknown[]): Promise<{ queued: number }> {
  return sendMessage({
    type: 'BOOKMARK_DATA',
    endpoint: BOOKMARKS_ENDPOINT,
    data: makeBookmarksResponse(entries),
  });
}

async function pendingCount(): Promise<number> {
  const status = await sendMessage<{ pending: number }>({ type: 'GET_STATUS' });
  return status.pending;
}

function readStorage<T>(key: string): Promise<T | undefined> {
  return driver.evaluate(
    async (k) => (await chrome.storage.local.get([k]))[k],
    key
  ) as Promise<T | undefined>;
}

function writeStorage(items: Record<string, unknown>): Promise<void> {
  return driver.evaluate((i) => chrome.storage.local.set(i), items);
}

interface Status {
  pending: number;
  connected: boolean;
  syncing: boolean;
  totalSynced: number;
  paused: { reason?: string; retryAt?: number } | null;
}

interface SyncResult {
  sent?: number;
  skipped?: boolean;
  error?: string;
}

interface Progress {
  status?: string;
  page?: number;
  totalBookmarks?: number;
  reason?: string;
}

/**
 * What the fake x.com answers to each Bookmarks query, keyed by which page
 * sent it (MockXRequest.variables.source). No bottom cursor and no ct0 cookie,
 * so a run takes its first page, finds it cannot paginate directly, and
 * uploads. Nothing ever leaves for the real X.
 */
function xBody(req: MockXRequest) {
  const source = String(req.variables.source ?? '');
  if (source === 'run-tab') return makeBookmarksResponse([entry('run1'), entry('run2'), entry('run3')]);
  if (source === 'user-tab') return makeBookmarksResponse([entry('user1'), entry('user2')]);
  if (source === 'scroll') {
    const page = String(req.variables.cursor);
    return makeBookmarksResponse(Array.from({ length: 5 }, (_, i) => entry(`${page}-${i}`)));
  }
  return makeBookmarksResponse([]);
}

/** The background x.com tab a Deep Import opens, if it is open. */
function runTab(): Page | undefined {
  return context.pages().find((p) => p.url().startsWith('https://x.com/i/bookmarks'));
}

/** SYNC_NOW, not awaited. A worker teardown rejects it, and that is fine here. */
function startSync(): Promise<SyncResult> {
  return sendMessage<SyncResult>({ type: 'SYNC_NOW' }).catch((err) => ({ error: String(err) }));
}

/** Resolves to `value` after `ms`: a deadline for a promise that may never settle. */
function after<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

/** Gives the extension its key back after a test that disconnected it. */
function restoreKey(): Promise<void> {
  return writeStorage({ apiKey: API_KEY, apiUrl: mock.url });
}

/**
 * Stops the MV3 service worker, the way Chrome's idle or crash teardown does.
 * Memory is lost, while chrome.storage and IndexedDB survive. The next event
 * starts a fresh worker.
 */
async function stopServiceWorker(): Promise<void> {
  const cdp = await context.newCDPSession(driver);
  await cdp.send('ServiceWorker.enable');
  const stopped = new Promise<void>((resolve) => {
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      if (versions.some((v) => v.scriptURL.includes(extensionId) && v.runningStatus === 'stopped')) {
        resolve();
      }
    });
  });
  await cdp.send('ServiceWorker.stopAllWorkers');
  await Promise.race([stopped, after(5000, undefined)]);
  await cdp.detach();
}

test.beforeAll(async () => {
  mock = await startMockWebapp();
  // Started before Chrome, which needs its port in the resolver rules.
  mockX = await startMockX(xBody);

  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xba-ext-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    ignoreHTTPSErrors: true,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--no-first-run',
      '--no-default-browser-check',
      `--host-resolver-rules=MAP x.com:443 127.0.0.1:${mockX.port}, MAP twitter.com:443 127.0.0.1:${mockX.port}`,
      '--ignore-certificate-errors',
    ],
  });

  const existing = context.serviceWorkers();
  worker = existing.length > 0
    ? existing[0]
    : await context.waitForEvent('serviceworker', { timeout: 30_000 });

  extensionId = worker.url().split('/')[2];

  // Point the extension at the mock instead of production xdigests.com.
  await worker.evaluate(
    async ({ url, key }) => {
      await chrome.storage.local.set({ apiUrl: url, apiKey: key });
    },
    { url: mock.url, key: API_KEY }
  );

  driver = await context.newPage();
  await driver.goto(`chrome-extension://${extensionId}/popup/popup.html`);
});

test.afterAll(async () => {
  await context?.close();
  await mock?.close();
  await mockX?.close();
  if (userDataDir) fs.rmSync(userDataDir, { recursive: true, force: true });
});

test.beforeEach(async () => {
  mock.reset();
  mockX.reset();

  // Emptying the queue matters as much as clearing storage: the tests that
  // deliberately leave items behind (the Pro gate, the rate limit) would
  // otherwise have their leftovers swept into the next test's upload and shift
  // every count by an amount that depends on execution order.
  await driver.evaluate(
    async ({ db, store }) => {
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const conn = open.result;
          if (!conn.objectStoreNames.contains(store)) {
            conn.close();
            resolve();
            return;
          }
          const tx = conn.transaction(store, 'readwrite');
          tx.objectStore(store).clear();
          tx.oncomplete = () => {
            conn.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });

      await chrome.storage.local.remove([
        'syncPaused',
        'syncProgress',
        'bookmarkedAtCursor',
        'totalSynced',
        'boundaryTweetId',
        '_newBoundary',
        'syncRun',
      ]);
    },
    { db: QUEUE_DB, store: QUEUE_STORE }
  );
});

test.afterEach(async () => {
  // A run test that failed partway must not leave its tab, or its run, behind
  // for the next test. Closing the tab ends a run on old and new code alike.
  for (const page of context.pages()) {
    if (page.url().startsWith('https://x.com/')) await page.close().catch(() => {});
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const status = await sendMessage<Status>({ type: 'GET_STATUS' }).catch(() => null);
    if (!status?.syncing) break;
    await new Promise((r) => setTimeout(r, 250));
  }
});

test('the extension loads and its service worker boots', async () => {
  expect(worker).toBeTruthy();
  // chrome-extension://<id>/service-worker.js
  expect(worker.url()).toContain('service-worker.js');
  expect(extensionId).toMatch(/^[a-z]{32}$/);
});

test('the manifest is valid MV3 with the permissions it actually uses', async () => {
  const manifest = await driver.evaluate(() => chrome.runtime.getManifest());

  expect(manifest.manifest_version).toBe(3);
  expect(manifest.name).toContain('xDigests');
  // Each of these is exercised somewhere in the worker; an unused permission is
  // a Chrome Web Store review risk.
  expect(manifest.permissions).toEqual(
    expect.arrayContaining(['storage', 'alarms', 'tabs', 'scripting', 'cookies', 'notifications'])
  );
});

test('the popup renders its connected view', async () => {
  await driver.reload();

  await expect(driver.locator('#connected-view')).toBeVisible();
  await expect(driver.locator('#sync-btn')).toBeVisible();
});

test('GET_STATUS reports connected once a key is stored', async () => {
  const status = await sendMessage<{ connected: boolean; pending: number }>({ type: 'GET_STATUS' });

  expect(status.connected).toBe(true);
  expect(status.pending).toBe(0);
});

test('the service worker completes linking after the initiating popup closes', async () => {
  await driver.evaluate(async () => {
    await chrome.storage.local.remove(['apiKey']);
  });

  // Use a disposable extension page as the popup. Closing it immediately after
  // START_CONNECT reproduces Chrome's real popup lifecycle when the active web
  // tab steals focus.
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  const result = await popup.evaluate(
    ({ apiUrl }) => chrome.runtime.sendMessage({ type: 'START_CONNECT', apiUrl }),
    { apiUrl: mock.url }
  ) as { opened?: boolean; error?: string };
  await popup.close();

  expect(result.error).toBeUndefined();
  expect(result.opened).toBe(true);
  await expect.poll(() => readStorage<string>('apiKey')).toBe(API_KEY);
  await expect.poll(() => context.pages().filter((page) => page.url().startsWith(mock.url)).length).toBe(0);
});

test('a captured page of bookmarks uploads to the backend and lands intact', async () => {
  await capture([entry('t1', 'hello from the extension'), entry('t2', 'second one')]);

  const result = await sendMessage<{ sent?: number; error?: string }>({ type: 'FLUSH_NOW' });

  expect(result.error).toBeUndefined();
  expect(result.sent).toBe(2);
  expect(mock.received).toHaveLength(2);
  expect(mock.received.map((b) => b.tweet_id).sort()).toEqual(['t1', 't2']);

  // The content has to survive the whole trip, not just the ids.
  const t1 = mock.received.find((b) => b.tweet_id === 't1');
  expect(t1?.content).toBe('hello from the extension');
  expect(t1?.author_username).toBe('alice');
  expect(t1?.tweet_url).toBe('https://x.com/alice/status/t1');

  // The final batch must be marked so the server runs its post-import work.
  expect(mock.requests.at(-1)?.finalBatch).toBe(true);
  expect(mock.requests.at(-1)?.auth).toContain('ext_');
});

test('bookmarked_at is stamped descending so import order survives', async () => {
  // A descending run is normally opened by SYNC_NOW, which needs a real x.com
  // tab. The cursor it sets is a plain storage key, so seed that directly and
  // let the extension's own stamping do the rest.
  await writeStorage({ bookmarkedAtCursor: Date.now() });

  await capture([entry('newest'), entry('middle'), entry('oldest')]);
  await sendMessage({ type: 'FLUSH_NOW' });

  const byId = Object.fromEntries(mock.received.map((b) => [b.tweet_id, b.bookmarked_at as string]));
  // X returns newest-bookmarked first, so the first captured item must carry
  // the latest timestamp or the library renders upside down.
  expect(new Date(byId.newest).getTime()).toBeGreaterThan(new Date(byId.middle).getTime());
  expect(new Date(byId.middle).getTime()).toBeGreaterThan(new Date(byId.oldest).getTime());
});

test('a free account pauses the queue instead of hot-looping the endpoint', async () => {
  mock.mode = 'free';

  await capture([entry('p1', 'gated')]);

  const result = await sendMessage<{ needsUpgrade?: boolean; pending?: number }>({ type: 'FLUSH_NOW' });

  expect(result.needsUpgrade).toBe(true);
  expect(mock.received).toHaveLength(0);

  // The bookmark stays queued so it uploads the moment they upgrade...
  expect(await pendingCount()).toBe(1);

  // ...and the pause has no retryAt, meaning "wait for the user", not "retry soon".
  const paused = await readStorage<{ reason?: string; retryAt?: number }>('syncPaused');
  expect(paused?.reason).toBe('needs_upgrade');
  expect(paused?.retryAt).toBeUndefined();
});

test('a rate limit re-queues only the undelivered tail', async () => {
  // 150 bookmarks = 2 batches. Fail the second.
  mock.failNthWith = { n: 2, status: 429 };

  await capture(Array.from({ length: 150 }, (_, i) => entry(`r${i}`)));

  await sendMessage({ type: 'FLUSH_NOW' });

  // Batch 1 landed and must not be sent again.
  expect(mock.received).toHaveLength(100);
  expect(await pendingCount()).toBe(50);

  // A rate limit is temporary, so the pause carries a retryAt and clears itself.
  const paused = await readStorage<{ reason?: string; retryAt?: number }>('syncPaused');
  expect(paused?.reason).toBe('rate_limited');
  expect(typeof paused?.retryAt).toBe('number');
});

test('an interrupted upload never reports done while items are still queued', async () => {
  mock.failNthWith = { n: 1, status: 500 };

  await capture([entry('x1')]);

  await sendMessage({ type: 'FLUSH_NOW' });

  const progress = await readStorage<{ status?: string }>('syncProgress');
  expect(progress?.status).not.toBe('done');
  expect(await pendingCount()).toBe(1);
});

test('bookmarks stay queued until the server acknowledges them', async () => {
  // 150 bookmarks = 2 batches, paced ~6.5s apart. Before the lease model the
  // queue was drained up front, so during that gap IndexedDB was already EMPTY
  // while 50 bookmarks existed only in the worker's memory — a teardown then
  // lost them for good. Now each batch leaves the queue only on its 2xx.
  await capture(Array.from({ length: 150 }, (_, i) => entry(`l${i}`)));

  const flushing = sendMessage<{ sent?: number }>({ type: 'FLUSH_NOW' });

  await expect.poll(() => mock.received.length, { timeout: 5000 }).toBe(100);
  // Mid-upload: batch 1 acknowledged and removed, batch 2 still durable.
  expect(await pendingCount()).toBe(50);

  const result = await flushing;
  expect(result.sent).toBe(150);
  expect(mock.received).toHaveLength(150);
  expect(await pendingCount()).toBe(0);
});

test('a revoked key pauses for reconnect, keeps the queue, and reads as disconnected', async () => {
  mock.failNthWith = { n: 1, status: 401 };

  await capture([entry('k1'), entry('k2')]);

  const result = await sendMessage<{ needsReconnect?: boolean }>({ type: 'FLUSH_NOW' });
  expect(result.needsReconnect).toBe(true);

  // Nothing lost, and no 30-second retry loop: the pause has no retryAt.
  expect(await pendingCount()).toBe(2);
  const paused = await readStorage<{ reason?: string; retryAt?: number }>('syncPaused');
  expect(paused?.reason).toBe('needs_reconnect');
  expect(paused?.retryAt).toBeUndefined();

  // The web app reads `connected` to decide between syncing and re-pairing.
  const status = await sendMessage<{ connected?: boolean }>({ type: 'GET_STATUS' });
  expect(status.connected).toBe(false);
});

// ---------------------------------------------------------------------------
// Deep Import lifecycle (extension/lib/run-state.js). Each test below fails on
// the code before the lifecycle was made explicit.
// ---------------------------------------------------------------------------

test('every pause reason reaches GET_STATUS, and it lives in one place', async () => {
  // A 5xx is retried on the next alarm tick, but it is still a pause. It used
  // to exist only as syncProgress.reason, which GET_STATUS never reported.
  mock.failNthWith = { n: 1, status: 500 };
  await capture([entry('e1')]);
  await sendMessage({ type: 'FLUSH_NOW' });

  let status = await sendMessage<Status>({ type: 'GET_STATUS' });
  expect(status.paused?.reason).toBe('error');
  // syncProgress carries only the counts, so the two can't disagree.
  const progress = await readStorage<Progress>('syncProgress');
  expect(progress?.status).toBe('paused');
  expect(progress?.reason).toBeUndefined();

  // The next upload that lands clears it.
  await sendMessage({ type: 'FLUSH_NOW' });
  status = await sendMessage<Status>({ type: 'GET_STATUS' });
  expect(status.paused).toBeNull();
  expect(status.pending).toBe(0);
});

test('captures that land together never share a bookmarked_at', async () => {
  // Stamping is a read-modify-write of the cursor. Unserialised, concurrent
  // captures all read the same cursor and stamp overlapping times.
  await writeStorage({ bookmarkedAtCursor: Date.now() });

  await Promise.all([
    capture([entry('a1'), entry('a2'), entry('a3')]),
    capture([entry('b1'), entry('b2'), entry('b3')]),
    capture([entry('c1'), entry('c2'), entry('c3')]),
  ]);
  await sendMessage({ type: 'FLUSH_NOW' });

  const stamps = mock.received.map((b) => b.bookmarked_at);
  expect(stamps).toHaveLength(9);
  expect(new Set(stamps).size).toBe(9);
});

test('a run whose final upload was skipped still ends its bookmarked_at run', async () => {
  test.setTimeout(60_000);

  // 250 bookmarks = 3 batches paced ~6.5s apart, so this upload is still
  // running when the sync below finishes fetching and goes to flush.
  await capture(Array.from({ length: 250 }, (_, i) => entry(`s${i}`)));
  const flushing = sendMessage<SyncResult>({ type: 'FLUSH_NOW' });
  await expect.poll(() => mock.received.length, { timeout: 5000 }).toBe(100);

  const result = await sendMessage<SyncResult>({ type: 'SYNC_NOW' });
  expect(result.skipped).toBe(true);

  // The cursor used to be cleared only inside a flush that actually ran, so a
  // skipped one left it set, and passive captures joined the run's sequence.
  expect(await readStorage('bookmarkedAtCursor')).toBeUndefined();

  const before = Date.now();
  await capture([entry('after-run')]);
  await flushing;
  await sendMessage({ type: 'FLUSH_NOW' });
  const later = mock.received.find((b) => b.tweet_id === 'after-run');
  expect(new Date(later?.bookmarked_at as string).getTime()).toBeGreaterThanOrEqual(before - 1000);
});

test("only the run's own tab can answer its first page", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  mockX.onBookmarks = async (req) => {
    if (req.variables.source === 'run-tab') await held;
    return xBody(req);
  };

  const sync = startSync();
  await expect.poll(() => !!runTab(), { timeout: 10_000 }).toBe(true);

  // The user's own x.com tab fires the same Bookmarks query while the run is
  // still waiting for page 1.
  const userTab = await context.newPage();
  try {
    await userTab.goto('https://x.com/home');
    await expect
      .poll(() => mockX.graphqlCalls.some((c) => c.variables.source === 'user-tab'), { timeout: 10_000 })
      .toBe(true);

    // Accepting it used to end the wait, close the run's tab and paginate with
    // the other tab's request. Now it is only a passive capture.
    await driver.waitForTimeout(4000);
    expect(runTab()).toBeTruthy();
    expect(await pendingCount()).toBe(2);

    release();
    const result = await Promise.race([sync, after(20_000, { error: 'run never finished' } as SyncResult)]);
    expect(result.error).toBeUndefined();
    expect(result.sent).toBe(5);
    expect(runTab()).toBeUndefined();
  } finally {
    release();
    await userTab.close();
  }
});

test("a finished run's first-page timer cannot reject the next run", async () => {
  test.setTimeout(90_000);

  const firstStarted = Date.now();
  const first = await sendMessage<SyncResult>({ type: 'SYNC_NOW' });
  expect(first.error).toBeUndefined();
  expect(first.sent).toBe(3);

  // Hold the second run's page 1 until the FIRST run's 20s timer has fired.
  // That timer was never cleared, and it rejected whichever run was waiting.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  mockX.onBookmarks = async (req) => {
    await held;
    return xBody(req);
  };
  const second = startSync();
  await driver.waitForTimeout(Math.max(0, firstStarted + 21_000 - Date.now()));
  release();

  const result = await Promise.race([second, after(30_000, { error: 'run never finished' } as SyncResult)]);
  expect(result.error).toBeUndefined();
  expect(result.sent).toBe(3);
  // It took its own page 1. It was never forced into the scroll fallback.
  expect(mockX.scrolls).toBe(0);
});

test('the scroll fallback reports progress while scrolling and ends on its own', async () => {
  test.setTimeout(120_000);

  // No page-1 answer on load, so the run times out into the scroll fallback.
  // Then 3 pages arrive as it scrolls, while the page keeps growing forever.
  mockX.bookmarksPage = 'scroll';
  mockX.scrollPages = 3;
  const sync = startSync();

  // Progress moves DURING the scroll. The worker used to await the content
  // script's whole scroll before it wrote any progress, and on a page that
  // never stops growing that await never returned.
  await expect
    .poll(async () => (await readStorage<Progress>('syncProgress'))?.totalBookmarks ?? 0, { timeout: 45_000 })
    .toBeGreaterThan(0);
  expect((await readStorage<Progress>('syncProgress'))?.status).toBe('syncing');
  expect(mockX.scrolls).toBeGreaterThan(0);

  // The worker ends the scroll once captures stop. It does not wait for a
  // page height that never settles.
  const result = await Promise.race([sync, after(45_000, { error: 'scroll never ended' } as SyncResult)]);
  expect(result.error).toBeUndefined();
  expect(result.sent).toBe(15);
  expect(runTab()).toBeUndefined();
});

test('disconnect wipes account-scoped state, the queue included', async () => {
  await capture([entry('d1'), entry('d2')]);
  await writeStorage({
    totalSynced: 7,
    lastSyncAt: new Date().toISOString(),
    syncPaused: { reason: 'needs_upgrade' },
    syncProgress: { page: 0, totalBookmarks: 2, sent: 0, status: 'paused' },
  });

  try {
    await driver.reload();
    await driver.locator('#disconnect-btn').click();
    await expect(driver.locator('#setup-view')).toBeVisible();

    // Those two bookmarks were captured for the account being disconnected.
    // Left queued, they would upload into whichever account connects next.
    await expect.poll(() => pendingCount()).toBe(0);
    for (const key of ['apiKey', 'totalSynced', 'lastSyncAt', 'syncPaused', 'syncProgress']) {
      expect(await readStorage(key), key).toBeUndefined();
    }
    // Which server to talk to is not account state.
    expect(await readStorage('apiUrl')).toBe(mock.url);
    expect(mock.revoked).toEqual([`Bearer ${API_KEY}`]);
  } finally {
    await restoreKey();
  }
});

test('disconnect mid-upload stops it, and nothing it was doing comes back', async () => {
  // 150 bookmarks = 2 batches ~6.5s apart. Disconnect in the gap.
  await capture(Array.from({ length: 150 }, (_, i) => entry(`m${i}`)));
  const flushing = sendMessage<Record<string, unknown>>({ type: 'FLUSH_NOW' });
  await expect.poll(() => mock.received.length, { timeout: 5000 }).toBe(100);

  const popup = await context.newPage();
  try {
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    await popup.locator('#disconnect-btn').click();
    await expect(popup.locator('#setup-view')).toBeVisible();
    await flushing;

    // Batch 2 never went out under the disconnected key...
    expect(mock.received).toHaveLength(100);
    // ...and the upload's late writes (stats, progress, a pause) didn't land
    // after the wipe.
    expect(await pendingCount()).toBe(0);
    for (const key of ['apiKey', 'totalSynced', 'syncPaused', 'syncProgress']) {
      expect(await readStorage(key), key).toBeUndefined();
    }
  } finally {
    await popup.close();
    await restoreKey();
  }
});

// Last on purpose: it restarts the service worker.
test('a worker restart mid-import marks the run interrupted and closes its tab', async () => {
  // The run waits for a page 1 that never comes, so it is mid-import when
  // the worker dies.
  mockX.bookmarksPage = 'silent';
  const sync = startSync();
  await expect.poll(() => !!runTab(), { timeout: 10_000 }).toBe(true);
  await driver.waitForTimeout(1000);

  await stopServiceWorker();

  // Any event wakes a fresh worker, and startup recovery runs before it
  // answers. The run's state used to live only in memory, so the tab was
  // orphaned and storage said `syncing` forever.
  const status = await sendMessage<Status>({ type: 'GET_STATUS' });
  await Promise.race([sync, after(5000, null)]);

  expect(status.syncing).toBe(false);
  expect(status.paused?.reason).toBe('interrupted');
  await expect.poll(() => !!runTab(), { timeout: 5000 }).toBe(false);
  expect((await readStorage<Progress>('syncProgress'))?.status).toBe('paused');
  expect(await readStorage('bookmarkedAtCursor')).toBeUndefined();
  expect(await readStorage('syncRun')).toBeUndefined();

  // The popup explains it. It doesn't spin on "syncing" or claim "done".
  await driver.reload();
  await expect(driver.locator('#sync-message')).toContainText('Import interrupted');
});
