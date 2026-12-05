import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Root layout hydration vs next-themes.
 *
 * next-themes injects a blocking <script> that sets `class="light|dark"` and
 * `style="color-scheme: …"` on <html> BEFORE React hydrates (that is how it
 * avoids a theme flash). The server HTML can't know the theme, so <html> must
 * carry `suppressHydrationWarning` — without it every page logged "A tree
 * hydrated but some attributes of the server rendered HTML didn't match"
 * (`className="light"`, `style={{color-scheme:"light"}}`).
 *
 * This renders the real RootLayout to HTML, applies what the next-themes
 * script does, then hydrates over it and asserts React reports nothing.
 */

vi.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'font-geist-sans' }),
  Geist_Mono: () => ({ variable: 'font-geist-mono' }),
}));
vi.mock('next/font/local', () => ({ default: () => ({ variable: 'font-gridular' }) }));
vi.mock('@/components/ui/sonner', () => ({ Toaster: () => null }));
vi.mock('@/components/keyboard-shortcuts', () => ({ KeyboardShortcuts: () => null }));
vi.mock('@/components/service-worker-registration', () => ({ ServiceWorkerRegistration: () => null }));

const { default: RootLayout } = await import('@/app/layout');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RootLayout hydration with next-themes', () => {
  it('tells React that <html> attributes are owned by the theme script', () => {
    const html = RootLayout({ children: null });
    expect(html.type).toBe('html');
    expect(html.props.suppressHydrationWarning).toBe(true);
  });

  it('hydrates without a mismatch after the theme script set class/style on <html>', async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const tree = <RootLayout><main>page</main></RootLayout>;
    const serverHtml = renderToString(tree);

    // Load the server HTML as the document, then do what next-themes' inline
    // script does in a real browser before hydration (jsdom doesn't run it).
    document.documentElement.innerHTML = serverHtml
      .replace(/^<html[^>]*>/, '')
      .replace(/<\/html>$/, '');
    for (const attr of Array.from(document.documentElement.attributes)) {
      document.documentElement.removeAttribute(attr.name);
    }
    const serverHtmlAttrs = serverHtml.match(/^<html([^>]*)>/)![1];
    for (const [, name, value] of serverHtmlAttrs.matchAll(/([\w-]+)="([^"]*)"/g)) {
      document.documentElement.setAttribute(name, value);
    }
    document.documentElement.classList.add('light');
    document.documentElement.style.colorScheme = 'light';

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recoverable: unknown[] = [];

    await act(async () => {
      hydrateRoot(document, tree, { onRecoverableError: (e) => recoverable.push(e) });
    });

    const hydrationErrors = consoleError.mock.calls.filter((args) =>
      args.some((a) => typeof a === 'string' && /hydrat/i.test(a))
    );
    expect(hydrationErrors).toEqual([]);
    expect(recoverable).toEqual([]);
    // The theme the script applied survives hydration.
    expect(document.documentElement.classList.contains('light')).toBe(true);
  });
});
