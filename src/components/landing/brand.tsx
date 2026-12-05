import Link from 'next/link';
import { Bookmark, Check } from 'lucide-react';
import { FREE_LIBRARY_LIMIT } from '@/lib/plans';
import { cn } from '@/lib/utils';

/**
 * Pieces the landing and login pages share: the wordmark, the Sign in with X
 * button and the trust facts that sit under it. All server-rendered, no client
 * JavaScript.
 */

/** The OAuth start route. Its handler redirects to X's consent screen. */
export const AUTH_START = '/api/auth/x';

export function XLogo({ className }: { className?: string }) {
  // X's brand mark, the one glyph not in an icon library.
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor" className={className}>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.45-6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117l11.966 15.644Z" />
    </svg>
  );
}

/** The app's lockup: filled bookmark ribbon beside the Gridular wordmark. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <Link
      href="/"
      aria-label="xDigests home"
      className={cn('inline-flex h-11 items-center gap-2', className)}
    >
      <Bookmark className="h-5 w-5 text-foreground" fill="currentColor" aria-hidden />
      <span className="font-logo text-[15px]">xDigests</span>
    </Link>
  );
}

/**
 * The primary action. A plain <a>, never next/link: the target is a route
 * handler that sets OAuth cookies and logs the start of a sign-in, and Link
 * would prefetch it on hover or when it scrolls into view.
 */
export function SignInWithX({
  href = AUTH_START,
  className,
  label = 'Sign in with X',
}: {
  href?: string;
  className?: string;
  label?: string;
}) {
  return (
    <a
      href={href}
      className={cn(
        'inline-flex h-14 items-center justify-center gap-2.5 rounded-full bg-foreground px-7 text-[17px] font-semibold text-background',
        'transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        className
      )}
    >
      <XLogo className="h-[18px] w-[18px]" />
      {label}
    </a>
  );
}

export const TRUST_FACTS = [
  'Read-only access to your bookmarks',
  'Never posts, likes or sends DMs',
  `Free for your latest ${FREE_LIBRARY_LIMIT} bookmarks`,
  'No card needed',
] as const;

/** The four things people worry about at the button, answered beside it. */
export function TrustFacts({ className }: { className?: string }) {
  return (
    <ul
      aria-label="Before you sign in"
      className={cn(
        'grid grid-cols-1 gap-x-6 gap-y-2 text-[15px] leading-snug text-muted-foreground sm:grid-cols-2 sm:gap-y-2.5 sm:text-[14px]',
        className
      )}
    >
      {TRUST_FACTS.map((fact) => (
        <li key={fact} className="flex items-start gap-2">
          <Check className="mt-[0.15em] h-4 w-4 shrink-0 text-brand" strokeWidth={2.5} aria-hidden />
          <span>{fact}</span>
        </li>
      ))}
    </ul>
  );
}
