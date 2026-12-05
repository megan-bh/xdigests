import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A stand-in for the xDigests webapp, just complete enough to exercise the
 * Chrome extension end to end.
 *
 * Why not run the real app: it needs Supabase (PostgREST + GoTrue), which needs
 * Docker, which isn't available here. The extension only ever touches three
 * surfaces — the ingest endpoint, the key-revoke endpoint, and the connect page
 * — so those are reproduced exactly, including the status codes that drive the
 * extension's queue behaviour. Contracts are mirrored from
 * src/app/api/extension/ingest/route.ts.
 */

export interface MockWebappHandle {
  url: string;
  /** Every batch the extension has successfully delivered, flattened. */
  received: Array<Record<string, unknown>>;
  /** One entry per request, in order, for asserting pacing and headers. */
  requests: Array<{ path: string; finalBatch: boolean; count: number; at: number; auth: string | null }>;
  /** Flip to change how the next ingest call responds. */
  mode: 'ok' | 'free' | 'ratelimit';
  /** Fail exactly the Nth ingest call (1-indexed), then behave normally. */
  failNthWith: { n: number; status: number } | null;
  /** Authorization header of every key-revoke call, in order. */
  revoked: string[];
  reset(): void;
  close(): Promise<void>;
}

/**
 * @param port 0 (the default) asks the OS for a free port and is what you want.
 *   A fixed port fails with EADDRINUSE whenever a previous run has not released
 *   it yet — which takes down every test in the file from `beforeAll`, and was
 *   observed happening when the suite runs back-to-back.
 */
export async function startMockWebapp(port = 0): Promise<MockWebappHandle> {
  const state: MockWebappHandle = {
    // Rewritten with the real port once the OS has assigned one.
    url: `http://127.0.0.1:${port}`,
    received: [],
    requests: [],
    mode: 'ok',
    failNthWith: null,
    revoked: [],
    reset() {
      state.received = [];
      state.requests = [];
      state.mode = 'ok';
      state.failNthWith = null;
      state.revoked = [];
      // Without this the batch counter keeps climbing across tests and
      // `failNthWith: { n: 2 }` starts matching whichever batch happens to be
      // second *overall* rather than second in this test.
      ingestCalls = 0;
    },
    close: async () => {},
  };

  let ingestCalls = 0;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', state.url);

    // The extension is a different origin from the page, so preflight matters.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Final-Batch');

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    // --- The connect handshake page ---------------------------------------
    // Mirrors /extension/connect: hands the key to the extension over the
    // webapp bridge (a DOM event) and via the URL hash as a fallback.
    if (url.pathname === '/extension/connect') {
      const key = 'ext_mock_key_12345';
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
<html><body>
<h1 id="status">Connecting…</h1>
<script>
  const key = ${JSON.stringify(key)};
  document.dispatchEvent(new CustomEvent('xba-api-key', { detail: { key } }));
  location.hash = 'key=' + key;
  document.getElementById('status').textContent = 'Connected';
</script>
</body></html>`);
      return;
    }

    if (url.pathname === '/pricing') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><h1>Pricing</h1>');
      return;
    }

    // --- Ingest ------------------------------------------------------------
    if (url.pathname === '/api/extension/ingest' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const auth = req.headers['authorization'] ?? null;
        const finalBatch = req.headers['x-final-batch'] === 'true';

        let parsed: { bookmarks?: Array<Record<string, unknown>> } = {};
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
             .end(JSON.stringify({ error: 'Invalid JSON' }));
          return;
        }

        const list = parsed.bookmarks ?? [];
        state.requests.push({
          path: url.pathname,
          finalBatch,
          count: list.length,
          at: Date.now(),
          auth: typeof auth === 'string' ? auth : null,
        });

        if (!auth || !String(auth).includes('ext_')) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
             .end(JSON.stringify({ error: 'Invalid or revoked API key' }));
          return;
        }

        // Zod rejects an empty array before the Pro gate runs, so the real
        // route returns 400 here — checkConnection() relies on that.
        if (list.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
             .end(JSON.stringify({ error: 'Invalid payload' }));
          return;
        }

        // Counted here, after the auth and empty-payload rejections, so
        // `failNthWith` addresses real bookmark batches — the thing tests mean
        // by "the Nth batch" — and not connectivity probes.
        ingestCalls++;

        if (state.failNthWith && ingestCalls === state.failNthWith.n) {
          res.writeHead(state.failNthWith.status, { 'Content-Type': 'application/json' })
             .end(JSON.stringify({ error: 'Injected failure' }));
          return;
        }

        if (state.mode === 'free') {
          res.writeHead(402, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              error: 'Importing with the Chrome extension is a Pro feature.',
              code: 'extension_requires_pro',
              upgrade_url: '/pricing',
            })
          );
          return;
        }

        if (state.mode === 'ratelimit') {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2' })
             .end(JSON.stringify({ error: 'Rate limited. Try again shortly.' }));
          return;
        }

        state.received.push(...list);
        res.writeHead(200, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ success: true, received: list.length }));
      });
      return;
    }

    if (url.pathname === '/api/extension/keys/revoke' && req.method === 'POST') {
      state.revoked.push(String(req.headers['authorization'] ?? ''));
      res.writeHead(200, { 'Content-Type': 'application/json' })
         .end(JSON.stringify({ success: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
       .end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Mock webapp did not bind a TCP port');
  }
  state.url = `http://127.0.0.1:${address.port}`;

  state.close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  return state;
}

// ---------------------------------------------------------------------------
// x.com stand-in
// ---------------------------------------------------------------------------

/**
 * A fake https://x.com, so a real Deep Import (SYNC_NOW) can run end to end
 * without touching the network.
 *
 * Chrome is pointed at it with `--host-resolver-rules=MAP x.com:443 …` and
 * `--ignore-certificate-errors`, which is why it is HTTPS with a throwaway
 * self-signed cert. `context.route()` is not an option: the extension opens
 * its tab with chrome.tabs.create, and that navigation goes out before
 * Playwright's interception attaches to the new tab. That was observed. The
 * first run against `route()` loaded the REAL x.com login page.
 *
 * The pages act like X in the ways the extension depends on. The real
 * content script and injected.js run on them, and the page's own `fetch()`
 * of the Bookmarks GraphQL query (absolute URL, Authorization header) is what
 * the interceptor captures.
 */
export type MockXPageMode =
  /** Fires one Bookmarks query shortly after load, like the real page. */
  | 'respond'
  /** Never fires one, so the first-page wait can only time out. */
  | 'silent'
  /**
   * Fires nothing on load. Each scroll fires a Bookmarks query for the next
   * page (up to `scrollPages`), and the page grows on EVERY scroll, forever,
   * like X's endless "loading" footer. Page height never settles.
   */
  | 'scroll';

export interface MockXRequest {
  url: string;
  variables: Record<string, unknown>;
  auth: string | null;
}

export interface MockXHandle {
  port: number;
  /** How https://x.com/i/bookmarks behaves. */
  bookmarksPage: MockXPageMode;
  /** In 'scroll' mode, how many scrolls fetch a page before the timeline runs dry. */
  scrollPages: number;
  /**
   * Answers a Bookmarks GraphQL query with a response body. Return a promise
   * to hold the response until the test decides.
   */
  onBookmarks: (req: MockXRequest) => unknown | Promise<unknown>;
  /** Every Bookmarks query received, in order. */
  graphqlCalls: MockXRequest[];
  /** Scroll events reported by the pages (a beacon per scroll). */
  scrolls: number;
  reset(): void;
  close(): Promise<void>;
}

/**
 * Fetches the Bookmarks query the way X's web client does, and reports each
 * scroll step to the server.
 *
 * Scrolling is detected by polling `scrollY`, not with `scroll` events. The
 * run's tab is a background tab, and Chrome skips rendering (where scroll
 * events are dispatched) for hidden documents. Timers still run there.
 */
const FIRE_BOOKMARKS = `
  function fireBookmarks(variables) {
    const url = 'https://x.com/i/api/graphql/qid123/Bookmarks'
      + '?variables=' + encodeURIComponent(JSON.stringify(variables))
      + '&features=' + encodeURIComponent('{}');
    fetch(url, { headers: { Authorization: 'Bearer test-bearer' } });
  }
  let onScrollStep = () => {};
  let lastY = 0;
  setInterval(() => {
    if (window.scrollY > lastY) {
      lastY = window.scrollY;
      navigator.sendBeacon('/__scrolled');
      onScrollStep();
    }
  }, 200);
`;

function page(script: string): string {
  return `<!doctype html><html><head><title>x</title></head>
<body style="margin:0"><div id="timeline" style="height:3000px">bookmarks</div>
<script>${FIRE_BOOKMARKS}${script}</script></body></html>`;
}

export function emptyBookmarksBody() {
  return { data: { bookmark_timeline_v2: { timeline: { instructions: [] } } } };
}

/**
 * @param makeBody Builds the default response for a query. Injected by the
 *   spec so this file doesn't depend on the GraphQL fixtures.
 */
export async function startMockX(
  makeBody: (req: MockXRequest) => unknown = () => emptyBookmarksBody()
): Promise<MockXHandle> {
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xba-mockx-'));
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=x.com', '-addext', 'subjectAltName=DNS:x.com,DNS:twitter.com',
  ], { stdio: 'ignore' });

  const state: MockXHandle = {
    port: 0,
    bookmarksPage: 'respond',
    scrollPages: 3,
    onBookmarks: makeBody,
    graphqlCalls: [],
    scrolls: 0,
    reset() {
      state.bookmarksPage = 'respond';
      state.scrollPages = 3;
      state.onBookmarks = makeBody;
      state.graphqlCalls = [];
      state.scrolls = 0;
    },
    close: async () => {},
  };

  const server: HttpsServer = createHttpsServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (req, res) => {
      const url = new URL(req.url ?? '/', 'https://x.com');

      if (url.pathname === '/__scrolled') {
        state.scrolls++;
        res.writeHead(204).end();
        return;
      }

      if (/^\/i\/api\/graphql\/[^/]+\/Bookmarks$/.test(url.pathname)) {
        let variables: Record<string, unknown> = {};
        try {
          variables = JSON.parse(url.searchParams.get('variables') ?? '{}');
        } catch {}
        const call: MockXRequest = {
          url: url.toString(),
          variables,
          auth: typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : null,
        };
        state.graphqlCalls.push(call);
        void Promise.resolve(state.onBookmarks(call)).then((body) => {
          if (res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        });
        return;
      }

      if (url.pathname === '/i/bookmarks') {
        const mode = state.bookmarksPage;
        const script =
          mode === 'respond'
            ? `setTimeout(() => fireBookmarks({ count: 20, source: 'run-tab' }), 800);`
            : mode === 'scroll'
              ? `let fired = 0;
                 onScrollStep = () => {
                   // Grow on every scroll, so the height never settles.
                   const t = document.getElementById('timeline');
                   t.style.height = (t.offsetHeight + 2000) + 'px';
                   if (fired < ${state.scrollPages}) {
                     fired++;
                     fireBookmarks({ count: 20, source: 'scroll', cursor: 'scroll-' + fired });
                   }
                 };`
              : '';
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(page(script));
        return;
      }

      // Any other x.com page, standing in for a tab the user has open. X's
      // client fires the same Bookmarks query from it.
      if (url.pathname === '/home') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(
          page(`setTimeout(() => fireBookmarks({ count: 20, source: 'user-tab' }), 500);`)
        );
        return;
      }

      res.writeHead(404).end();
    }
  );

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Mock x.com did not bind a TCP port');
  }
  state.port = address.port;

  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => {
        fs.rmSync(certDir, { recursive: true, force: true });
        resolve();
      });
    });

  return state;
}
