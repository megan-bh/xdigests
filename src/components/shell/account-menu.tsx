'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { CreditCard, LifeBuoy, LogOut, Monitor, Moon, Settings, Sparkles, Sun } from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useSubscription } from '@/hooks/use-subscription';
import { getTierLimits, isPro, SELF_HOSTED } from '@/lib/plans';
import { cn } from '@/lib/utils';
import type { ShellUser } from './shell-data';

const THEMES = [
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark', label: 'Dark', icon: Moon },
  { id: 'system', label: 'Auto', icon: Monitor },
] as const;

/**
 * Plan entry. Name and paid-ness come from `src/lib/plans.ts` at render time —
 * no tier names or numbers live in this file, so the plan structure can change
 * underneath it.
 */
function PlanMenuItem() {
  const { planTier, loading } = useSubscription();
  // Self-hosted installs have no billing, so there is no plan to show.
  if (loading || SELF_HOSTED) return null;
  const paid = isPro(planTier);
  return (
    <DropdownMenuItem asChild>
      <Link href="/billing" className="flex cursor-pointer items-center py-2.5">
        {paid ? <CreditCard className="mr-2.5 h-4 w-4" /> : <Sparkles className="mr-2.5 h-4 w-4 text-brand" />}
        {paid ? 'Billing' : 'Upgrade'}
        <span
          className={cn(
            'ml-auto rounded-full px-2 py-0.5 text-[11px] font-medium',
            paid ? 'bg-brand-soft text-brand' : 'bg-muted text-muted-foreground'
          )}
        >
          {getTierLimits(planTier).name}
        </span>
      </Link>
    </DropdownMenuItem>
  );
}

function ThemeChoice() {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  // next-themes only knows the theme in the browser: render the choice after mount.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setMounted(true), []);
  return (
    <div className="px-2 py-1.5">
      <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
        {THEMES.map(({ id, label, icon: Icon }) => {
          const active = mounted && theme === id;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setTheme(id)}
              className={cn(
                'flex h-11 items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors md:h-9',
                active ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Everything that isn't one of the three destinations lives here. */
export function AccountMenu({ user }: { user: ShellUser | null }) {
  const initials = (user?.username || 'me').slice(0, 2).toUpperCase();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex size-11 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring md:size-10"
          aria-label="Account"
        >
          <Avatar className="size-8">
            <AvatarImage src={user?.avatarUrl || undefined} alt="" />
            <AvatarFallback className="text-xs">{initials}</AvatarFallback>
          </Avatar>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {user && (
          <div className="px-2.5 py-2">
            <p className="truncate text-sm font-medium">{user.name || user.username}</p>
            <p className="truncate text-xs text-muted-foreground">@{user.username}</p>
          </div>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings" className="cursor-pointer py-2.5">
            <Settings className="mr-2.5 h-4 w-4" />
            Settings
          </Link>
        </DropdownMenuItem>
        <PlanMenuItem />
        <DropdownMenuItem asChild>
          <Link href="/help" className="cursor-pointer py-2.5">
            <LifeBuoy className="mr-2.5 h-4 w-4" />
            Help
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <ThemeChoice />
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <form action="/auth/logout" method="POST">
            <button type="submit" className="flex w-full cursor-pointer items-center py-1">
              <LogOut className="mr-2.5 h-4 w-4" />
              Sign out
            </button>
          </form>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
