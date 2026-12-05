// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The post-login destination survives the whole round trip WITH its query
 * string: middleware → /login?redirect=… → /api/auth/x (cookie) → callback.
 * The published Chrome extension links to /bookmarks?auto_sync=true; a
 * signed-out visitor used to come back to plain /bookmarks and the import
 * never started. Every hop still accepts only a same-origin relative path.
 * (The callback hop is pinned in x-oauth-callback-token-order.test.ts.)
 */

const auth = vi.hoisted(() => ({ user: null as null | { id: string } }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: auth.user } }) } }),
}));

const cookieJar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: (name: string, value: string) => cookieJar.set(name, value),
    get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name) } : undefined),
  })),
}));
vi.mock('@/lib/growth-events', () => ({ trackGrowthEvent: vi.fn(async () => {}) }));

import { NextRequest } from 'next/server';
import { safeRedirectPath } from '@/lib/safe-redirect';
import { updateSession } from '@/lib/supabase/middleware';
import { GET as startOAuth } from '@/app/api/auth/x/route';
import { OAUTH_REDIRECT_COOKIE } from '@/lib/x-api/auth';

const OFF_SITE = [
  '//evil.example',
  '//evil.example/bookmarks?auto_sync=true',
  '/\\evil.example',
  '/\t/evil.example',
  '/\n/evil.example',
  '/.//evil.example',
  'https://evil.example/bookmarks',
  'javascript:alert(1)',
  'bookmarks',
  '',
];

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
  vi.stubEnv('X_CLIENT_ID', 'client-id');
  auth.user = null;
  cookieJar.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('safeRedirectPath', () => {
  it('keeps a same-origin path with its query string and hash', () => {
    expect(safeRedirectPath('/bookmarks?auto_sync=true')).toBe('/bookmarks?auto_sync=true');
    expect(safeRedirectPath('/bookmarks/starred?q=a%20b#top')).toBe('/bookmarks/starred?q=a%20b#top');
    expect(safeRedirectPath('/read')).toBe('/read');
  });

  it('refuses anything that could leave the site', () => {
    for (const value of [...OFF_SITE, null, undefined]) {
      expect(safeRedirectPath(value), JSON.stringify(value)).toBeNull();
    }
  });
});

describe('middleware → /login', () => {
  it('keeps the query string when it sends a signed-out visitor to sign in', async () => {
    const res = await updateSession(new NextRequest('https://xdigests.test/bookmarks?auto_sync=true'));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('redirect')).toBe('/bookmarks?auto_sync=true');
  });

  it('still sends a bare path when there is no query', async () => {
    const res = await updateSession(new NextRequest('https://xdigests.test/read'));
    expect(new URL(res.headers.get('location')!).searchParams.get('redirect')).toBe('/read');
  });
});

describe('/api/auth/x stores the destination for the callback', () => {
  it('stores the path and query unchanged', async () => {
    const redirect = encodeURIComponent('/bookmarks?auto_sync=true');
    await startOAuth(new Request(`https://xdigests.test/api/auth/x?redirect=${redirect}`));
    expect(cookieJar.get(OAUTH_REDIRECT_COOKIE)).toBe('/bookmarks?auto_sync=true');
  });

  it('stores nothing for an off-site destination', async () => {
    for (const value of OFF_SITE) {
      cookieJar.clear();
      await startOAuth(new Request(`https://xdigests.test/api/auth/x?redirect=${encodeURIComponent(value)}`));
      expect(cookieJar.has(OAUTH_REDIRECT_COOKIE), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('/login carries the destination to the sign-in button', () => {
  async function signInHref(redirect: string | undefined): Promise<string | undefined> {
    const { default: LoginPage } = await import('@/app/(auth)/login/page');
    const tree = await LoginPage({ searchParams: Promise.resolve(redirect === undefined ? {} : { redirect }) });
    // Walk the element tree for the SignInWithX element's href.
    const hrefs: string[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(walk);
      const props = (node as { props?: { href?: unknown; children?: unknown } }).props;
      if (typeof props?.href === 'string' && props.href.startsWith('/api/auth/x')) hrefs.push(props.href);
      walk(props?.children);
    };
    walk(tree);
    return hrefs[0];
  }

  it('passes the full destination, query included, to the OAuth start', async () => {
    expect(await signInHref('/bookmarks?auto_sync=true')).toBe(
      `/api/auth/x?redirect=${encodeURIComponent('/bookmarks?auto_sync=true')}`
    );
  });

  it('drops an off-site destination', async () => {
    expect(await signInHref('//evil.example')).toBe('/api/auth/x');
    expect(await signInHref(undefined)).toBe('/api/auth/x');
  });
});
