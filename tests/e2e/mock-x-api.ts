import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  LARGE_SET_TOTAL,
  LARGE_SET_USERS,
  buildLargePage,
  offsetFromCursor,
} from '../fixtures/x-api-large';

/**
 * A local stand-in for api.x.com, served over real HTTP.
 *
 * WHY THIS EXISTS — and why `page.route()` is not an option:
 *
 * The bookmark sync runs entirely server-side. `XApiClient` calls `fetch()`
 * inside the Next.js server process, so the request never touches the browser.
 * Playwright's request interception (`page.route`, `context.route`,
 * `browser.newContext({ ... })`) operates on the *page's* network stack, which
 * means it cannot see — let alone stub — a fetch issued by the server.
 *
 * The only seam is the one the client deliberately leaves: `X_API_BASE` is read
 * per call rather than captured at module load, so pointing it at this server
 * redirects every X API call the app makes. The Next dev server is started with
 * that env var set (see playwright.config.ts), because the server process must
 * see it at request time.
 *
 * Behaviour intentionally mirrors the real API's quirks:
 *  - cursor pagination via `pagination_token` / `meta.next_token`
 *  - `next_token` OMITTED (not null) on the final page
 *  - `max_results` honoured, and never more than the requested page size
 *  - an 850-item library, so the ~800-bookmark wall is actually exercised
 */

/**
 * Fixed port so playwright.config.ts can point the dev server at it statically
 * — the web server may boot before global setup runs, so the address cannot be
 * discovered at runtime. Keep this in sync with MOCK_X_API_PORT in
 * playwright.config.ts.
 */
export const MOCK_X_API_PORT = Number(process.env.MOCK_X_API_PORT ?? 4599);
export const MOCK_X_API_BASE = `http://127.0.0.1:${MOCK_X_API_PORT}/2`;

export interface MockXApiStats {
  /** Total posts returned across all requests — the billing driver. */
  postsServed: number;
  /** Requests received, by path. */
  requests: Array<{ path: string; paginationToken: string | null; maxResults: number }>;
}

export interface MockXApiHandle {
  server: Server;
  port: number;
  base: string;
  stats: MockXApiStats;
  reset(): void;
  close(): Promise<void>;
}

const BOOKMARKS_PATH = /^\/2\/users\/([^/]+)\/bookmarks$/;

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isAuthorized(req: IncomingMessage): boolean {
  const auth = req.headers.authorization ?? '';
  return auth.startsWith('Bearer ') && auth.length > 'Bearer '.length;
}

export async function startMockXApi(
  options: { port?: number; total?: number } = {}
): Promise<MockXApiHandle> {
  const total = options.total ?? LARGE_SET_TOTAL;
  const stats: MockXApiStats = { postsServed: 0, requests: [] };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1`);

    if (!isAuthorized(req)) {
      sendJson(res, 401, { title: 'Unauthorized', detail: 'Missing bearer token' });
      return;
    }

    if (url.pathname === '/2/users/me') {
      sendJson(res, 200, {
        data: {
          id: 'mock-x-user',
          username: LARGE_SET_USERS[0].username,
          name: LARGE_SET_USERS[0].name,
          profile_image_url: LARGE_SET_USERS[0].profile_image_url,
        },
      });
      return;
    }

    const match = BOOKMARKS_PATH.exec(url.pathname);
    if (match) {
      const token = url.searchParams.get('pagination_token');
      // The real API clamps to 100; the client clamps to 50 before we ever see it.
      const maxResults = Math.min(Number(url.searchParams.get('max_results') ?? 50) || 50, 100);
      const offset = offsetFromCursor(token);

      const page = buildLargePage({ offset, limit: maxResults, total });

      stats.postsServed += page.data?.length ?? 0;
      stats.requests.push({ path: url.pathname, paginationToken: token, maxResults });

      sendJson(res, 200, page);
      return;
    }

    sendJson(res, 404, { title: 'Not Found', detail: `No mock handler for ${url.pathname}` });
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? MOCK_X_API_PORT, '127.0.0.1', resolve);
  });

  const port = (server.address() as AddressInfo).port;

  return {
    server,
    port,
    base: `http://127.0.0.1:${port}/2`,
    stats,
    reset() {
      stats.postsServed = 0;
      stats.requests.length = 0;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Playwright globalSetup entry point.
 *
 * Returning a function registers it as the global teardown, so the server's
 * lifetime is bounded by the run without a second config hook.
 */
export default async function globalSetup() {
  const handle = await startMockXApi();

  // Belt and braces: the dev server gets X_API_BASE from playwright.config.ts
  // (it may boot before global setup runs), and anything spawned afterwards
  // inherits it from here.
  process.env.X_API_BASE = handle.base;

  console.log(`[mock-x-api] listening on ${handle.base} (${LARGE_SET_TOTAL} bookmarks)`);

  return async () => {
    await handle.close();
    console.log(`[mock-x-api] served ${handle.stats.postsServed} posts across ${handle.stats.requests.length} request(s)`);
  };
}
