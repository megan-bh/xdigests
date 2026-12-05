import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { sessionCookieOptions } from './session';

/**
 * Supabase middleware for auth session management.
 *
 * This runs on every page request and is what keeps a signed-in user signed in:
 * `getUser()` refreshes the access token when it is close to expiring, and the
 * refreshed tokens are written back through `setAll` with a fresh 30-day
 * lifetime. That is what makes the session window slide rather than expire 30
 * days after the original login.
 */
export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    return supabaseResponse;
  }

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) =>
          request.cookies.set(name, value)
        );
        supabaseResponse = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, sessionCookieOptions(value, options))
        );
      },
    },
  });

  // Refresh the session if the access token has expired.
  const { data: { user } } = await supabase.auth.getUser();

  // Protected routes - redirect to login if not authenticated. (Retired
  // /search and /briefs redirect in next.config.ts, which runs first.)
  const path = request.nextUrl.pathname;
  const isProtectedRoute = PROTECTED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));

  if (isProtectedRoute && !user) {
    const loginUrl = new URL('/login', request.url);
    // Path AND query: the published extension links to /bookmarks?auto_sync=true,
    // and the import must still start after the visitor signs in.
    loginUrl.searchParams.set('redirect', `${request.nextUrl.pathname}${request.nextUrl.search}`);
    return redirectPreservingSession(loginUrl, supabaseResponse);
  }

  // Redirect logged-in users away from landing and login pages
  if ((request.nextUrl.pathname === '/' || request.nextUrl.pathname === '/login') && user) {
    return redirectPreservingSession(new URL('/bookmarks', request.url), supabaseResponse);
  }

  return supabaseResponse;
}

/** The signed-in app: Library, Read, Ask, and the account pages. */
const PROTECTED_PREFIXES = ['/bookmarks', '/read', '/ask', '/settings'];

/**
 * Redirects while carrying over any cookies Supabase set on this request.
 *
 * A bare `NextResponse.redirect()` throws away the response `updateSession`
 * has been accumulating, which silently logs people out: if `getUser()` just
 * rotated the refresh token, the only copy of the new token is on that
 * discarded response. The browser keeps the old refresh token, Supabase has
 * already marked it used, and the next refresh fails — so the user is bounced
 * to /login despite having a valid 30-day session. The signed-in-user redirect
 * below is the common path for this, since it fires on every visit to `/`.
 */
function redirectPreservingSession(url: URL, from: NextResponse): NextResponse {
  const redirect = NextResponse.redirect(url);
  from.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie));
  return redirect;
}
