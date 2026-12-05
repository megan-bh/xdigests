import Link from 'next/link';
import { cn } from '@/lib/utils';
import { Wordmark } from '@/components/landing/brand';
import { SELF_HOSTED } from '@/lib/plans';

/**
 * The public pages' header and footer — the landing page and /pricing render
 * the same two components, so the two pages can't drift apart. Server
 * components, no client JavaScript, the app's own tokens (light and dark).
 */

/**
 * The app's source code, linked from the footer. Set SOURCE_PUBLIC to false if
 * the repository ever stops being public (a 404 would make "open source"
 * untrue).
 */
const SOURCE_URL = 'https://github.com/megan-bh/xdigests';
const SOURCE_PUBLIC = true;
const CONTACT = 'mailto:contact@xdigests.com';

export function SiteHeader({ current }: { current?: 'pricing' }) {
  return (
    <header className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 md:px-8">
      <Wordmark />
      <nav aria-label="Site" className="flex items-center gap-1">
        {/* A self-hosted install has no plans to sell (src/lib/plans.ts). */}
        {!SELF_HOSTED && (
          <Link
            href="/pricing"
            aria-current={current === 'pricing' ? 'page' : undefined}
            className={cn(
              'inline-flex h-11 items-center rounded-full px-3.5 text-[15px] transition-colors hover:text-foreground',
              current === 'pricing' ? 'text-foreground' : 'text-muted-foreground'
            )}
          >
            Pricing
          </Link>
        )}
        <Link
          href="/login"
          className="inline-flex h-11 items-center rounded-full border border-border px-4 text-[15px] font-medium transition-colors hover:bg-accent"
        >
          Sign in
        </Link>
      </nav>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="border-t border-border/70">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-10 md:flex-row md:items-center md:justify-between md:px-8">
        <Wordmark />
        <nav aria-label="Footer" className="-mx-2 flex flex-wrap items-center text-[15px] text-muted-foreground">
          {!SELF_HOSTED && (
            <Link href="/pricing" className="inline-flex h-11 items-center px-2 hover:text-foreground">Pricing</Link>
          )}
          <Link href="/privacy" className="inline-flex h-11 items-center px-2 hover:text-foreground">Privacy</Link>
          <Link href="/terms" className="inline-flex h-11 items-center px-2 hover:text-foreground">Terms</Link>
          <a href={CONTACT} className="inline-flex h-11 items-center px-2 hover:text-foreground">Contact</a>
          {SOURCE_PUBLIC && (
            <a
              href={SOURCE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-11 items-center px-2 hover:text-foreground"
            >
              Source code
            </a>
          )}
        </nav>
        <p className="text-sm text-muted-foreground">© {new Date().getFullYear()} xDigests</p>
      </div>
    </footer>
  );
}
