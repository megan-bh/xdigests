/**
 * The post-login destination (`/login?redirect=…` → the OAuth start route's
 * cookie → the callback's redirect), reduced to a same-origin relative path.
 *
 * The query string is kept: the published Chrome extension links to
 * `/bookmarks?auto_sync=true`, and a signed-out visitor must land back there
 * with `auto_sync` intact. Anything that could leave the site — `//host`,
 * `/\host` (browsers read `\` as `/`), a tab or newline the URL parser drops to
 * form `//`, an absolute URL — returns null, and callers fall back to their
 * default. Resolving against a throwaway origin and checking it survived is
 * what makes those cases fail closed, rather than a list of prefixes to miss.
 */
const PROBE_ORIGIN = 'https://redirect-check.invalid';

export function safeRedirectPath(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value, PROBE_ORIGIN);
  } catch {
    return null;
  }
  // `/.//host` normalizes to the path `//host`, which a relative Location
  // header would read as another host.
  if (url.origin !== PROBE_ORIGIN || url.pathname.startsWith('//')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
