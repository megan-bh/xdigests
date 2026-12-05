'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { Bookmark } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SyncButton } from '@/components/sync/sync-button';
import { CategorizeStatus } from '@/components/sync/categorize-status';
import { AccountMenu } from './account-menu';
import { UpgradeButton } from './upgrade-button';
import { NAV_ITEMS } from './nav';
import type { ShellData } from './shell-data';

/** Matches TZ_COOKIE in src/lib/read-queue-server.ts — Read's "today" is the reader's today. */
const TZ_COOKIE = 'xd_tz';

function useTimezoneCookie() {
  useEffect(() => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (!tz || document.cookie.includes(`${TZ_COOKIE}=${encodeURIComponent(tz)}`)) return;
      document.cookie = `${TZ_COOKIE}=${encodeURIComponent(tz)}; path=/; max-age=31536000; samesite=lax`;
    } catch {
      // No zone: the server falls back to UTC.
    }
  }, []);
}

/**
 * The signed-in frame: a slim top bar (wordmark, the three destinations on
 * desktop, sync, account) and, on phones, a bottom tab bar with the same three
 * destinations. Content is the page's job; chrome stays out of its way.
 *
 * The top bar is h-14 on purpose: SyncButton's first-import notice is pinned
 * at `top-14` beneath it.
 */
export function AppShell({ user, syncInitial, categorizeInitial, children }: ShellData & { children: React.ReactNode }) {
  const pathname = usePathname() ?? '';
  useTimezoneCookie();

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-50 border-b border-border/70 bg-background">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-2 px-4 md:px-6">
          <Link href="/bookmarks" className="flex h-11 items-center gap-2 pr-2" aria-label="xDigests — Library">
            <Bookmark className="h-5 w-5 text-foreground" fill="currentColor" />
            <span className="font-logo text-[15px]">xDigests</span>
          </Link>

          <nav aria-label="Primary" className="ml-4 hidden items-center gap-1 md:flex">
            {NAV_ITEMS.map((item) => {
              const active = item.match(pathname);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'relative flex h-10 items-center rounded-lg px-3.5 text-sm font-medium transition-colors',
                    active ? 'text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  )}
                >
                  {item.label}
                  {active && <span className="absolute inset-x-3.5 -bottom-[9px] h-0.5 rounded-full bg-brand" />}
                </Link>
              );
            })}
          </nav>

          <div className="ml-auto flex items-center gap-1.5">
            <CategorizeStatus initial={categorizeInitial} />
            <SyncButton initial={syncInitial} />
            <UpgradeButton />
            <AccountMenu user={user} />
          </div>
        </div>
      </header>

      <main className="flex-1 pb-[calc(var(--tabbar-h)+1.5rem)] md:pb-12">{children}</main>

      <nav
        aria-label="Primary"
        className="fixed inset-x-0 bottom-0 z-50 border-t border-border/70 bg-background md:hidden"
        style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      >
        <div className="mx-auto grid h-16 max-w-md grid-cols-3">
          {NAV_ITEMS.map((item) => {
            const active = item.match(pathname);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors',
                  active ? 'text-brand' : 'text-muted-foreground active:text-foreground'
                )}
              >
                <Icon className="h-[22px] w-[22px]" strokeWidth={active ? 2.2 : 1.8} />
                {item.label}
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
